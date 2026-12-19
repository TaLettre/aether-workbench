"""Short-lived save tickets. Only the OS picker can authorize an overwrite."""

import base64
import io
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from xml.sax.saxutils import escape

from fastapi import APIRouter, UploadFile
from fastapi.responses import FileResponse
from pydantic import Field
from starlette.background import BackgroundTask

from . import data, native, query
from .models import Scope, Strict
from .storage import HOME, Problem, db, project_root, uid
from .workers import run_safe

router = APIRouter(prefix="/api/exports")
tickets = {}
lock = threading.RLock()


class Save(Strict):
    project: str
    name: str
    ask: bool = True
    remember: bool = True
    folder: str = ""
    projectFolder: bool = False


class Table(Scope):
    did: str = ""
    version: int = 1
    ids: list[int] = Field(default_factory=list, max_length=100000)
    sql: str = ""
    source: str = ""


class Ticket:
    def __init__(self, name, target):
        self.name = name
        self.target = target
        self.existing = target.stat() if target and target.exists() else None
        self.path = (target.parent if target else HOME / "tmp") / (uid() + ".part")
        self.ext = Path(name).suffix[1:].lower()
        self.when = time.monotonic()
        self.state = "ready"
        self.rows = 0
        self.cancel = threading.Event()
        self.interrupt = None

    def check(self):
        if self.cancel.is_set():
            raise Problem("已取消导出", 409)

    def progress(self, n):
        self.check()
        self.rows += n


@router.post("/choose")
def choose(spec: Save):
    return run_safe(choose_path, spec)


def choose_path(spec):
    if (
        not re.fullmatch(
            r'[^<>:"/\\|?*\x00-\x1f]{1,180}\.(csv|xlsx|json|parquet|html|md|docx|png|svg|pdf|txt|sql)',
            spec.name,
        )
        or Path(spec.name).is_reserved()
    ):
        raise Problem("文件名或导出格式无效")
    target = None
    name = spec.name
    if os.getenv("AETHER_SESSION"):
        with db() as cx:
            root = project_root(cx, spec.project)
            last = cx.execute("SELECT body FROM settings WHERE key='lastExport'").fetchone()
        folder = root / "exports"
        if not spec.projectFolder:
            if spec.folder:
                folder = Path(spec.folder)
                if not folder.is_absolute() or not folder.is_dir():
                    raise Problem("默认导出目录不存在，请在设置中修改")
            if spec.remember and last and Path(last[0]).is_dir():
                folder = Path(last[0])
        if folder == root / "exports" and (spec.projectFolder or not spec.ask):
            folder.mkdir(exist_ok=True)
        target = folder / name
        if spec.ask or target.exists():
            target = native.choose(folder if folder.is_dir() else root, name, Path(name).suffix[1:])
            if not target:
                return None
        if target.is_symlink() or target.resolve() != target or target.drive.startswith("\\\\"):
            raise Problem("请选择本机普通目录")
        with db() as cx:
            for row in cx.execute(
                "SELECT original,path FROM datasets JOIN projects ON projects.id=datasets.project WHERE original IS NOT NULL"
            ):
                p = Path(row[0])
                if target == (p if p.is_absolute() else Path(row[1] or HOME) / "originals" / p):
                    raise Problem("该文件是数据集原件，请更换保存位置")
            for row in cx.execute("SELECT path FROM projects"):
                if target.parent in [
                    Path(row[0] or HOME) / k for k in ("originals", "snapshots", "resources")
                ]:
                    raise Problem("不能覆盖项目受管文件，请另选目录")
        name = target.name
    token = uid()
    with lock:
        for key, t in list(tickets.items()):
            if t.state != "writing" and time.monotonic() - t.when > 3600:
                tickets.pop(key)
                t.path.unlink(missing_ok=True)
        tickets[token] = Ticket(name, target)
        tickets[token].remember = spec.remember
    return dict(token=token, name=name)


def ticket(token):
    with lock:
        if token not in tickets:
            raise Problem("导出会话已失效")
        return tickets[token]


@router.get("/{token}/status")
def status(token: str):
    t = ticket(token)
    try:
        written = t.path.stat().st_size
    except FileNotFoundError:
        written = 0
    return dict(rows=t.rows, state=t.state, bytes=written)


@router.post("/{token}/cancel")
def cancel(token: str):
    with lock:
        t = ticket(token)
        if t.state not in ("done", "writing", "ready"):
            return
        if t.state == "done" and t.target:
            return dict(saved=True)
        t.cancel.set()
        if t.interrupt:
            try:
                t.interrupt()
            except Exception:
                pass
        if t.state != "writing":
            t.state = "cancelled"
            t.path.unlink(missing_ok=True)


def finish(t, make):
    with lock:
        if t.state != "ready":
            raise Problem("该导出已提交或取消")
        t.state = "writing"
    try:
        make()
        with t.path.open("rb+") as f:
            size = os.fstat(f.fileno()).st_size
            if not size:
                raise Problem("导出内容为空，未保存")
            os.fsync(f.fileno())
        with lock:
            t.check()
            if t.target:
                if t.existing:
                    if t.existing != t.target.stat():
                        raise Problem("目标文件已变化，请重新确认")
                    t.path.replace(t.target)
                else:
                    # Windows rename refuses to overwrite files created after selection.
                    t.path.rename(t.target)
                if t.target.stat().st_size != size:
                    raise Problem("写入后文件大小校验失败")
                if t.remember:
                    with db(True) as cx:
                        cx.execute(
                            "INSERT OR REPLACE INTO settings VALUES('lastExport',?)",
                            (str(t.target.parent),),
                        )
            t.state = "done"
            return dict(name=t.name, path=str(t.target or ""), size=size)
    except OSError as e:
        reason = {
            2: "文件已移除或路径不存在",
            3: "保存路径不存在",
            5: "权限不足或目标文件为只读",
            32: "文件正被其他程序占用，请关闭文件后重试",
            33: "文件已锁定",
            80: "同名文件已存在，请重新确认覆盖",
            112: "磁盘剩余空间不足",
            183: "同名文件已存在，请重新确认覆盖",
        }.get(getattr(e, "winerror", None), str(e))
        raise Problem("文件保存失败，" + reason) from None
    finally:
        if t.state != "done":
            t.state = "cancelled" if t.cancel.is_set() else "failed"
            t.path.unlink(missing_ok=True)


@router.post("/{token}/table")
def table(token: str, spec: Table):
    t = ticket(token)

    def make():
        if t.ext not in ("csv", "xlsx", "parquet", "json"):
            raise Problem("请选择表格格式")
        if spec.source:
            from .sources import export_source

            export_source(spec.source, spec.sql, t)
        elif spec.sql:
            query.execute(
                spec.did,
                query.Query(
                    sql=spec.sql, version=spec.version, filters=spec.filters, search=spec.search
                ),
                export=t,
            )
        else:
            data.export(spec.did, t.ext, spec.version, t, spec)

    return run_safe(finish, t, make)


@router.post("/{token}/blob")
def blob(token: str, file: UploadFile):
    t = ticket(token)

    def make():
        with t.path.open("xb") as out:
            while block := file.file.read(1024 * 1024):
                t.check()
                out.write(block)

    return run_safe(finish, t, make)


@router.get("/{token}/file")
def download(token: str):
    t = ticket(token)
    if t.target or t.state != "done" or not t.path.is_file():
        raise Problem("文件不可用")
    return FileResponse(
        t.path, filename=t.name, background=BackgroundTask(t.path.unlink, missing_ok=True)
    )


@router.post("/{token}/open")
def launch(token: str, folder: bool = False):
    native.desktop()
    t = ticket(token)
    if t.state != "done" or not t.target or not t.target.is_file():
        raise Problem("导出文件已被移动或删除")
    if folder:
        run_safe(
            subprocess.Popen,
            [str(Path(os.environ["WINDIR"]) / "explorer.exe"), "/select,", str(t.target)],
        )
    else:
        run_safe(os.startfile, str(t.target))
    return {"opened": True}


class Figure(Strict):
    caption: str
    image: str


class Report(Strict):
    figures: list[Figure] = Field(default_factory=list, max_length=12)
    name: str
    source: str
    summary: str
    image: str
    conclusion: str
    limit: str


@router.post("/{token}/report")
def report(token: str, spec: Report):
    t = ticket(token)

    def make():
        img = io.BytesIO(base64.b64decode(spec.image.split(",", 1)[1], validate=True))
        if not img.getvalue().startswith(b"\x89PNG"):
            raise Problem("报告图像无法读取")
        more = []
        for extra in spec.figures:
            image = io.BytesIO(base64.b64decode(extra.image.split(",", 1)[1], validate=True))
            if not image.getvalue().startswith(b"\x89PNG"):
                raise Problem("附图无法读取")
            more.append((extra.caption, image))
        sections = [("分析结论", spec.conclusion), ("统计口径与局限", spec.limit)]
        if t.ext == "docx":
            from docx import Document
            from docx.shared import Inches

            doc = Document()
            doc.add_heading(spec.name, 0)
            doc.add_paragraph(spec.source)
            doc.add_heading("核心指标", 1)
            doc.add_paragraph(spec.summary)
            doc.add_picture(img, width=Inches(6))
            for caption, image in more:
                doc.add_heading(caption, 2)
                doc.add_picture(image, width=Inches(6))
            for title, paragraph in sections:
                doc.add_heading(title, 1)
                doc.add_paragraph(paragraph)
            doc.save(t.path)
        elif t.ext == "pdf":
            from reportlab.lib.styles import ParagraphStyle
            from reportlab.pdfbase import pdfmetrics
            from reportlab.pdfbase.ttfonts import TTFont
            from reportlab.platypus import Image, Paragraph, SimpleDocTemplate

            fonts = Path(os.getenv("WINDIR", "C:/Windows")) / "Fonts"
            font = next(
                (
                    p
                    for p in [
                        fonts / "msyh.ttc",
                        fonts / "simsun.ttc",
                        Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
                    ]
                    if p.exists()
                ),
                None,
            )
            if not font:
                raise Problem("未找到可嵌入的中文字体，请安装微软雅黑或文泉驿正黑")
            pdfmetrics.registerFont(TTFont("Chinese", str(font), subfontIndex=0))

            def para(text, size=11):
                return Paragraph(
                    escape(text).replace("\n", "<br/>"),
                    ParagraphStyle(
                        "cn",
                        fontName="Chinese",
                        fontSize=size,
                        leading=size * 1.65,
                        spaceAfter=10,
                        wordWrap="CJK",
                        keepWithNext=size > 11,
                        textColor="#20334a",
                    ),
                )

            chart = Image(img, width=480, height=325, kind="proportional")
            flow = [
                para(spec.name, 20),
                para(spec.source, 10),
                para("核心指标", 14),
                para(spec.summary),
                chart,
            ]
            for caption, image in more:
                flow.extend(
                    [para(caption, 12), Image(image, width=480, height=310, kind="proportional")]
                )
            for title, paragraph in sections:
                flow.extend([para(title, 14), para(paragraph)])
            SimpleDocTemplate(
                str(t.path),
                title=spec.name,
                leftMargin=48,
                rightMargin=48,
                topMargin=46,
                bottomMargin=46,
            ).build(flow)
        else:
            raise Problem("不支持该报告格式")

    return run_safe(finish, t, make)

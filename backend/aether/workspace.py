"""Project catalog and local, explicitly scoped file operations."""

import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Literal

from fastapi import APIRouter
from pydantic import Field

from . import imports, mirrors, query
from .models import Named, Resource, Strict
from .storage import HOME, Problem, check_name, db, describe, dump, info, one, project_root, uid
from .workers import compute

router = APIRouter(prefix="/api")


class Location(Strict):
    path: str = ""


class Project(Named):
    path: str = ""


class Operation(Location):
    action: Literal[
        "rename",
        "migrate",
        "backup",
        "reveal",
        "memory",
        "trash",
        "restore",
        "purge",
        "cache",
        "prune",
        "recent",
        "save",
        "hide",
        "folder",
        "copy",
        "saveAs",
        "relink",
    ]
    value: str = Field(default="", max_length=4000)
    backups: int = Field(default=0, ge=0, le=30)


class Manage(Strict):
    action: Literal["remove", "trash", "restore", "purge", "revert", "rename"]
    value: str = ""
    revision: int | None = None


def local(s, exists=True):
    path = Path(s).expanduser()
    if not path.is_absolute() or str(path).startswith("\\\\") or "*" in s or "?" in s:
        raise Problem("请填写本机绝对路径")
    path = path.resolve()
    if str(path).startswith("\\\\") or (exists and not path.exists()):
        raise Problem("本地路径不可用")
    return path


def folder(cx, parent, name):
    base = local(parent) if parent else HOME / "projects"
    if not parent:
        base.mkdir(exist_ok=True)
    if (
        not base.is_dir()
        or re.search(r'[<>:"/\\|?*]', name)
        or name.endswith((".", " "))
        or re.match(r"^(CON|AUX|PRN|NUL|COM[1-9]|LPT[1-9])(\.|$)", name, re.I)
        or name in (".", "..")
    ):
        raise Problem("请选择存在的本地父目录，并使用有效的文件夹名")
    dest = base / name
    if dest.exists():
        raise Problem("该目录下已有同名文件，请更换名称")
    try:
        dest.mkdir()
        cx.created_dirs.append(dest)
        for sub in ("originals", "snapshots", "exports", "resources"):
            (dest / sub).mkdir()
    except OSError:
        raise Problem("无法创建项目，请检查目录写入权限、文件名和剩余空间") from None
    return dest


@router.post("/projects")
def create(spec: Project):
    name = check_name(spec.name)
    pid = uid()
    with db(True) as cx:
        root = folder(cx, spec.path, name)
        (root / "project.aether").write_text(pid, encoding="utf8")
        cx.execute(
            "INSERT INTO projects(id,name,path,opened) VALUES(?,?,?,CURRENT_TIMESTAMP)",
            (pid, name, str(root)),
        )
        save_manifest(cx, pid)
    return dict(id=pid, name=name, path=str(root))


@router.post("/pick-directory")
def choose_directory(spec: Location):
    from . import native

    return native.folder(local(spec.path, False) if spec.path else "")


@router.post("/browse")
def browse(spec: Location):
    if not spec.path and os.name == "nt":
        return dict(
            path="",
            parent="",
            entries=[str(p) for p in os.listdrives() if p[0].upper() not in ("A", "B")],
        )
    root = local(spec.path or str(Path.home()))
    try:
        entries = sorted(
            str(p) for p in root.iterdir() if not p.name.startswith((".", "$")) and p.is_dir()
        )
    except OSError:
        raise Problem("目录不可访问，请选择其他位置") from None
    return dict(
        path=str(root), parent=str(root.parent) if root.parent != root else "", entries=entries
    )


@router.post("/reference")
async def reference(spec: Location):
    file = local(spec.path)
    ext = file.suffix.lower()
    if (
        not file.is_file()
        or ext not in (".csv", ".xlsx", ".parquet")
        or any(c in str(file) for c in "[]")
    ):
        raise Problem("请选择本机 CSV、XLSX 或 Parquet 文件")
    token = uid()
    with db(True) as cx:
        cx.execute(
            "INSERT INTO uploads(id,name,ext,external) VALUES(?,?,?,?)",
            (token, file.name, ext, str(file)),
        )
    return await compute(imports.inspect_file, token)


@router.get("/workspace")
def workspace():
    with db() as cx:
        projects = [
            dict(r) for r in cx.execute("SELECT * FROM projects ORDER BY opened DESC,rowid")
        ]
        for p in projects:
            p["path"] = p["path"] or str(HOME)
        return {
            "preferences": {
                r["key"][3:]: r["body"]
                for r in cx.execute("SELECT key,body FROM settings WHERE key LIKE 'ui:%'")
            }
            if os.getenv("AETHER_SESSION")
            else None,
            "projects": [p for p in projects if p["state"] == "active"],
            "archived": [p for p in projects if p["state"] != "active"],
            "defaultPath": str(HOME / "projects"),
            "datasets": [
                describe(info(cx, r[0]))
                for r in cx.execute(
                    "SELECT d.id FROM datasets d JOIN projects p ON p.id=d.project WHERE p.state='active' AND d.state='active' ORDER BY d.rowid"
                )
            ],
            "resources": [
                dict(r)
                for r in cx.execute("""SELECT r.id,r.project,r.kind,r.name,r.dataset,r.version,r.updated,r.revision,r.file,
                CASE WHEN r.kind='chart' AND json_array_length(r.body,'$.tiles')>0 THEN 1 ELSE 0 END AS dashboard
                FROM resources r JOIN datasets d ON r.dataset=d.id JOIN projects p ON d.project=p.id
                WHERE r.state='active' AND d.state='active' AND p.state='active' ORDER BY r.rowid""")
            ],
        }


def managed(root, kind, name):
    if not name or not re.fullmatch(r"[0-9a-f]{32}\.(csv|xlsx|parquet)", name):
        return None
    path = root / kind / name
    if path.resolve() != path or not path.is_relative_to(root):
        raise Problem("拒绝访问重定向的项目文件")
    return path


def files(cx, pid, did=None):
    root = Path(one(cx, "SELECT path FROM projects WHERE id=?", pid)["path"] or HOME)
    yield from mirrors.removable(cx, pid, did)
    for d in cx.execute("SELECT * FROM datasets WHERE project=?", (pid,)):
        if did and d["id"] != did:
            continue
        original = managed(root, "originals", d["original"])
        if original:
            yield original
        for row in cx.execute(
            "SELECT snapshot FROM versions WHERE dataset=? AND snapshot IS NOT NULL", (d["id"],)
        ):
            path = managed(root, "snapshots", row[0])
            if path:
                yield path


def removable_cache():
    for sub in ("staging", "originals"):
        with db() as cx:
            keep = {
                r[0] for r in cx.execute("SELECT original FROM datasets WHERE original IS NOT NULL")
            }
        for p in (HOME / sub).iterdir():
            if (
                p.is_file()
                and not p.is_symlink()
                and p.name not in keep
                and managed(HOME, sub, p.name)
                and time.time() - p.stat().st_mtime > 86400
            ):
                yield p


@router.get("/projects/{pid}/storage")
def storage(pid: str):
    with db() as cx:
        paths = list(files(cx, pid))
        items = [
            dict(r)
            for r in cx.execute(
                """SELECT id,name,'table' kind,state FROM datasets WHERE project=? AND state!='active'
            UNION ALL SELECT id,name,kind,state FROM resources WHERE project=? AND state!='active'""",
                (pid, pid),
            )
        ]
        return dict(
            bytes=sum(p.stat().st_size for p in paths if p.exists()),
            backups=str(HOME / "backups" / pid),
            cache=sum(p.stat().st_size for p in removable_cache()),
            items=items,
            references=[
                dict(r)
                for r in cx.execute(
                    "SELECT id,name,original FROM datasets WHERE project=? AND original IS NOT NULL",
                    (pid,),
                )
                if Path(r["original"]).is_absolute()
            ],
        )


def discard_previews(cx, pid, remove, did=None):
    # A closed SQL tab cannot publish its old preview. Only expired, unapproved
    # snapshots or those attached to a permanently deleted table can be removed.
    for r in cx.execute(
        "SELECT *,created<datetime('now','-1 day') AS expired FROM sql_pending WHERE project=?",
        (pid,),
    ).fetchall():
        pending = json.loads(r["body"])
        if did and did != pending["did"] and did not in pending["bases"]:
            continue
        if not did and (
            not r["expired"]
            or cx.execute(
                "SELECT 1 FROM tasks WHERE project=? AND state IN ('approval','paused','running') AND instr(body,?)>0",
                (pid, r["id"]),
            ).fetchone()
        ):
            continue
        for ch in pending["changes"]:
            path = managed(Path(pending["root"]), "snapshots", ch.get("snapshot"))
            if path:
                remove.append(path)
        cx.execute("DELETE FROM sql_pending WHERE id=?", (r["id"],))


def purge_dataset(cx, pid, did, remove):
    cx.execute("DELETE FROM syncs WHERE dataset=?", (did,))
    discard_previews(cx, pid, remove, did)
    remove.extend(files(cx, pid, did))
    cx.execute(
        "DELETE FROM revisions WHERE resource IN (SELECT id FROM resources WHERE dataset=?)", (did,)
    )
    for table in ("resources", "tasks", "events", "previews", "versions", "sql_log"):
        cx.execute(f"DELETE FROM {table} WHERE dataset=?", (did,))
    cx.execute("DELETE FROM datasets WHERE id=? AND project=?", (did, pid))


def unlink_unused(paths):
    with db() as cx:
        for p in paths:
            refs = cx.execute(
                """SELECT p.path FROM projects p JOIN datasets d ON d.project=p.id
                LEFT JOIN versions v ON v.dataset=d.id WHERE d.original=? OR v.snapshot=?""",
                (p.name, p.name),
            )
            if not any(Path(r[0] or HOME) == p.parent.parent for r in refs):
                p.unlink(missing_ok=True)


def archive(cx, pid):
    result = {}
    for table, condition in {
        "projects": "id=?",
        "datasets": "project=?",
        "resources": "project=?",
        "tasks": "project=?",
        "drafts": "project=?",
        "versions": "dataset IN (SELECT id FROM datasets WHERE project=?)",
        "events": "dataset IN (SELECT id FROM datasets WHERE project=?)",
        "sql_log": "dataset IN (SELECT id FROM datasets WHERE project=?)",
        "revisions": "resource IN (SELECT id FROM resources WHERE project=?)",
    }.items():
        result[table] = [
            dict(r)
            for r in cx.execute(f"SELECT * FROM {table} WHERE {condition} ORDER BY rowid", (pid,))
        ]
    return result


def auto_backup(cx, pid, count):
    import hashlib

    folder = HOME / "backups" / pid
    if folder.resolve() != folder:
        raise Problem("自动备份目录不能重定向")
    folder.mkdir(parents=True, exist_ok=True)
    raw = dump(archive(cx, pid)).encode()
    digest = hashlib.sha256(raw).hexdigest()
    previous = list(
        cx.execute(
            "SELECT * FROM settings WHERE key LIKE ? ORDER BY rowid DESC", ("auto:" + pid + ":%",)
        )
    )
    if not previous or json.loads(previous[0]["body"])["hash"] != digest:
        sub = uid()
        dest = folder / sub
        dest.mkdir()
        cx.created_dirs.append(dest)
        entries = {}
        for source in files(cx, pid):
            path = dest / source.parent.name / source.name
            path.parent.mkdir(exist_ok=True)
            cx.owned.add(path)
            shutil.copy2(source, path)
            entries[str(path.relative_to(dest))] = [path.stat().st_size, path.stat().st_mtime_ns]
        (dest / "backup.json").write_bytes(raw)
        cx.execute("INSERT OR IGNORE INTO settings VALUES(?,?)", ("backup:" + digest, pid))
        cx.execute(
            "INSERT INTO settings VALUES(?,?)",
            ("auto:" + pid + ":" + sub, dump(dict(hash=digest, files=entries))),
        )
        count -= 1
    for r in previous[count:]:
        dest = folder / r["key"].split(":")[-1]
        data = json.loads(r["body"])
        manifest = dest / "backup.json"
        if (
            dest.parent != folder
            or manifest.resolve() != manifest
            or not manifest.exists()
            or hashlib.sha256(manifest.read_bytes()).hexdigest() != data["hash"]
        ):
            continue
        for name, stat in data["files"].items():
            file = dest / name
            if (
                file.is_relative_to(dest)
                and file.resolve() == file
                and file.is_file()
                and stat == [file.stat().st_size, file.stat().st_mtime_ns]
            ):
                file.unlink()
        manifest.unlink()
        for sub in [*dest.iterdir(), dest]:
            if sub.is_dir():
                try:
                    sub.rmdir()
                except OSError:
                    pass
        cx.execute("DELETE FROM settings WHERE key=?", (r["key"],))


def save_manifest(cx, pid):
    root = project_root(cx, pid)
    if root == HOME:
        return
    marker = root / "project.aether"
    if not marker.is_file() or marker.read_text("utf8").strip() != pid:
        raise Problem("目录与项目标识不符，已停止写入")
    file = root / "catalog.aether"
    if file.resolve() != file:
        raise Problem("项目清单不能重定向")
    obj = archive(cx, pid)
    obj["projects"][0]["path"] = None
    raw = dump({"format": "aether-2.2", "data": obj}).encode()
    if file.exists():
        before = file.read_bytes()
        if before == raw:
            return
        if not before.startswith(b'{"format": "aether-2.2"'):
            raise Problem("项目清单位置已被其他文件占用")
    cx.publish(file, raw)


def save_on_exit():
    if not os.getenv("AETHER_SESSION"):
        return
    try:
        with db(True) as cx:
            prefs = dict(
                cx.execute(
                    "SELECT key,body FROM settings WHERE key IN ('ui:pid','ui:projectPrefs')"
                )
            )
            pid = prefs.get("ui:pid")
            if pid and json.loads(prefs.get("ui:projectPrefs", "{}")).get("autosave", True):
                save_manifest(cx, pid)
    except (Problem, OSError, ValueError, AttributeError):
        # The live catalog is authoritative if a portable disk was removed.
        return


def validate_archive(cx, data, root):
    # Treat portable manifests as untrusted. Never interpolate arbitrary table/column/type names.
    if set(data) != set(archive(cx, "")) or len(data["projects"]) != 1:
        raise Problem("项目清单结构不支持")
    for table, rows in data.items():
        allowed = {r[1] for r in cx.execute(f"PRAGMA table_info({table})")}
        for r in rows:
            if not set(r) <= allowed:
                raise Problem("项目清单包含未知字段")
            if "id" in r and not re.fullmatch("[0-9a-f]{32}", r["id"]):
                raise Problem("项目标识不合法")
            if table == "resources" and r.get("file"):
                if re.search(r'[:/\\<>|?*"\x00-\x1f]', r["file"]) or r["file"].endswith((".", " ")):
                    raise Problem("资源文件路径无效")
            if table == "datasets":
                if type(r["next_id"]) is not int or r["next_id"] < 1:
                    raise Problem("行号无效")
                if (
                    r.get("original")
                    and not Path(r["original"]).is_absolute()
                    and not managed(root, "originals", r["original"])
                ):
                    raise Problem("原件路径无效")
            if table == "versions":
                fields = json.loads(r["fields"])
                if not fields or any(
                    not re.fullmatch(r"[A-Za-z0-9_ ]+(\(\d+(,\s*\d+)?\))?(\[\])*", v)
                    for v in fields.values()
                ):
                    raise Problem("项目数据类型无法安全读取")
                if r["snapshot"]:
                    if not managed(root, "snapshots", r["snapshot"]):
                        raise Problem("快照路径无效")
                else:
                    rule = json.loads(r["rule"])
                    if (
                        type(rule["row"]) is not int
                        or rule["field"] not in fields
                        or not (0 < r["parent"] < r["version"])
                    ):
                        raise Problem("版本增量无效")


def remap(value, ids):
    if isinstance(value, list):
        return [remap(v, ids) for v in value]
    if isinstance(value, dict):
        return {
            k: {
                **remap(v, ids),
                "id": ids.get(v["id"], v["id"]),
                "project": ids.get(v.get("project"), v.get("project")),
            }
            if k == "object" and isinstance(v, dict) and "id" in v
            else ids.get(v, v)
            if k
            in ("dataset", "did", "input", "objectId", "resource", "sourceId", "resultId", "target")
            and isinstance(v, str)
            else {ids.get(i, i): ver for i, ver in v.items()}
            if k == "dependencies" and isinstance(v, dict)
            else remap(v, ids)
            for k, v in value.items()
        }
    return value


def relink_document(table, row, ids):
    """Rebind only application identifiers, leaving user queries and data intact."""
    if table in ("resources", "revisions", "drafts", "tasks"):
        row["body"] = dump(remap(json.loads(row["body"]), ids))
    if table == "versions" and row.get("rule"):
        rule = json.loads(row["rule"])
        if isinstance(rule, dict) and rule.get("object"):
            row["rule"] = dump(remap(rule, ids))
        if isinstance(rule, dict) and rule.get("agent_task") in ids:
            rule["agent_task"] = ids[rule["agent_task"]]
            row["rule"] = dump(rule)
    if table not in ("tasks", "drafts"):
        return
    body = json.loads(row["body"])
    if table == "drafts":
        tab = body.get("tab", {})
        for key in ("did", "rid"):
            if tab.get(key) in ids:
                tab[key] = ids[tab[key]]
        prefix, sep, suffix = row["tab"].partition(":")
        row["tab"] = tab["key"] = prefix + sep + ids.get(suffix, suffix)
    else:
        req = body.get("request", {})
        req.update(project=row["project"], thread=row["thread"], source=None)
        for output in [*body.get("outputs", []), body.get("result")]:
            if output and output.get("dataset"):
                output["dataset"] = ids.get(output["dataset"], output["dataset"])
        if req.get("current"):
            req["current"] = ids.get(req["current"])
        req["refs"] = [ids[r] for r in req.get("refs", []) if r in ids]
        for out in [*body.get("outputs", []), body.get("result")]:
            if not out:
                continue
            if out.get("resource"):
                out["resource"] = ids.get(out["resource"], out["resource"])
            if out.get("data"):
                out["data"].pop("token", None)
        # A pending preview belongs to the source catalog. Never replay it in a copy.
        if body.get("pending") or row["state"] == "approval":
            row["state"] = "cancelled"
            for key in ("pending", "proposed"):
                body.pop(key, None)
        elif row["state"] == "running":
            row["state"] = "paused"
    row["body"] = dump(body)


@router.post("/projects/open")
def open_project(spec: Location):
    root = local(spec.path)
    if root.is_file():
        root = root.parent
    with db(True) as cx:
        row = cx.execute("SELECT id FROM projects WHERE path=?", (str(root),)).fetchone()
        if row:
            pid = row[0]
        else:
            portable = (root / "catalog.aether").is_file()
            try:
                if portable:
                    doc = json.loads((root / "catalog.aether").read_bytes())
                    if doc["format"] != "aether-2.2":
                        raise Problem("项目格式不兼容")
                    data = doc["data"]
                else:
                    import hashlib

                    raw = (root / "backup.json").read_bytes()
                    one(
                        cx,
                        "SELECT key FROM settings WHERE key=?",
                        "backup:" + hashlib.sha256(raw).hexdigest(),
                    )
                    data = json.loads(raw)
                validate_archive(cx, data, root)
            except (OSError, TypeError, ValueError, KeyError, AttributeError):
                raise Problem("请选择有效的 Aether 项目目录或已登记备份") from None
            ids = {
                r["id"]: uid()
                for key in ("projects", "datasets", "resources", "tasks")
                for r in data[key]
            }
            for table in archive(cx, ""):
                rows = data[table]
                for obj in rows:
                    for k in ("id", "project", "dataset", "resource"):
                        if k in obj and obj[k] is not None:
                            obj[k] = ids[obj[k]]
                    if table == "tasks":
                        obj["thread"] = ids.get(obj.get("thread"), obj["id"])
                    if table == "projects":
                        pid = obj["id"]
                        obj.update(path=str(root), state="active", hidden=0)
                    relink_document(table, obj, ids)
                    cx.execute(
                        f"INSERT INTO {table} ({','.join(obj)}) VALUES ({','.join('?' for _ in obj)})",
                        tuple(obj.values()),
                    )
            sources = list(files(cx, pid))
            if not all(p.is_file() for p in sources):
                raise Problem("备份缺少数据文件")
            if (
                portable
                and not (root / "project.aether").exists()
                and (root / "resources").is_dir()
                and (root / "snapshots").is_dir()
            ):
                dest = root
            else:
                dest = folder(cx, str(root.parent), root.name[:100] + "-恢复-" + pid[:6])
            for source in sources if dest != root else []:
                cx.owned.add(dest / source.parent.name / source.name)
                shutil.copy2(source, dest / source.parent.name / source.name)
            cx.publish(dest / "project.aether", pid.encode())
            cx.execute("UPDATE projects SET path=? WHERE id=?", (str(dest), pid))
            root = dest
            save_manifest(cx, pid)
        cx.execute(
            "UPDATE projects SET hidden=0,opened=CURRENT_TIMESTAMP,state='active' WHERE id=?",
            (pid,),
        )
        return {"id": pid, "path": str(root)}


@router.post("/projects/{pid}")
def operate(pid: str, spec: Operation):
    remove = []
    with db(True) as cx:
        p = one(cx, "SELECT * FROM projects WHERE id=?", pid)
        root = Path(p["path"] or HOME)
        action = spec.action
        if action == "reveal":
            if not root.is_dir():
                raise Problem("项目目录不可用")
            if os.name == "nt":
                os.startfile(root)
            else:
                subprocess.Popen(["open" if sys.platform == "darwin" else "xdg-open", str(root)])
        if action == "save":
            save_manifest(cx, pid)
            if spec.backups:
                auto_backup(cx, pid, spec.backups)
        if action == "hide":
            cx.execute("UPDATE projects SET hidden=1 WHERE id=?", (pid,))
        if action == "folder":
            if root == HOME or not (root / "project.aether").is_file():
                raise Problem("旧项目请先迁移")
            name = check_name(spec.value)
            if re.search(r'[<>:"/\\|?*]', name) or name.endswith(".") or name in (".", ".."):
                raise Problem("文件夹名称无效")
            dest = root.with_name(name)
            if dest.exists():
                raise Problem("文件夹已存在")
            if cx.execute(
                "SELECT 1 FROM tasks WHERE project=? AND state IN ('running','approval')", (pid,)
            ).fetchone():
                raise Problem("请先完成当前任务")
            root.rename(dest)
            cx.renamed_dirs.append((root, dest))
            cx.execute("UPDATE projects SET path=? WHERE id=?", (str(dest), pid))
            root = dest
            save_manifest(cx, pid)
        if action == "relink":
            path = local(spec.path)
            prev = one(
                cx, "SELECT original FROM datasets WHERE project=? AND id=?", pid, spec.value
            )["original"]
            if (
                not path.is_file()
                or not prev
                or not Path(prev).is_absolute()
                or path.suffix.lower() != Path(prev).suffix.lower()
            ):
                raise Problem("请选择同格式的外部文件")
            cx.execute("UPDATE datasets SET original=? WHERE id=?", (str(path), spec.value))
        if action == "recent":
            cx.execute("UPDATE projects SET hidden=0,opened=CURRENT_TIMESTAMP WHERE id=?", (pid,))
        if action in ("memory", "rename"):
            key = "memory" if action == "memory" else "name"
            cx.execute(
                f"UPDATE projects SET {key}=? WHERE id=?",
                (spec.value if key == "memory" else check_name(spec.value), pid),
            )
        if action == "trash":
            if cx.execute(
                "SELECT 1 FROM tasks WHERE project=? AND state='running'", (pid,)
            ).fetchone():
                raise Problem("请先暂停项目中正在执行的任务")
            if cx.execute("SELECT COUNT(*) FROM projects WHERE state='active'").fetchone()[0] <= 1:
                raise Problem("请先新建一个项目，保留工作台入口")
            from .sources import disconnect

            for (sid,) in cx.execute("SELECT id FROM sources WHERE project=?", (pid,)):
                disconnect(sid)
            cx.execute("UPDATE projects SET state='trash' WHERE id=?", (pid,))
        if action == "restore":
            cx.execute("UPDATE projects SET state='active' WHERE id=?", (pid,))
        if action == "purge" and root != HOME and p["state"] == "trash" and p["name"] == spec.value:
            marker = root / "project.aether"
            if marker.is_file() and marker.read_text("utf8") == pid:
                manifest = root / "catalog.aether"
                if manifest.is_file() and manifest.read_bytes().startswith(
                    b'{"format": "aether-2.2"'
                ):
                    remove.append(manifest)
                remove.append(marker)
        if action == "purge":
            if p["state"] != "trash" or p["name"] != spec.value:
                raise Problem("仅能永久删除回收站内名称匹配的项目")
            for d in cx.execute("SELECT id FROM datasets WHERE project=?", (pid,)).fetchall():
                purge_dataset(cx, pid, d[0], remove)
            cx.execute("DELETE FROM drafts WHERE project=?", (pid,))
            from .sources import disconnect, forget

            for r in cx.execute("SELECT id,body FROM sources WHERE project=?", (pid,)).fetchall():
                disconnect(r["id"])
                if json.loads(r["body"])["remember"]:
                    forget(r["id"])
                cx.execute("DELETE FROM sql_log WHERE dataset=?", (r["id"],))
            cx.execute("DELETE FROM sources WHERE project=?", (pid,))
            cx.execute("DELETE FROM tasks WHERE project=?", (pid,))
            cx.execute("DELETE FROM projects WHERE id=?", (pid,))
            cx.execute(
                "DELETE FROM settings WHERE key IN (?,?)", ("ui:tabs:" + pid, "retention:" + pid)
            )
        if action == "cache":
            discard_previews(cx, pid, remove)
            remove.extend(removable_cache())
        if action == "prune":
            if spec.value != p["name"]:
                raise Problem("项目名称已变化，请刷新重试")
            cx.execute(
                "DELETE FROM revisions WHERE resource IN (SELECT id FROM resources WHERE project=?)",
                (pid,),
            )
            for d in cx.execute("SELECT * FROM datasets WHERE project=?", (pid,)).fetchall():
                keep = {d["head"], *json.loads(d["redo"])}
                keep.update(
                    r[0]
                    for r in cx.execute("SELECT version FROM resources WHERE dataset=?", (d["id"],))
                )
                for row in cx.execute("SELECT body FROM drafts WHERE project=?", (pid,)):
                    draft = json.loads(row[0])
                    if draft.get("tab", {}).get("did") == d["id"]:
                        keep.add(draft.get("version"))
                keep.update(
                    r[0]
                    for r in cx.execute(
                        "SELECT version FROM tasks WHERE dataset=? AND state IN ('running','waiting','paused','approval')",
                        (d["id"],),
                    )
                )
                versions = {
                    r["version"]: r
                    for r in cx.execute("SELECT * FROM versions WHERE dataset=?", (d["id"],))
                }
                for k in list(keep):
                    while k in versions and not versions[k]["snapshot"]:
                        k = versions[k]["parent"]
                        keep.add(k)
                for k, r in versions.items():
                    if k in keep:
                        continue
                    path = managed(root, "snapshots", r["snapshot"])
                    if path:
                        remove.append(path)
                    cx.execute(
                        "UPDATE versions SET parent=NULL WHERE dataset=? AND parent=?", (d["id"], k)
                    )
                    cx.execute("DELETE FROM versions WHERE dataset=? AND version=?", (d["id"], k))
        if action in ("backup", "migrate", "copy", "saveAs"):
            import hashlib

            dest = folder(cx, spec.path, check_name(spec.value or p["name"]))
            for source in files(cx, pid):
                cx.owned.add(dest / source.parent.name / source.name)
                shutil.copy2(source, dest / source.parent.name / source.name)
            if action == "backup":
                raw = dump(archive(cx, pid)).encode()
                (dest / "backup.json").write_bytes(raw)
                cx.execute(
                    "INSERT OR IGNORE INTO settings VALUES(?,?)",
                    ("backup:" + hashlib.sha256(raw).hexdigest(), pid),
                )
            if action in ("copy", "saveAs"):
                data = archive(cx, pid)
                data["projects"][0].update(name=dest.name, path=None)
                (dest / "catalog.aether").write_text(
                    dump({"format": "aether-2.2", "data": data}), encoding="utf8"
                )
                return {"path": str(dest), "open": action == "saveAs"}
            if action == "migrate":
                # Keep the old directory intact as a rollback copy.
                (dest / "project.aether").write_text(pid, encoding="utf8")
                cx.execute("UPDATE projects SET path=? WHERE id=?", (str(dest), pid))
            if action == "migrate":
                save_manifest(cx, pid)
            return {"path": str(dest)}
    unlink_unused(remove)
    return {"path": str(root), "files": len(remove)}


def save_resource(cx, spec: Resource, expected=None):
    ds = info(cx, spec.dataset, spec.version)
    rid = spec.id or uid()
    name = spec.name = check_name(spec.name)
    index = 2
    while cx.execute(
        "SELECT 1 FROM resources WHERE project=? AND kind=? AND name=? AND id<>? AND state='active'",
        (ds["project"], spec.kind, spec.name, rid),
    ).fetchone():
        spec.name = f"{name[:138]} ({index})"
        index += 1
    values = (check_name(spec.name), spec.version, dump(spec.body))
    if spec.id:
        r = one(
            cx,
            "SELECT * FROM resources WHERE id=? AND dataset=? AND kind=? AND state='active'",
            rid,
            ds["id"],
            spec.kind,
        )
        if expected is not None and expected != r["revision"]:
            raise Problem("资源已发生变化，请重开后再保存", 409)
        cx.execute(
            "INSERT INTO revisions SELECT id,revision,name,version,body,updated FROM resources WHERE id=?",
            (rid,),
        )
        cx.execute(
            "UPDATE resources SET name=?,version=?,body=?,updated=CURRENT_TIMESTAMP,revision=revision+1 WHERE id=?",
            (*values, rid),
        )
    else:
        cx.execute(
            "INSERT INTO resources(id,project,dataset,kind,name,version,body) VALUES(?,?,?,?,?,?,?)",
            (rid, ds["project"], ds["id"], spec.kind, *values),
        )
    return dict(
        id=rid,
        path=mirrors.publish(cx, ds["root"], rid),
        revision=one(cx, "SELECT revision FROM resources WHERE id=?", rid)["revision"],
    )


@router.post("/resources")
def save(spec: Resource):
    with db(True) as cx:
        return save_resource(cx, spec, spec.revision)


@router.get("/resources/{rid}/history")
def history(rid: str):
    with db() as cx:
        return [
            dict(r)
            for r in cx.execute(
                "SELECT revision,name,version,updated FROM revisions WHERE resource=? ORDER BY revision DESC",
                (rid,),
            )
        ]


@router.post("/items/{item}")
def manage(item: str, spec: Manage):
    remove = []
    with db(True) as cx:
        table = (
            "datasets"
            if cx.execute("SELECT 1 FROM datasets WHERE id=?", (item,)).fetchone()
            else "resources"
        )
        r = one(cx, f"SELECT * FROM {table} WHERE id=?", item)
        action = spec.action
        if action in ("trash", "remove", "restore"):
            if table == "resources" and action == "restore":
                info(cx, r["dataset"])
            cx.execute(
                f"UPDATE {table} SET state=? WHERE id=?",
                ("active" if action == "restore" else action, item),
            )
        elif action == "purge":
            if r["state"] != "trash" or (spec.value and r["name"] != spec.value):
                raise Problem("资源状态或名称已变化，请刷新重试")
            if table == "datasets":
                purge_dataset(cx, r["project"], item, remove)
            else:
                remove.extend(mirrors.removable(cx, r["project"], rid=item))
                cx.execute("DELETE FROM revisions WHERE resource=?", (item,))
                cx.execute("DELETE FROM resources WHERE id=?", (item,))
            cx.execute(
                "DELETE FROM drafts WHERE project=? AND instr(body,?)>0", (r["project"], item)
            )
        elif action == "rename" and table == "datasets":
            cx.execute("UPDATE datasets SET name=? WHERE id=?", (check_name(spec.value), item))
        else:
            if table != "resources":
                raise Problem("数据集请使用版本记录恢复")
            old = (
                one(
                    cx,
                    "SELECT * FROM revisions WHERE resource=? AND revision=?",
                    item,
                    spec.revision,
                )
                if action == "revert"
                else r
            )
            save_resource(
                cx,
                Resource(
                    id=item,
                    name=old["name"] if action == "revert" else spec.value,
                    kind=r["kind"],
                    dataset=r["dataset"],
                    version=old["version"],
                    body=json.loads(old["body"]),
                ),
            )
    unlink_unused(remove)
    return {"ok": True}


class Batch(Strict):
    ids: list[str] = Field(min_length=1, max_length=10000)
    action: Literal["trash", "restore", "purge"]
    confirmed: bool = False


@router.post("/projects/{pid}/batch")
def batch(pid: str, spec: Batch):
    remove = []
    if spec.action == "purge" and not spec.confirmed:
        raise Problem("永久删除需要确认")
    with db(True) as cx:
        project_root(cx, pid)
        ids = set(spec.ids)
        rows = [
            dict(r)
            for r in cx.execute(
                "SELECT id,id dataset,1 main,state FROM datasets WHERE project=? UNION ALL SELECT id,dataset,0,state FROM resources WHERE project=?",
                (pid, pid),
            )
            if r["id"] in ids
        ]
        if len(rows) != len(ids):
            raise Problem("资源列表已变化，请刷新")
        datasets = {r["dataset"] for r in rows if r["main"]}
        for row in rows:
            table = "datasets" if row["main"] else "resources"
            key = row["id"]
            if spec.action == "restore":
                if not row["main"] and row["dataset"] not in datasets:
                    info(cx, row["dataset"])
                cx.execute(f"UPDATE {table} SET state='active' WHERE id=?", (key,))
            elif spec.action == "trash":
                if row["state"] != "active":
                    raise Problem("资源已移除")
                cx.execute(f"UPDATE {table} SET state='trash' WHERE id=?", (key,))
            else:
                if row["main"]:
                    if cx.execute(
                        "SELECT 1 FROM tasks WHERE dataset=? AND state='running'", (key,)
                    ).fetchone():
                        raise Problem("请先暂停关联任务")
                    purge_dataset(cx, pid, key, remove)
                elif row["dataset"] not in datasets:
                    remove.extend(mirrors.removable(cx, pid, rid=key))
                    cx.execute("DELETE FROM revisions WHERE resource=?", (key,))
                    cx.execute("DELETE FROM resources WHERE id=?", (key,))
                cx.execute("DELETE FROM drafts WHERE project=? AND instr(body,?)>0", (pid, key))
    unlink_unused(remove)
    return {"count": len(ids)}


@router.get("/drafts/{pid}")
def drafts(pid: str):
    with db() as cx:
        return {
            r[0]: json.loads(r[1])
            for r in cx.execute("SELECT tab,body FROM drafts WHERE project=?", (pid,))
        }


@router.post("/drafts/{pid}")
def draft(pid: str, changes: dict):
    with db(True) as cx:
        project_root(cx, pid)
        for tab, body in changes.items():
            if body is None:
                cx.execute("DELETE FROM drafts WHERE project=? AND tab=?", (pid, tab))
            else:
                cx.execute("INSERT OR REPLACE INTO drafts VALUES(?,?,?)", (pid, tab, dump(body)))
    return {"ok": True}


@router.post("/data/{did}/sql")
async def execute_sql(did: str, spec: query.Query):
    return await compute(query.logged, did, spec)


@router.post("/data/{did}/sql/{token}/{decision}")
def decide_sql(did: str, token: str, decision: Literal["commit", "rollback"]):
    return query.confirm(did, token, decision == "commit")


@router.get("/data/{did}/sql")
def sql_history(did: str):
    with db() as cx:
        ds = info(cx, did)
        tables = [
            {**r, "fields": info(cx, r["id"])["fields"]} for r in query.catalog(cx, ds).values()
        ]
        for t in tables:
            origin = cx.execute(
                "SELECT json_extract(sources.body,'$.name') name,syncs.updated,syncs.sql FROM syncs LEFT JOIN sources ON syncs.source=sources.id WHERE syncs.dataset=?",
                (t["id"],),
            ).fetchone()
            if origin:
                t["origin"] = dict(origin)
        return dict(
            tables=tables,
            history=[
                dict(r)
                for r in cx.execute(
                    "SELECT * FROM sql_log WHERE dataset=? ORDER BY rowid DESC LIMIT 50", (did,)
                )
            ],
        )

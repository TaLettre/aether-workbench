"""Readable, application-managed projections. Edited external files are never overwritten."""

import hashlib
import json
import re
from pathlib import Path

from .storage import HOME, Problem, one


def mirror_path(root, filename):
    if not filename or Path(filename).name != filename:
        return None
    path = root / "resources" / filename
    if not path.is_relative_to(root) or path.resolve() != path:
        raise Problem("资源目录不能重定向")
    return path


def digest(content):
    return hashlib.sha256(content).hexdigest()


def publish(cx, root, rid):
    r = one(cx, "SELECT * FROM resources WHERE id=?", rid)
    body = json.loads(r["body"])
    kind = r["kind"]
    extension = {"query": "sql", "analysis": "py", "chart": "chart.json", "report": "md"}[kind]
    if kind == "analysis" and not body.get("python", bool(body.get("code"))):
        extension = "stats.json"
    if extension in ("sql", "py"):
        content = str(body.get("code", ""))
    elif kind == "report":
        content = f"# {r['name']}\n\n数据版本 v{r['version']}\n\n{body.get('conclusion', '')}\n\n## 局限\n\n{body.get('limit', '')}\n\n## 查询\n\n\x60\x60\x60sql\n{body.get('sql', '')}\n\x60\x60\x60\n"
    else:
        content = json.dumps(body, ensure_ascii=False, indent=2)
    raw = content.encode("utf8")
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", r["name"])[:65]
    filename = r["file"] or f"{rid[:12]}-{stem}.{extension}"
    path = mirror_path(root, filename)
    if path.exists() and digest(path.read_bytes()) != r["digest"]:
        raise Problem("文件已在工作台外更改，请另存为副本以保留外部编辑", 409)
    path.parent.mkdir(exist_ok=True)
    cx.publish(path, raw)
    cx.execute("UPDATE resources SET file=?,digest=? WHERE id=?", (filename, digest(raw), rid))
    return str(path)


def removable(cx, pid, did=None, rid=None):
    root = Path(one(cx, "SELECT path FROM projects WHERE id=?", pid)["path"] or HOME)
    for r in cx.execute("SELECT * FROM resources WHERE project=? AND file IS NOT NULL", (pid,)):
        if (did and r["dataset"] != did) or (rid and r["id"] != rid):
            continue
        path = mirror_path(root, r["file"])
        if path and path.is_file() and digest(path.read_bytes()) == r["digest"]:
            yield path

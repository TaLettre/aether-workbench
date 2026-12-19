"""Storage measurements, explicit cleanup and opt-in retention at startup."""

import json
import re
import time
from typing import Literal

from fastapi import APIRouter

from .conversations import erase
from .models import Strict
from .storage import HOME, db, project_root
from .workspace import files, managed, removable_cache, unlink_unused

router = APIRouter(prefix="/api/maintenance")
LOG = "dataset IN (SELECT id FROM datasets WHERE project=? UNION SELECT id FROM sources WHERE project=?)"


def size(files):
    return sum(p.stat().st_size for p in set(files) if p.is_file())


def orphans(cx, pid):
    root = project_root(cx, pid)
    names = {r[0] for r in cx.execute("SELECT snapshot FROM versions WHERE snapshot IS NOT NULL")}
    for row in cx.execute("SELECT body FROM sql_pending"):
        names.update(c.get("snapshot") for c in json.loads(row[0])["changes"])
    for p in (root / "snapshots").glob("*.parquet"):
        if (
            p.name not in names
            and managed(root, "snapshots", p.name)
            and time.time() - p.stat().st_mtime > 86400
        ):
            yield p


def tempfiles():
    for path in (HOME / "tmp").glob("*.part"):
        if (
            re.fullmatch(r"[a-f0-9]{32}\.part", path.name)
            and not path.is_symlink()
            and time.time() - path.stat().st_mtime > 86400
        ):
            yield path


def sizes(pid):
    with db() as cx:
        root = project_root(cx, pid)

        def total(sql, *args):
            expr, _, tables = sql.partition(" FROM ")
            return cx.execute(
                f"SELECT COALESCE(SUM(length(CAST({expr} AS BLOB))),0) FROM {tables}", args
            ).fetchone()[0]

        owned = list(files(cx, pid))
        old = {
            r[0]
            for r in cx.execute(
                "SELECT snapshot FROM versions JOIN datasets ON dataset=id WHERE project=? AND version<>head",
                (pid,),
            )
        }
        trash = set()
        for r in cx.execute("SELECT id FROM datasets WHERE project=? AND state='trash'", (pid,)):
            trash.update(files(cx, pid, r[0]))
        for r in cx.execute("SELECT file FROM resources WHERE project=? AND state='trash'", (pid,)):
            if r[0]:
                trash.add(root / "resources" / r[0])
        policy = cx.execute(
            "SELECT body FROM settings WHERE key=?", ("retention:" + pid,)
        ).fetchone()
        return dict(
            project=size(p for p in owned if p.parent.name != "snapshots"),
            snapshots=size(p for p in owned if p.parent.name == "snapshots"),
            history=size(p for p in owned if p.name in old)
            + total(
                "body FROM revisions WHERE resource IN (SELECT id FROM resources WHERE project=?)",
                pid,
            ),
            chat=total(
                "json_remove(body,'$.outputs','$.result','$.steps') FROM tasks WHERE project=?", pid
            ),
            tools=total(
                "coalesce(json_extract(body,'$.outputs'),'')||coalesce(json_extract(body,'$.result'),'')||coalesce(json_extract(body,'$.steps'),'') FROM tasks WHERE project=?",
                pid,
            ),
            sql=total("sql FROM sql_log WHERE " + LOG, pid, pid),
            drafts=total("body FROM drafts WHERE project=?", pid),
            trash=size(trash),
            temp=size(tempfiles()),
            cache=size(removable_cache()),
            unused=size(orphans(cx, pid)),
            days=int(policy[0]) if policy else 0,
        )


@router.get("/{pid}")
def stats(pid: str):
    return sizes(pid)


class Cleanup(Strict):
    action: Literal["chat", "sql", "temp", "cache", "unused", "vacuum", "policy"]
    days: Literal[0, 7, 30, 90] = 0


def catalog_size():
    return size(HOME.glob("projects.sqlite*"))


@router.post("/{pid}")
def cleanup(pid: str, spec: Cleanup):
    paths = []
    before = catalog_size()
    with db(True) as cx:
        project_root(cx, pid)
        if spec.action == "policy":
            cx.execute(
                "INSERT OR REPLACE INTO settings VALUES(?,?)", ("retention:" + pid, str(spec.days))
            )
            return dict(freed=0)
        if spec.action == "unused":
            paths = list(orphans(cx, pid))
        if spec.action == "temp":
            paths = list(tempfiles())
        if spec.action == "cache":
            paths = list(removable_cache())
        before += size(paths)
        if spec.action == "chat":
            erase(
                cx,
                pid,
                {
                    r[0]
                    for r in cx.execute("SELECT DISTINCT thread FROM tasks WHERE project=?", (pid,))
                },
            )
        if spec.action == "sql":
            cx.execute("DELETE FROM sql_log WHERE " + LOG, (pid, pid))
    unlink_unused(paths)
    if spec.action == "vacuum":
        with db() as cx:
            cx.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            cx.execute("VACUUM")
            cx.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    return dict(freed=max(0, before - size(paths) - catalog_size()))


def retain():
    with db(True) as cx:
        for item in cx.execute(
            "SELECT key,body FROM settings WHERE key LIKE 'retention:%'"
        ).fetchall():
            pid = item[0].split(":", 1)[1]
            days = int(item[1])
            if days not in (7, 30, 90):
                continue
            cutoff = f"-{days} days"
            cx.execute(
                """DELETE FROM tasks WHERE project=? AND thread IN (
            SELECT thread FROM tasks WHERE project=? GROUP BY thread
            HAVING max(updated)<datetime('now',?) AND max(state NOT IN ('done','cancelled'))=0)""",
                (pid, pid, cutoff),
            )
            cx.execute(
                "DELETE FROM sql_log WHERE " + LOG + " AND created<datetime('now',?)",
                (pid, pid, cutoff),
            )

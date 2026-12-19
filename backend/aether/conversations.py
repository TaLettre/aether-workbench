"""Threads are scoped to a project. Task payloads stay out of history search results."""

import json
from datetime import date
from typing import Literal

from fastapi import APIRouter, Query
from pydantic import Field

from .models import Strict
from .storage import Problem, db, one, project_root

router = APIRouter(prefix="/api/threads")


@router.get("/{pid}")
def listing(
    pid: str,
    q: str = "",
    start: date | None = None,
    end: date | None = None,
    offset: int = Query(0, ge=0),
):
    with db() as cx:
        return [
            dict(r)
            for r in cx.execute(
                """
        WITH recent AS (
        SELECT thread,COALESCE(title,substr(json_extract(body,'$.request.prompt'),1,40)) title,
        updated,state,json_extract(body,'$.request.mode') mode,
        row_number() OVER(PARTITION BY thread ORDER BY updated DESC,rowid DESC) rn,
        max(instr(lower(COALESCE(title,'')||' '||json_extract(body,'$.request.prompt')||' '||coalesce(json_extract(body,'$.result.text'),'')),lower(?))) OVER(PARTITION BY thread) hit,
        rowid seq FROM tasks WHERE project=?)
        SELECT thread,title,updated,state,mode FROM recent WHERE rn=1 AND hit>0
        AND date(updated,'localtime') BETWEEN ? AND ? ORDER BY updated DESC,seq DESC LIMIT 30 OFFSET ?
        """,
                (q, pid, str(start or date.min), str(end or date.max), offset),
            )
        ]


@router.get("/{pid}/{thread}")
def turns(pid: str, thread: str, offset: int = Query(0, ge=0)):
    with db() as cx:
        return [
            {**dict(r), "body": json.loads(r["body"])}
            for r in cx.execute(
                "SELECT * FROM tasks WHERE project=? AND thread=? ORDER BY rowid DESC LIMIT 20 OFFSET ?",
                (pid, thread, offset),
            )
        ][::-1]


class Action(Strict):
    action: Literal["rename", "delete", "range", "all"]
    ids: list[str] = Field(default_factory=list, max_length=500)
    title: str = Field(default="", max_length=120)
    start: date | None = None
    end: date | None = None


def erase(cx, pid, ids):
    for key in ids:
        rows = cx.execute("SELECT * FROM tasks WHERE project=? AND thread=?", (pid, key)).fetchall()
        for row in rows:
            if row["state"] == "running":
                raise Problem("会话中有运行中的任务，请先暂停")
            pending = json.loads(row["body"]).get("pending") or {}
            if pending.get("type") in ("sql", "clean") and row["state"] != "cancelled":
                raise Problem("请先取消或处理待审批的写入")
        cx.execute("DELETE FROM tasks WHERE project=? AND thread=?", (pid, key))


@router.post("/{pid}")
def manage(pid: str, spec: Action):
    with db(True) as cx:
        project_root(cx, pid)
        ids = set(spec.ids)
        if spec.action == "rename":
            if len(ids) != 1 or not spec.title.strip():
                raise Problem("请输入会话名称")
            one(cx, "SELECT id FROM tasks WHERE project=? AND thread=?", pid, spec.ids[0])
            cx.execute(
                "UPDATE tasks SET title=? WHERE project=? AND thread=?",
                (spec.title.strip(), pid, spec.ids[0]),
            )
        else:
            if spec.action in ("range", "all"):
                if spec.action == "range" and not (spec.start or spec.end):
                    raise Problem("请指定日期")
                ids = {
                    r[0]
                    for r in cx.execute(
                        "SELECT thread FROM tasks WHERE project=? GROUP BY thread HAVING date(max(updated),'localtime') BETWEEN ? AND ?",
                        (pid, str(spec.start or date.min), str(spec.end or date.max)),
                    )
                }
            erase(cx, pid, ids)
        return {"count": len(ids)}

"""Preview and commit use the same deterministic lazy plan on an immutable version."""

import json
from contextlib import contextmanager
from typing import Literal

import polars as pl
from pydantic import Field

from .models import Strict
from .storage import (
    HOME,
    RID,
    Problem,
    check_name,
    check_version,
    commit_version,
    connection,
    db,
    dump,
    filename,
    info,
    one,
    snapshot,
    source,
    uid,
)

LABELS = {
    "fill": "填充缺失值",
    "drop": "删除缺失行",
    "duplicate": "删除重复行",
    "convert": "转换字段类型",
    "date": "标准化日期",
    "outlier": "标记异常值",
}
CAST = {
    "整数": pl.Int64,
    "小数": pl.Float64,
    "日期": pl.Date,
    "文本": pl.String,
    "布尔": pl.Boolean,
    "金额": pl.Decimal(30, 2),
}


class Rule(Strict):
    op: Literal["fill", "drop", "duplicate", "convert", "date", "outlier"]
    field: str = ""
    value: str = Field(default="", max_length=2048)
    dtype: str = "文本"


class Preview(Strict):
    version: int
    rule: Rule
    agent_task: str | None = None


@contextmanager
def frame(cx, ds):
    q, path, depth = source(cx, ds)
    scratch = None
    if depth:
        with connection() as con:
            scratch = HOME / "snapshots" / snapshot(con, q)
            path = scratch
    try:
        yield pl.scan_parquet(path)
    finally:
        if scratch:
            scratch.unlink(missing_ok=True)


def make_plan(df, ds, rule):
    fields = ds["fields"]
    k = rule.field
    if rule.op == "duplicate":
        return ~pl.struct(list(fields)).is_first_distinct(), None, None
    if k not in fields:
        raise Problem("请选择有效的清洗字段")
    col = pl.col(k)
    dtype = df.collect_schema()[k]
    if rule.op == "fill":
        return col.is_null(), col.fill_null(pl.lit(rule.value).cast(dtype)), k
    if rule.op == "drop":
        return col.is_null(), None, None
    if rule.op == "convert":
        if rule.dtype not in CAST:
            raise Problem("该目标类型不可用")
        target = CAST[rule.dtype]
        if target == pl.Boolean and dtype == pl.String:
            expr = col.str.to_lowercase().replace_strict(
                {"true": True, "false": False, "1": True, "0": False}, return_dtype=pl.Boolean
            )
        else:
            expr = col.cast(target, strict=True)
        return col.is_not_null(), expr, k
    if rule.op == "date":
        text = (
            col.cast(pl.String)
            .str.strip_chars()
            .str.replace_all(r"[年/.]", "-")
            .str.replace_all("月", "-")
            .str.replace_all("日", "")
        )
        parsed = pl.coalesce(
            [
                text.str.strptime(pl.Date, fmt, strict=False)
                for fmt in ("%Y-%m-%d", "%Y%m%d", "%Y-%m-%d %H:%M:%S")
            ]
        )
        return col.is_not_null(), parsed, k
    if not dtype.is_numeric():
        raise Problem("异常值检测需要数值列")
    tag = check_name(k + "_异常")
    if tag.lower() in (name.lower() for name in fields):
        raise Problem("异常标记列已经存在")
    value = col.cast(pl.Float64)
    q1, q3 = value.quantile(0.25, "linear"), value.quantile(0.75, "linear")
    mark = ((value < q1 - 1.5 * (q3 - q1)) | (value > q3 + 1.5 * (q3 - q1))).fill_null(False)
    return mark, mark, tag


def transform(cx, ds, rule, write=False):
    with frame(cx, ds) as df:
        mask, expr, target = make_plan(df, ds, rule)
        after = df.filter(~mask) if expr is None else df.with_columns(expr.alias(target))
        if write:
            name = uid() + ".parquet"
            out = ds["root"] / "snapshots" / name
            try:
                after.sink_parquet(out, compression="zstd", maintain_order=True)
                with connection() as con:
                    src = f"read_parquet({filename(out)})"
                    fields = {
                        r[0]: r[1]
                        for r in con.execute(
                            f"DESCRIBE SELECT * EXCLUDE({RID}) FROM {src}"
                        ).fetchall()
                    }
                    n = con.execute(f"SELECT count(*) FROM {src}").fetchone()[0]
                return name, n, fields
            except BaseException:
                out.unlink(missing_ok=True)
                raise
        key = rule.field
        parts = [mask.sum().alias("affected")]
        if expr is not None:
            parts.append(expr.null_count().alias("invalid"))
        stats = df.select(parts).collect(engine="streaming").row(0, named=True)
        if rule.op in ("convert", "date") and stats["invalid"] > ds["n"] - stats["affected"]:
            raise Problem("存在无法转换的值，请先修正日期或字段格式")
        if expr is None:
            values = df.filter(mask).head(8).collect(engine="streaming").to_dicts()
            samples = [
                {
                    "行 ID": r[RID],
                    "之前": dump({k: v for k, v in r.items() if k != RID})[:300],
                    "之后": "删除此行",
                }
                for r in values
            ]
        else:
            values = (
                df.select(
                    pl.col(RID), mask.alias("changed"), pl.col(key).alias("old"), expr.alias("new")
                )
                .filter(pl.col("changed"))
                .head(8)
                .collect(engine="streaming")
                .to_dicts()
            )
            samples = [
                {
                    "行 ID": r[RID],
                    "之前": str(r["old"]) if r["old"] is not None else None,
                    "之后": str(r["new"]),
                }
                for r in values
            ]
        return {
            "affected": stats["affected"],
            "sample": samples,
            "label": LABELS[rule.op],
            "field": target,
        }


def preview(did, spec: Preview):
    with db() as cx:
        ds = info(cx, did)
        check_version(ds, spec.version)
        origin = "手动"
        if spec.agent_task:
            task = one(
                cx,
                "SELECT * FROM tasks WHERE id=? AND dataset=? AND version=? AND state IN ('done','approval','running')",
                spec.agent_task,
                did,
                spec.version,
            )
            proposed = json.loads(task["body"])["result"]
            if proposed["tool"] != "clean" or Rule(**proposed["rule"]) != spec.rule:
                raise Problem("Agent 规则已变更，请以手动方式预览")
            origin = "Agent"
        result = transform(cx, ds, spec.rule)
    token = uid()
    body = {
        **result,
        "rule": spec.rule.model_dump(),
        "origin": origin,
        "agent_task": spec.agent_task,
    }
    with db(True) as cx:
        check_version(info(cx, did), spec.version)
        cx.execute(
            "INSERT INTO previews(id,dataset,version,body,state) VALUES(?,?,?,?,'ready')",
            (token, did, spec.version, dump(body)),
        )
    return {"id": token, "base": spec.version, **body}


def respond(did, token, decision, finalize=None):
    with db(True) as cx:
        job = one(cx, "SELECT * FROM previews WHERE id=? AND dataset=?", token, did)
        if job["state"] != "ready" and not (job["state"] == "running" and decision == "cancel"):
            raise Problem("该预览已处理，请重新预览", 409)
        if decision != "accept":
            cx.execute("UPDATE previews SET state=? WHERE id=?", (decision, token))
            if finalize:
                finalize(cx, None)
            return {"state": decision}
        ds = info(cx, did)
        check_version(ds, job["version"])
        cx.execute("UPDATE previews SET state='running' WHERE id=?", (token,))
    body = json.loads(job["body"])
    name = None
    try:
        with db() as cx:
            name, n, fields = transform(cx, ds, Rule(**body["rule"]), True)
        with db(True) as cx:
            if one(cx, "SELECT state FROM previews WHERE id=?", token)["state"] != "running":
                raise Problem("清洗已取消", 409)
            rule = {**body["rule"], "preview": token, "agent_task": body["agent_task"]}
            result = commit_version(
                cx, ds, body["label"], rule, body["affected"], fields, n, name, body["origin"]
            )
            cx.execute("UPDATE previews SET state='done' WHERE id=?", (token,))
            if finalize:
                finalize(cx, None)
        return result
    except BaseException:
        if name:
            (ds["root"] / "snapshots" / name).unlink(missing_ok=True)
        with db(True) as cx:
            cx.execute(
                "UPDATE previews SET state='failed' WHERE id=? AND state='running'", (token,)
            )
        raise

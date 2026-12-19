"""Immutable result sets backed by the same versioned Parquet store as datasets."""

import json

from fastapi import APIRouter

from .models import Named
from .storage import (
    RID,
    Problem,
    check_name,
    check_version,
    connection,
    db,
    describe,
    dump,
    filename,
    info,
    project_root,
    records,
    uid,
)

router = APIRouter(prefix="/api/objects")


def meta(ds):
    rule = json.loads(ds["rule"] or "{}")
    if not isinstance(rule, dict):
        rule = {}
    return dict(
        **(describe(ds) | {"temporary": bool(ds["temporary"])}),
        source=ds["source"],
        origin=rule.get("object", ds["label"]),
        dependencies=rule.get("dependencies", {}),
        columns=len(ds["fields"]),
        complete=True,
        truncated=False,
        persisted=True,
        scope="project",
        expired=ds["version"] != ds["head"],
        aggregated=rule.get("aggregated", False),
    )


def validate(cx, oid, pid, version=None, visited=None):
    ds = info(cx, oid, version)
    if ds["project"] != pid:
        raise Problem("无权访问其他项目的数据对象")
    check_version(ds, ds["version"])
    seen = set() if visited is None else visited
    if oid in seen:
        raise Problem("数据对象依赖成环")
    if ds["temporary"]:
        for parent, v in meta(ds)["dependencies"].items():
            validate(cx, parent, pid, v, seen | {oid})
    return ds


@router.get("/{oid}")
def inspect_object(oid: str):
    with db() as cx:
        ds = info(cx, oid)
        result = meta(ds)
        try:
            validate(cx, oid, ds["project"])
        except Problem:
            result["expired"] = True
        return dict(**result, parameters=json.loads(ds["rule"] or "{}"))


@router.post("/{oid}/save")
def keep(oid: str, spec: Named):
    with db(True) as cx:
        ds = info(cx, oid)
        if not ds["temporary"]:
            raise Problem("该结果已保存")
        cx.execute(
            "UPDATE datasets SET temporary=0,name=? WHERE id=?", (check_name(spec.name), oid)
        )
        return describe(info(cx, oid))


def publish(con, path, sql, pid, rule, label):
    """Evaluate once, derive schema and preview from that snapshot, then atomically register it."""
    try:
        fields = {
            r[0]: r[1] for r in con.execute(f"DESCRIBE SELECT * FROM ({sql}) AS result").fetchall()
        }
        if not fields or any(not c.strip() or c.lower().startswith("__aether") for c in fields):
            raise Problem("请给未命名列或内部保留列指定别名")
        con.execute(
            f"COPY (SELECT row_number() OVER ()::BIGINT AS {RID},* FROM ({sql}) AS result) TO {filename(path)} (FORMAT PARQUET, COMPRESSION ZSTD)"
        )
        with connection() as reader:
            q = f"SELECT * EXCLUDE ({RID}) FROM read_parquet({filename(path)})"
            n = reader.execute(f"SELECT COUNT(*) FROM ({q})").fetchone()[0]
            preview = records(reader.execute(q + " LIMIT 500"))
        oid = uid()
        name = (label + " · " + "、".join(list(fields)[:3]))[:140]
        with db(True) as cx:
            if project_root(cx, pid) != path.parent.parent:
                raise Problem("项目路径已变化")
            for key, version in rule["dependencies"].items():
                validate(cx, key, pid, version)
            cx.execute(
                "INSERT INTO datasets(id,project,name,next_id,temporary) VALUES(?,?,?,?,1)",
                (oid, pid, name, n + 1),
            )
            cx.execute(
                "INSERT INTO versions(dataset,version,snapshot,fields,n,source,label,rule,affected) VALUES(?,1,?,?,?,?,?,?,?)",
                (oid, path.name, dump(fields), n, label, label, dump(rule), n),
            )
            obj = meta(info(cx, oid))
        return dict(object=obj, rows=preview, columns=list(fields), limited=n > len(preview))
    except BaseException:
        path.unlink(missing_ok=True)
        raise


def frame(df, pid, rule, label):
    with db() as cx:
        path = project_root(cx, pid) / "snapshots" / (uid() + ".parquet")
    if df.is_empty() or any(t.is_nested() for t in df.dtypes):
        raise Problem("结果必须为非空二维数据表")
    with connection() as con:
        # Use a temporary Parquet interchange file so the packaged runtime needs no Arrow bridge.
        stage = path.with_name(uid() + ".parquet")
        try:
            df.write_parquet(stage)
            return publish(
                con, path, f"SELECT * FROM read_parquet({filename(stage)})", pid, rule, label
            )
        finally:
            stage.unlink(missing_ok=True)


def collect():
    """Reclaim unreferenced temporary objects on startup, retaining resumable tasks and charts."""
    from .workspace import purge_dataset, unlink_unused

    remove = []
    with db(True) as cx:
        for r in cx.execute(
            "SELECT id,project FROM datasets WHERE temporary=1 AND created<datetime('now','-1 day')"
        ).fetchall():
            key = r["id"]
            if any(
                cx.execute(f"SELECT 1 FROM {table} WHERE instr({col},?) LIMIT 1", (key,)).fetchone()
                for table, col in [
                    ("tasks", "body"),
                    ("tasks", "dataset"),
                    ("resources", "dataset"),
                    ("resources", "body"),
                    ("drafts", "body"),
                    ("revisions", "body"),
                    ("versions", "rule"),
                    ("settings", "body"),
                    ("sql_pending", "body"),
                ]
            ):
                continue
            purge_dataset(cx, r["project"], key, remove)
    unlink_unused(remove)

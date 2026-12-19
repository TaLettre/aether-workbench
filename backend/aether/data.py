import re

from .models import Change, Rows, Scope
from .storage import (
    HOME,
    RID,
    TYPES,
    Problem,
    check_name,
    check_version,
    columns,
    commit_version,
    connection,
    db,
    describe,
    dump,
    filename,
    ident,
    info,
    lit,
    records,
    snapshot,
    source,
    uid,
)


def require(fields, field):
    if field not in fields:
        raise Problem(f"字段「{field}」不存在")
    return ident(field)


def where(fields, scope: Scope):
    parts = []
    if scope.search:
        parts.append(
            "("
            + " OR ".join(
                f"contains(lower({ident(k)}::VARCHAR),lower({lit(scope.search)}))" for k in fields
            )
            + ")"
        )
    ops = {
        "equals": "=",
        "notEqual": "<>",
        "greaterThan": ">",
        "lessThan": "<",
        "greaterThanOrEqual": ">=",
        "lessThanOrEqual": "<=",
    }
    for cond in scope.filters:
        col = require(fields, cond.field)
        val = lit(cond.value)
        if cond.op in ops:
            parts.append(f"{col} {ops[cond.op]} CAST({val} AS {fields[cond.field]})")
        elif cond.op in ("blank", "notBlank"):
            parts.append(f"{col} IS {'NOT' if cond.op == 'notBlank' else ''} NULL")
        else:
            f = {
                "startsWith": "starts_with",
                "endsWith": "ends_with",
                "notContains": "NOT contains",
                "contains": "contains",
            }[cond.op]
            parts.append(f"{f}(lower({col}::VARCHAR),lower({val}))")
    return " WHERE " + " AND ".join(parts) if parts else ""


def rows(did, spec: Rows):
    with db() as cx, connection() as con:
        ds = info(cx, did, spec.version)
        query = source(cx, ds)[0] + where(ds["fields"], spec)
        total = (
            con.execute(f"SELECT count(*) FROM ({query})").fetchone()[0]
            if spec.filters or spec.search
            else ds["n"]
        )
        order = RID
        if spec.order:
            order = f"{require(ds['fields'], spec.order)} {'DESC' if spec.desc else 'ASC'} NULLS LAST, {RID}"
        # Snapshots preserve ID order. The default path uses Parquet row-group skips.
        if not spec.order and not spec.filters and not spec.search:
            page = f"SELECT * FROM ({query}) LIMIT {spec.limit} OFFSET {spec.start}"
        else:
            page = (
                f"SELECT * FROM ({query}) ORDER BY {order} LIMIT {spec.limit} OFFSET {spec.start}"
            )
        return dict(rows=records(con.execute(page)), total=total, version=ds["version"])


def profile(did):
    with db() as cx, connection() as con:
        ds = info(cx, did)
        query = source(cx, ds)[0]
        metrics = []
        for field in ds["fields"]:
            c = ident(field)
            metrics.extend(
                [f"count(*)-count({c})", f"approx_count_distinct({c})", f"min({c})", f"max({c})"]
            )
        data = con.execute(f"SELECT {','.join(metrics)} FROM ({query})").fetchone()
        return [
            {
                "name": k,
                "type": v,
                "missing": data[i * 4],
                "unique": data[i * 4 + 1],
                "min": str(data[i * 4 + 2])[:200] if data[i * 4 + 2] is not None else None,
                "max": str(data[i * 4 + 3])[:200] if data[i * 4 + 3] is not None else None,
            }
            for i, (k, v) in enumerate(ds["fields"].items())
        ]


def typed(con, dtype, val):
    if val is None or (not val and dtype != "VARCHAR"):
        return "NULL"
    if "INT" in dtype and not re.fullmatch(r"[+-]?\d+", val):
        raise Problem("请输入整数")
    if dtype.startswith("DECIMAL"):
        scale = int(dtype.split(",")[-1].strip(")"))
        if not re.fullmatch(r"[+-]?\d+(\.\d{1," + str(max(scale, 1)) + r"})?", val) or (
            "." in val and not scale
        ):
            raise Problem(f"此列最多允许 {scale} 位小数")
    expr = f"CAST({lit(val)} AS {dtype})"
    con.execute(f"SELECT {expr}")
    return expr


def change(did, spec: Change):
    with db() as cx:
        ds = info(cx, did)
        check_version(ds, spec.base)
        query, _, depth = source(cx, ds)
    if spec.op in ("undo", "redo", "restore"):
        with db(True) as cx:
            ds = info(cx, did)
            check_version(ds, spec.base)
            redo = ds["redo"]
            if spec.op == "undo":
                target = ds["parent"]
                redo.append(ds["head"])
            elif spec.op == "redo":
                target = redo.pop() if redo else None
            else:
                target = spec.target
                redo = []
            if not target or target < 1:
                raise Problem("没有可用的目标版本")
            info(cx, did, target)
            cx.execute("UPDATE datasets SET head=?,redo=? WHERE id=?", (target, dump(redo), did))
            cx.execute(
                "INSERT INTO events(dataset,action,base,result) VALUES(?,?,?,?)",
                (did, spec.op, ds["head"], target),
            )
            return describe(info(cx, did))

    def save(con, query):
        return snapshot(con, query, ds["root"])

    fields = ds["fields"].copy()
    n = ds["n"]
    rule = spec.model_dump(exclude_none=True)
    affected = 1
    snap = None
    with connection() as con:
        if spec.op in ("cell", "deleteRow"):
            if not spec.row:
                raise Problem("请先选择记录")
            current = records(con.execute(f"SELECT * FROM ({query}) WHERE {RID}={spec.row}"))
            if not current:
                raise Problem("未找到目标记录")
            if spec.op == "cell":
                c = require(fields, spec.field)
                expr = typed(con, fields[spec.field], spec.value)
                rule["old"] = current[0][spec.field]
                rule["value"] = None if expr == "NULL" else spec.value
                label = "修改 " + spec.field
                if depth >= 63:
                    snap = save(
                        con,
                        f"SELECT * REPLACE (IF({RID}={spec.row},{expr},{c}) AS {c}) FROM ({query})",
                    )
            else:
                label = "删除行"
                n -= 1
                snap = save(con, f"SELECT * FROM ({query}) WHERE {RID}<>{spec.row}")
        elif spec.op == "addRow":
            label = "新增行"
            if set(spec.values) - fields.keys():
                raise Problem("新增行包含未知字段")
            cells = [str(ds["next_id"])] + [
                typed(con, t, spec.values.get(k)) for k, t in fields.items()
            ]
            n += 1
            rule["row"] = ds["next_id"]
            snap = save(con, f"SELECT * FROM ({query}) UNION ALL SELECT {','.join(cells)}")
        else:
            affected = n
            if spec.op == "addColumn":
                name = check_name(spec.field)
                if name.lower() in (f.lower() for f in fields) or spec.dtype not in TYPES:
                    raise Problem("字段名称重复或类型不支持")
                label = "新增列 " + name
                fields[name] = TYPES[spec.dtype]
                snap = save(con, f"SELECT *, NULL::{fields[name]} AS {ident(name)} FROM ({query})")
            else:
                col = require(fields, spec.field)
                if len(fields) == 1:
                    raise Problem("至少需要保留一列")
                del fields[spec.field]
                label = "删除列 " + spec.field
                snap = save(con, f"SELECT * EXCLUDE({col}) FROM ({query})")
    try:
        with db(True) as cx:
            result = commit_version(cx, ds, label, rule, affected, fields, n, snap)
            if spec.op == "addRow":
                cx.execute("UPDATE datasets SET next_id=next_id+1 WHERE id=?", (did,))
            return result
    except BaseException:
        if snap:
            (ds["root"] / "snapshots" / snap).unlink(missing_ok=True)
        raise


def diff(did, left, right):
    with db() as cx, connection() as con:
        a, b = info(cx, did, left), info(cx, did, right)
        qa, qb = source(cx, a)[0], source(cx, b)[0]
        common = a["fields"].keys() & b["fields"].keys()
        conditions = " OR ".join(
            f"a.{ident(k)}::VARCHAR IS DISTINCT FROM b.{ident(k)}::VARCHAR" for k in common
        )
        q = f"""SELECT coalesce(a.{RID},b.{RID}) AS rid,
        CASE WHEN a.{RID} IS NULL THEN '新增' WHEN b.{RID} IS NULL THEN '删除' ELSE '修改' END AS action,
        to_json(a) AS before_value,to_json(b) AS after_value
        FROM ({qa}) a FULL JOIN ({qb}) b USING ({RID})
        WHERE a.{RID} IS NULL OR b.{RID} IS NULL OR {conditions or "FALSE"}"""
        counts = dict(con.execute(f"SELECT action,count(*) FROM ({q}) GROUP BY action").fetchall())
        sample = records(con.execute(f"SELECT * FROM ({q}) ORDER BY rid LIMIT 20"))
        return {
            "counts": counts,
            "sample": sample,
            "fields": {
                k: [a["fields"].get(k), b["fields"].get(k)]
                for k in set(a["fields"]) | set(b["fields"])
                if a["fields"].get(k) != b["fields"].get(k)
            },
        }


def export(did, fmt, version, ticket=None, scope=None):
    with db() as cx, connection() as con:
        ds = info(cx, did, version)
        q = f"SELECT {columns(ds['fields'])} FROM ({source(cx, ds)[0]})"
        if scope:
            q += where(ds["fields"], scope)
            if scope.ids:
                q += (
                    (" AND " if scope.search or scope.filters else " WHERE ")
                    + RID
                    + " IN ("
                    + ",".join(map(str, scope.ids))
                    + ")"
                )
        path = ticket.path if ticket else HOME / "tmp" / (uid() + "." + fmt)
        try:
            write_table(con, q, path, fmt, ticket)
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        return path, ds["name"] + "." + fmt


def write_table(con, q, path, fmt, ticket):
    if ticket:
        ticket.interrupt = con.interrupt
        ticket.check()
    try:
        if fmt == "csv" and ticket:
            import csv

            with path.open("w", encoding="utf-8-sig", newline="") as f:
                cur = con.execute(q)
                writer = csv.writer(f, quoting=csv.QUOTE_ALL)
                writer.writerow([c[0] for c in cur.description])
                while batch := cur.fetchmany(4096):
                    ticket.progress(len(batch))
                    writer.writerows(batch)
            return
        if fmt == "xlsx":
            import openpyxl
            from openpyxl.cell import WriteOnlyCell

            if con.execute(f"SELECT COUNT(*) FROM ({q})").fetchone()[0] >= 1048576:
                raise Problem("超过 Excel 单表行数上限，请导出 CSV 或 Parquet")
            wb = openpyxl.Workbook(write_only=True)
            ws = wb.create_sheet("数据")

            def excel_value(v):
                if isinstance(v, str) or (isinstance(v, int) and abs(v) >= 10**15):
                    cell = WriteOnlyCell(ws, value=str(v))
                    cell.data_type = "s"
                    return cell
                return v

            cur = con.execute(q)
            try:
                ws.append([excel_value(c[0]) for c in cur.description])
                while batch := cur.fetchmany(2000):
                    if ticket:
                        ticket.progress(len(batch))
                    for row in batch:
                        ws.append([excel_value(v) for v in row])
                wb.save(path)
            except BaseException:
                # Cancelled write-only sheets retain an uncompressed temp XML file.
                from contextlib import suppress

                with suppress(Exception):
                    ws.close()
                with suppress(Exception):
                    ws._writer.cleanup()
                raise
        else:
            opts = (
                "FORMAT PARQUET,COMPRESSION ZSTD"
                if fmt == "parquet"
                else "FORMAT JSON, ARRAY TRUE"
                if fmt == "json"
                else "FORMAT CSV, HEADER, FORCE_QUOTE *"
            )
            con.execute(f"COPY ({q}) TO {filename(path)} ({opts})")
    finally:
        if ticket:
            ticket.interrupt = None

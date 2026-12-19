import codecs
import csv
import itertools
import json
import re
import shutil
from pathlib import Path

import duckdb
import openpyxl

from .models import ImportSpec
from .storage import (
    HOME,
    RID,
    TYPES,
    Problem,
    check_name,
    connection,
    db,
    describe,
    dump,
    filename,
    ident,
    info,
    lit,
    one,
    project_root,
    snapshot,
    uid,
)


def infer(values, name):
    data = [str(v) for v in values if v is not None and str(v).strip()]
    if not data or re.search(r"编号|编码|电话|手机|邮编|学号|单号|(^id$)|_id$", name, re.I):
        return "文本"
    if any(re.fullmatch(r"0\d+", v) for v in data):
        return "文本"
    if all(re.fullmatch(r"\d{4}-\d\d?-\d\d?", v) for v in data):
        return "日期"
    if all(re.fullmatch(r"\d{4}-\d\d?-\d\d? \d\d:\d\d:\d\d(?:\.\d+)?", v) for v in data):
        return "时间"
    if all(re.fullmatch(r"[+-]?\d{1,18}", v) for v in data):
        return "整数"
    if all(re.fullmatch(r"[+-]?\d{1,28}(\.\d{1,2})?", v) for v in data):
        return "金额"
    if all(re.fullmatch(r"[+-]?\d{1,15}(\.\d+)?([eE][+-]?\d+)?", v) for v in data):
        return "小数"
    if all(v.lower() in ("true", "false") for v in data):
        return "布尔"
    return "文本"


def utf8(path, token):
    with path.open("rb") as f:
        block = f.read(262144)
    try:
        codecs.getincrementaldecoder("utf-8-sig")().decode(block)
        return path, "UTF-8"
    except UnicodeDecodeError:
        enc = (
            "utf-16" if block.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) else "gb18030"
        )
        converted = HOME / "staging" / (token + ".csv")
        with (
            path.open("r", encoding=enc, newline="") as src,
            converted.open("w", encoding="utf-8", newline="") as dest,
        ):
            shutil.copyfileobj(src, dest, 1024 * 1024)
        return converted, enc


def excel_rows(ws):
    for row in ws.iter_rows():
        values = []
        for cell in row:
            val = cell.value
            if isinstance(val, int) and re.fullmatch(r"0{2,}", cell.number_format or ""):
                val = str(val).zfill(len(cell.number_format))
            values.append(None if val is None else str(val))
        yield values


def inspect_file(token, sheet=None):
    with db() as cx:
        meta = one(cx, "SELECT * FROM uploads WHERE id=?", token)
    path = (
        Path(meta["external"]) if meta["external"] else HOME / "originals" / (token + meta["ext"])
    )
    sheets = []
    encoding = ""
    delim = ","
    if meta["ext"] == ".csv":
        target, encoding = utf8(path, token)
        with target.open(encoding="utf-8-sig", newline="") as src:
            sample = src.read(16384)
            try:
                delim = csv.Sniffer().sniff(sample, delimiters=",;\t|").delimiter
            except csv.Error:
                delim = ","
            src.seek(0)
            rows = list(itertools.islice(csv.reader(src, delimiter=delim, strict=True), 201))
    elif meta["ext"] == ".xlsx":
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        try:
            sheets = wb.sheetnames
            sheet = sheet or sheets[0]
            if sheet not in sheets:
                raise Problem("未找到工作表")
            rows = list(itertools.islice(excel_rows(wb[sheet]), 201))
        finally:
            wb.close()
    else:
        with connection() as con:
            cur = con.execute(f"SELECT * FROM read_parquet({filename(path)}) LIMIT 200")
            rows = [[d[0] for d in cur.description], *cur.fetchall()]
    if not rows or not rows[0]:
        raise Problem("文件或工作表为空，请检查第 1 行表头")
    names = [check_name(str(v or "")) for v in rows[0]]
    if len(set(x.lower() for x in names)) != len(names):
        raise Problem("第 1 行存在重复字段名，请修正后重试")
    for i, row in enumerate(rows[1:], 2):
        if row and len(row) != len(names):
            raise Problem(f"第 {i} 行有 {len(row)} 列，表头为 {len(names)} 列，请检查分隔符或引号")
    types = {col: infer([r[i] for r in rows[1:] if r], col) for i, col in enumerate(names)}
    if meta["ext"] == ".parquet":
        types = {k: "原类型" for k in names}
    out = dict(
        upload=token,
        name=Path(meta["name"]).stem,
        sheets=sheets,
        sheet=sheet,
        encoding=encoding,
        delimiter=delim,
        types=types,
        preview=[[None if v is None else str(v)[:250] for v in r] for r in rows[1:6]],
    )
    with db(True) as cx:
        cx.execute("UPDATE uploads SET info=? WHERE id=?", (dump(out), token))
    return out


def read_source(upload, spec, meta):
    orig = (
        Path(upload["external"])
        if upload["external"]
        else HOME / "originals" / (spec.upload + upload["ext"])
    )
    if upload["ext"] == ".parquet":
        return f"read_parquet({filename(orig)})", None
    path = orig
    tmp = None
    if upload["ext"] == ".xlsx":
        tmp = path = HOME / "staging" / (uid() + ".csv")
        wb = openpyxl.load_workbook(orig, read_only=True, data_only=True)
        try:
            with path.open("w", encoding="utf-8", newline="") as out:
                csv.writer(out).writerows(excel_rows(wb[spec.sheet]))
        finally:
            wb.close()
    elif meta["encoding"] != "UTF-8":
        path = HOME / "staging" / (spec.upload + ".csv")
    cols = "{" + ",".join(f"{lit(n)}:'VARCHAR'" for n in meta["types"]) + "}"
    return (
        f"""read_csv({filename(path)},auto_detect=false,columns={cols},header=true,
    delim={lit(meta["delimiter"])},quote='"',escape='"',strict_mode=true,parallel=true,
    allow_quoted_nulls=false)""",
        tmp,
    )


def create_dataset(spec: ImportSpec):
    with db() as cx:
        upload = one(cx, "SELECT * FROM uploads WHERE id=?", spec.upload)
        root = project_root(cx, spec.project)
    meta = json.loads(upload["info"])
    if spec.sheet != meta["sheet"] or set(spec.types) != set(meta["types"]):
        raise Problem("文件或工作表已变化，请重新读取", 409)
    src, tmp = read_source(upload, spec, meta)
    did = uid()
    snap = None
    copied = None
    try:
        with connection() as con:
            if upload["ext"] == ".parquet":
                orig_fields = [
                    d[0] for d in con.execute(f"SELECT * FROM {src} LIMIT 0").description
                ]
            else:
                orig_fields = list(meta["types"])
            expressions = []
            validations = []
            for name, raw in zip(meta["types"], orig_fields):
                kind = spec.types[name]
                col = ident(raw)
                if kind == "原类型" and upload["ext"] == ".parquet":
                    expr = col
                elif kind in TYPES:
                    sql_type = TYPES[kind]
                    expr = f"CAST({col} AS {sql_type})"
                    if kind != "文本":
                        invalid = f"TRY_CAST({col} AS {sql_type}) IS NULL"
                        if kind in ("整数", "金额"):
                            pattern = r"[+-]?[0-9]+" + (
                                r"(\.[0-9]{1,2})?" if kind == "金额" else ""
                            )
                            invalid += (
                                f" OR NOT regexp_full_match(trim({col}::VARCHAR),{lit(pattern)})"
                            )
                            expr = f"CASE WHEN ({invalid}) AND {col} IS NOT NULL THEN error('精度损失') ELSE {expr} END"
                        validations.append((name, col, invalid))
                else:
                    raise Problem(f"不支持字段类型 {kind}")
                expressions.append(f"{expr} AS {ident(name)}")
            query = (
                f"SELECT row_number() OVER ()::BIGINT AS {RID}, {','.join(expressions)} FROM {src}"
            )
            try:
                snap = snapshot(con, query, root)
            except duckdb.Error as exc:
                for name, col, invalid in validations:
                    bad = con.execute(
                        f"SELECT rn,{col} FROM (SELECT row_number() OVER ()+1 rn,* FROM {src}) WHERE {col} IS NOT NULL AND ({invalid}) LIMIT 1"
                    ).fetchone()
                    if bad:
                        raise Problem(
                            f"第 {bad[0]} 行「{name}」的值 {str(bad[1])[:70]} 无法无损转换为{spec.types[name]}，可选文本重新导入"
                        ) from exc
                raise
            stored = f"read_parquet({filename(root / 'snapshots' / snap)})"
            n = con.execute(f"SELECT count(*) FROM {stored}").fetchone()[0]
            fields = {
                r[0]: r[1]
                for r in con.execute(f"DESCRIBE SELECT * EXCLUDE({RID}) FROM {stored}").fetchall()
            }
        original = upload["external"] or orig_name(upload)
        if not upload["external"] and root != HOME:
            original = uid() + upload["ext"]
            copied = root / "originals" / original
            shutil.copyfile(HOME / "originals" / orig_name(upload), copied)
        with db(True) as cx:
            if project_root(cx, spec.project) != root:
                raise Problem("项目已迁移，请重新导入", 409)
            cx.execute(
                "INSERT INTO datasets(id,project,name,original,next_id) VALUES(?,?,?,?,?)",
                (did, spec.project, check_name(spec.name), original, n + 1),
            )
            cx.execute(
                "INSERT INTO versions(dataset,version,snapshot,fields,n,source,label,rule,affected) VALUES(?,1,?,?,?,'导入','导入文件',?,?)",
                (
                    did,
                    snap,
                    dump(fields),
                    n,
                    dump({"file": upload["name"], "sheet": spec.sheet, "types": spec.types}),
                    n,
                ),
            )
            return describe(info(cx, did))
    except BaseException:
        if snap:
            (root / "snapshots" / snap).unlink(missing_ok=True)
        if copied:
            copied.unlink(missing_ok=True)
        raise
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)


def orig_name(upload):
    return upload["id"] + upload["ext"]

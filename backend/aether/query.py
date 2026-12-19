import json
import threading
from pathlib import Path

import sqlglot
from sqlglot import exp

from .data import where
from .models import Scope
from .storage import (
    RID,
    Problem,
    check_name,
    check_version,
    columns,
    commit_version,
    connection,
    db,
    dump,
    filename,
    ident,
    info,
    one,
    project_root,
    records,
    source,
    uid,
)

ALLOWED_FUNCS = set(
    """
COUNT SUM AVG MEAN MIN MAX MEDIAN MODE QUANTILE_CONT QUANTILE_DISC APPROX_COUNT_DISTINCT
STDDEV STDDEV_POP STDDEV_SAMP VARIANCE VAR_POP VAR_SAMP CORR COVAR_POP COVAR_SAMP
ROUND ABS FLOOR CEIL CEILING POWER SQRT LN LOG LOG10 EXP SIGN GREATEST LEAST
COALESCE IF NULLIF CASE TRY_CAST CAST UPPER LOWER TRIM LTRIM RTRIM LENGTH SUBSTRING
LEFT RIGHT CONCAT CONCAT_WS REPLACE STRFTIME TIME_TO_STR TS_OR_DS_TO_DATE
MONTH YEAR DAY WEEK QUARTER DATE_TRUNC TIMESTAMP_TRUNC DATE_DIFF EXTRACT
ROW_NUMBER RANK DENSE_RANK LAG LEAD FIRST_VALUE LAST_VALUE PERCENT_RANK NTILE
""".split()
)
ALLOWED_TYPES = set(
    "INT BIGINT SMALLINT TINYINT DECIMAL DOUBLE FLOAT VARCHAR TEXT DATE TIMESTAMP BOOLEAN".split()
)


class Query(Scope):
    version: int
    sql: str


READ = (exp.Select, exp.Union, exp.Intersect, exp.Except)
WRITES = (exp.Insert, exp.Update, exp.Delete, exp.Create, exp.Alter, exp.Drop)
ALLOWED_FUNCS.update(
    "AND OR DATE_PART IFNULL REGEXP_REPLACE REGEXP_MATCHES STRPTIME TIME_STR_TO_TIME NULLIF ROUND_EVEN COUNT_IF CUME_DIST BOOL_OR BOOL_AND STRING_AGG GROUP_CONCAT FIRST LAST STRPOS CONTAINS STARTS_WITH ENDS_WITH YEAR MONTH DAY WEEK ARG_MAX ARG_MIN MAX_BY MIN_BY DATE_ADD DATE_SUB".split()
)
ALLOWED_TYPES.update("INT128 HUGEINT UINT UBIGINT TIMESTAMPTZ CHAR".split())


def parse(sql):
    if not sql.strip() or len(sql) > 20000:
        raise Problem("请输入 1 到 20000 个字符的 SQL")
    try:
        trees = [
            t
            for t in sqlglot.parse(sql, read="duckdb")
            if t is not None and not isinstance(t, exp.Semicolon)
        ]
    except Exception as e:
        raise Problem("SQL 解析失败，" + str(e)[:350]) from None
    if not trees or len(trees) > 32:
        raise Problem("每批可执行 1 至 32 条语句")
    return trees


def target(tree):
    t = tree.this
    if isinstance(tree, exp.Drop) and len(tree.args.get("tables") or []) == 1:
        t = tree.args["tables"][0]
    if isinstance(t, exp.Schema):
        t = t.this
    if not isinstance(t, exp.Table) or not isinstance(t.this, exp.Identifier):
        raise Problem("请指定项目内表名")
    return t


def validate(tree, names):
    if not isinstance(tree, READ + WRITES):
        raise Problem("未授权的 SQL 类型")
    allowed = set(names)
    for cte in tree.find_all(exp.CTE):
        if not isinstance(cte.this, READ):
            raise Problem("CTE 仅支持查询")
        allowed.add(cte.alias.lower())
    if isinstance(tree, WRITES):
        t = target(tree)
        if isinstance(tree, exp.Create):
            if (
                tree.kind != "TABLE"
                or tree.args.get("replace")
                or tree.args.get("properties")
                or tree.args.get("exists")
            ):
                raise Problem("仅支持 CREATE TABLE 和 CREATE TABLE AS")
            if t.name.lower() in names:
                raise Problem("项目中已存在该表")
            check_name(t.name)
            allowed.add(t.name.lower())
        elif t.name.lower() not in names:
            raise Problem("写入目标必须为项目表")
        if isinstance(tree, exp.Drop) and tree.kind != "TABLE":
            raise Problem("仅支持 DROP TABLE")
        if isinstance(tree, exp.Alter) and any(
            not isinstance(a, (exp.ColumnDef, exp.Drop, exp.RenameColumn, exp.AlterColumn))
            for a in tree.args["actions"]
        ):
            raise Problem("ALTER 仅支持增删列、列重命名与类型转换")
        if any(
            tree.args.get(k)
            for k in (
                "returning",
                "conflict",
                "overwrite",
                "cascade",
                "partition",
                "by_name",
                "source",
            )
        ):
            raise Problem("不支持该写入选项")
    for node in tree.walk():
        if isinstance(node, exp.Table):
            if (
                not isinstance(node.this, exp.Identifier)
                or node.name.lower() not in allowed
                or node.db
                or node.catalog
            ):
                raise Problem("仅允许访问当前项目表，使用 data 或结构栏中的表名")
        if isinstance(node, exp.Identifier) and node.name.lower().startswith("__aether"):
            raise Problem("不能修改或读取内部标识")
        if (
            isinstance(
                node,
                (
                    exp.Into,
                    exp.Command,
                    exp.Pragma,
                    exp.Parameter,
                    exp.Placeholder,
                    exp.Copy,
                    exp.Attach,
                    exp.Returning,
                    exp.Constraint,
                    exp.ColumnConstraint,
                    exp.Properties,
                    exp.Dot,
                ),
            )
            or isinstance(node, exp.With)
            and node.args.get("recursive")
            or isinstance(node, (exp.DDL, exp.DML))
            and node is not tree
            and not isinstance(node, exp.Drop)
        ):
            raise Problem("语句包含未授权操作或无法持久化的约束")
        if isinstance(node, exp.Func):
            name = node.name.upper() if isinstance(node, exp.Anonymous) else node.sql_name().upper()
            if name not in ALLOWED_FUNCS:
                raise Problem(f"项目环境未开放函数 {name}")
        if isinstance(node, exp.DataType) and node.this.name not in ALLOWED_TYPES:
            raise Problem("不支持该字段类型")
    if isinstance(tree, READ) and not any(
        t.name.lower() in names for t in tree.find_all(exp.Table)
    ):
        raise Problem("请使用 FROM data 或项目表名")


def catalog(cx, ds):
    entries = {}
    for r in cx.execute(
        "SELECT id,name FROM datasets WHERE project=? AND state='active' AND temporary=0 ORDER BY rowid",
        (ds["project"],),
    ):
        name = r["name"]
        if name.lower() == "data" or name.lower() in entries:
            name += "_" + r["id"][:8]
        entries[name.lower()] = dict(id=r["id"], name=name)
    return entries


def sqltext(tree):
    return tree.sql(dialect="duckdb", comments=False)


def answer(con, sql, spec):
    cur = con.execute(f"SELECT * FROM ({sql}) AS answer LIMIT 501")
    rows = records(cur)
    return dict(
        rows=rows[:500],
        columns=[c[0] for c in cur.description],
        types=[str(c[1]) for c in cur.description],
        limited=len(rows) > 500,
        sql=sql,
        version=spec.version,
        scope=spec.model_dump(include={"search", "filters"}),
    )


def execute(did, spec: Query, writable=False, export=None, capture=False):
    trees = parse(spec.sql)
    if not writable and (len(trees) != 1 or not isinstance(trees[0], READ)):
        raise Problem("只读工具仅接受单条查询，写入请使用预览")
    explicit = isinstance(trees[0], exp.Transaction)
    rollback = isinstance(trees[-1], exp.Rollback)
    if explicit:
        if not isinstance(trees[-1], (exp.Commit, exp.Rollback)) or len(trees) < 3:
            raise Problem("请在同一脚本中提交或回滚事务")
        trees = trees[1:-1]
    writes = any(isinstance(t, WRITES) for t in trees)
    if writes and (spec.search or spec.filters):
        raise Problem("写入请切换至全表并在 SQL 中指定 WHERE")
    created = []
    try:
        with db() as cx, connection() as con:
            ds = info(cx, did, spec.version)
            if writes:
                check_version(ds, spec.version)
            tables = catalog(cx, ds)
            tables["data"] = dict(id=did, name="data")
            if len(trees) == 1 and not writes and ds["temporary"]:
                # A quoted object ID is an alias solely for the explicitly bound current result.
                tables.setdefault(did, dict(id=did, name=did))
            names = set(tables)
            # Validate all statements before binding a single file.
            for tree in trees:
                validate(tree, names)
                if isinstance(tree, exp.Create):
                    names.add(target(tree).name.lower())
                if isinstance(tree, exp.Drop):
                    names.remove(target(tree).name.lower())
            used = {t.name.lower() for tree in trees for t in tree.find_all(exp.Table)}
            bases = {did: ds}
            paths = set()
            for key, item in tables.items():
                if key not in used:
                    continue
                ident_ = item["id"]
                d = ds if ident_ == did else info(cx, ident_)
                bases[ident_] = d
                q, path, _ = source(cx, d)
                paths.add(path)
                view = f"SELECT {columns(d['fields'])} FROM ({q})"
                if ident_ == did:
                    view += where(d["fields"], spec)
                con.execute(f"CREATE VIEW {ident(key)} AS {view}")
            outputs = [
                ds["root"] / "snapshots" / (uid() + ".parquet")
                for _ in range(sum(isinstance(t, WRITES) for t in trees))
            ]
            if writes and ds["temporary"]:
                raise Problem("临时结果只读，请先保存为数据集")
            materialize = capture and not writes and len(trees) == 1 and not rollback and not export
            if materialize:
                outputs.append(ds["root"] / "snapshots" / (uid() + ".parquet"))
            if export:
                outputs.append(export.path)
            con.execute(
                "SET allowed_paths=[" + ",".join(filename(p) for p in [*paths, *outputs]) + "]"
            )
            con.execute("SET enable_external_access=false")
            con.execute("SET lock_configuration=true")
            if export:
                from .data import write_table

                return write_table(con, sqltext(trees[0]), export.path, export.ext, export)
            timer = threading.Timer(45 if writes else 12, con.interrupt)
            timer.start()
            try:
                if materialize:
                    from .objects import publish

                    sql = sqltext(trees[0])
                    scope = spec.model_dump(include={"search", "filters"})
                    rule = dict(
                        object="sql",
                        dependencies={k: v["version"] for k, v in bases.items()},
                        input=did,
                        sql=sql,
                        scope=scope,
                        aggregated=bool(trees[0].find(exp.Group, exp.AggFunc)),
                    )
                    return dict(
                        **publish(con, outputs[-1], sql, ds["project"], rule, "SQL"),
                        sql=sql,
                        version=spec.version,
                        scope=scope,
                        rollback=False,
                    )
                result, changes = apply_batch(
                    con, cx, spec, trees, tables, bases, outputs, created, rollback
                )
            finally:
                timer.cancel()
        if changes:
            token = uid()
            payload = dict(
                did=did,
                root=str(ds["root"]),
                bases={k: v["version"] for k, v in bases.items()},
                changes=changes,
                sql=spec.sql,
            )
            with db(True) as cx:
                cx.execute(
                    "INSERT INTO sql_pending(id,project,body) VALUES(?,?,?)",
                    (token, ds["project"], dump(payload)),
                )
            result.update(token=token, changes=changes)
        result.update(rollback=rollback)
        return result
    except BaseException:
        for path in created:
            path.unlink(missing_ok=True)
        raise


def apply_batch(con, cx, spec, trees, tables, bases, outputs, created, rollback):
    changed = {}
    result = dict(rows=[], columns=[], version=spec.version, sql=spec.sql, limited=False)
    # This disposable in-memory database is the private transaction workspace.
    # Only confirm() publishes snapshots in a single SQLite transaction.
    for tree in trees:
        if isinstance(tree, READ):
            result = answer(con, sqltext(tree), spec)
            continue
        t = target(tree)
        key = t.name.lower()
        if isinstance(tree, exp.Create):
            if key in tables:
                raise Problem("同批次不可重复创建同名表")
            tables[key] = dict(id=uid(), name=t.name)
        item = tables[key]
        did = item["id"]
        ds = bases.get(did)
        private = ident("__aether_" + did)
        seq = ident("seq_" + did)
        if did not in changed:
            if ds:
                con.execute(f"CREATE TABLE {private} AS {source(cx, ds)[0]}")
                con.execute(f"CREATE SEQUENCE {seq} START {ds['next_id']}")
                con.execute(f"ALTER TABLE {private} ALTER {RID} SET DEFAULT nextval('seq_{did}')")
            else:
                name = t.name
                t.set("this", exp.to_identifier("__aether_" + did, quoted=True))
                con.execute(sqltext(tree))
                con.execute(f"CREATE SEQUENCE {seq}")
                con.execute(
                    f"ALTER TABLE {private} ADD COLUMN {RID} BIGINT DEFAULT nextval('seq_{did}')"
                )
            changed[did] = dict(
                id=did,
                name=ds["name"] if ds else name,
                action="update" if ds else "create",
                before=ds["n"] if ds else 0,
                affected=0 if ds else con.execute(f"SELECT COUNT(*) FROM {private}").fetchone()[0],
                statements=[],
            )
        entry = changed[did]
        if entry["action"] == "drop":
            raise Problem("该表已在本事务中移除")
        entry["statements"].append(tree.key.upper())
        aliases = [k for k, v in tables.items() if v["id"] == did]
        if isinstance(tree, exp.Drop):
            if not ds:
                raise Problem("不可在同一事务中创建后删除")
            entry.update(action="drop", affected=ds["n"], after=0)
            for alias in aliases:
                con.execute(f"DROP VIEW IF EXISTS {ident(alias)}")
            continue
        if not isinstance(tree, exp.Create):
            if isinstance(tree, exp.Insert) and not isinstance(tree.this, exp.Schema):
                cols = [
                    exp.to_identifier(r[0], quoted=True)
                    for r in con.execute(f"DESCRIBE {private}").fetchall()
                    if r[0] != RID
                ]
                tree.set("this", exp.Schema(this=t, expressions=cols))
            if isinstance(tree, (exp.Update, exp.Delete)) and not t.alias:
                t.set("alias", exp.TableAlias(this=t.this.copy()))
            t.set("this", exp.to_identifier("__aether_" + did, quoted=True))
            if isinstance(tree, exp.Alter):
                for alias in aliases:
                    con.execute(f"DROP VIEW IF EXISTS {ident(alias)}")
            cursor = con.execute(sqltext(tree))
            if isinstance(tree, exp.Alter):
                entry["affected"] += con.execute(f"SELECT COUNT(*) FROM {private}").fetchone()[0]
            else:
                entry["affected"] += cursor.fetchone()[0]
        for alias in aliases:
            con.execute(
                f"CREATE OR REPLACE VIEW {ident(alias)} AS SELECT * EXCLUDE ({RID}) FROM {private}"
            )
    if rollback:
        return result, []

    for entry, path in zip(changed.values(), outputs):
        if entry["action"] == "drop":
            continue
        private = ident("__aether_" + entry["id"])
        fields = {
            check_name(r[0]): r[1]
            for r in con.execute(f"DESCRIBE {private}").fetchall()
            if r[0] != RID
        }
        if not fields:
            raise Problem("必须保留至少一列")
        n, newid = con.execute(
            f"SELECT COUNT(*),coalesce(max({RID}),0)+1 FROM {private}"
        ).fetchone()
        entry.update(
            after=n,
            fields=fields,
            snapshot=path.name,
            next_id=max(newid, bases.get(entry["id"], {}).get("next_id", 1)),
        )
        entry["sample"] = records(con.execute(f"SELECT {columns(fields)} FROM {private} LIMIT 5"))
        if entry["action"] == "update":
            before = source(cx, bases[entry["id"]])[0]
            entry["diff"] = records(
                con.execute(f"""
                SELECT coalesce(a.{RID},b.{RID}) AS 行号,
                left(to_json(a)::VARCHAR,450) AS 之前,left(to_json(b)::VARCHAR,450) AS 之后
                FROM ({before}) a FULL JOIN {private} b USING({RID})
                WHERE to_json(a) IS DISTINCT FROM to_json(b) LIMIT 5""")
            )
        created.append(path)
        con.execute(
            f"COPY (SELECT {RID},{columns(fields)} FROM {private} ORDER BY {RID}) TO {filename(path)} (FORMAT PARQUET,COMPRESSION ZSTD)"
        )
    return result, list(changed.values())


def confirm(did, token, accept, origin="SQL", finalize=None):
    with db(True) as cx:
        row = one(cx, "SELECT * FROM sql_pending WHERE id=?", token)
        obj = json.loads(row["body"])
        if obj["did"] != did:
            raise Problem("预览与数据集不匹配")
        root = Path(obj["root"])
        if accept:
            if project_root(cx, row["project"]) != root:
                raise Problem("项目已迁移，请重新预览", 409)
            for key, version in obj["bases"].items():
                check_version(info(cx, key), version)
            for ch in obj["changes"]:
                key = ch["id"]
                if ch["action"] == "drop":
                    cx.execute("UPDATE datasets SET state='trash' WHERE id=?", (key,))
                    continue
                if not (root / "snapshots" / ch["snapshot"]).is_file():
                    raise Problem("预览文件已过期")
                rule = dict(sql=obj["sql"], transaction=token)
                if ch["action"] == "create":
                    if cx.execute(
                        "SELECT 1 FROM datasets WHERE project=? AND state='active' AND lower(name)=lower(?)",
                        (row["project"], ch["name"]),
                    ).fetchone():
                        raise Problem("已存在同名数据集", 409)
                    cx.execute(
                        "INSERT INTO datasets(id,project,name,next_id) VALUES(?,?,?,?)",
                        (key, row["project"], ch["name"], ch["next_id"]),
                    )
                    cx.execute(
                        "INSERT INTO versions(dataset,version,snapshot,fields,n,source,label,rule,affected) VALUES(?,1,?,?,?,?,?,?,?)",
                        (
                            key,
                            ch["snapshot"],
                            dump(ch["fields"]),
                            ch["after"],
                            origin,
                            "SQL 建表",
                            dump(rule),
                            ch["affected"],
                        ),
                    )
                else:
                    commit_version(
                        cx,
                        info(cx, key),
                        "SQL · " + ", ".join(ch["statements"]),
                        rule,
                        ch["affected"],
                        ch["fields"],
                        ch["after"],
                        ch["snapshot"],
                        origin,
                    )
                    cx.execute("UPDATE datasets SET next_id=? WHERE id=?", (ch["next_id"], key))
        cx.execute("DELETE FROM sql_pending WHERE id=?", (token,))
        cx.execute(
            "INSERT INTO sql_log(dataset,sql,status) VALUES(?,?,?)",
            (did, obj["sql"], "提交" if accept else "回滚"),
        )
        if finalize:
            finalize(cx, obj["changes"])
    if not accept:
        for ch in obj["changes"]:
            if ch.get("snapshot"):
                (root / "snapshots" / ch["snapshot"]).unlink(missing_ok=True)
    return {"accepted": accept, "changes": obj["changes"]}


def logged(did, spec):
    status = "错误"
    try:
        result = execute(did, spec, True, capture=True)
        status = "预览" if result.get("token") else "回滚" if result["rollback"] else "查询"
        return result
    finally:
        with db(True) as cx:
            cx.execute(
                "INSERT INTO sql_log(dataset,sql,status) VALUES(?,?,?)", (did, spec.sql, status)
            )

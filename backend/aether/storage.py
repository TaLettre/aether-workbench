import json
import os
import sqlite3
import sys
import uuid
from contextlib import contextmanager
from pathlib import Path

import duckdb

ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[2]))
HOME = Path(os.getenv("AETHER_HOME", ROOT / ".aether")).resolve()
RID = "__aether_row_id"
TYPES = {
    "文本": "VARCHAR",
    "整数": "BIGINT",
    "金额": "DECIMAL(30,2)",
    "小数": "DOUBLE",
    "日期": "DATE",
    "时间": "TIMESTAMP",
    "布尔": "BOOLEAN",
}


class Problem(Exception):
    def __init__(self, message: str, status=400):
        self.status = status
        self.message = message
        super().__init__(message, status)


def uid():
    return uuid.uuid4().hex


def dump(obj):
    return json.dumps(obj, ensure_ascii=False, default=str, allow_nan=False)


def ident(value):
    return '"' + value.replace('"', '""') + '"'


def lit(value):
    return "'" + str(value).replace("'", "''") + "'"


def filename(path):
    return lit(Path(path).as_posix())


def check_name(name):
    if not name.strip() or len(name) > 150 or name.lower() == RID or any(ord(c) < 32 for c in name):
        raise Problem("名称为空、过长或包含保留字符")
    return name.strip()


class Catalog(sqlite3.Connection):
    """Roll back published resource mirrors if the catalog commit fails."""

    def publish(self, path, content):
        before = path.read_bytes() if path.exists() else None
        temp = path.with_name(uid() + ".tmp")
        try:
            temp.write_bytes(content)
            temp.replace(path)
        except OSError as exc:
            raise Problem("无法保存文件，请检查目标目录权限或磁盘空间") from exc
        finally:
            temp.unlink(missing_ok=True)
        self.undo_files.append((path, before))


@contextmanager
def db(write=False):
    cx = sqlite3.connect(HOME / "projects.sqlite", timeout=15, factory=Catalog)
    cx.undo_files = []
    cx.created_dirs = []
    cx.owned = set()
    cx.renamed_dirs = []
    cx.row_factory = sqlite3.Row
    cx.execute("PRAGMA foreign_keys=ON")
    try:
        with cx:
            if write:
                cx.execute("BEGIN IMMEDIATE")
            yield cx
    except BaseException:
        for path, previous in reversed(cx.undo_files):
            if previous is None:
                path.unlink(missing_ok=True)
            else:
                path.write_bytes(previous)
        for old, new in reversed(cx.renamed_dirs):
            if not old.exists():
                new.rename(old)
        for folder in reversed(cx.created_dirs):
            # Only remove files created by this transaction in an exclusively created directory.
            for path in folder.rglob("*"):
                if (
                    path.is_file()
                    and path.resolve() == path
                    and (
                        path.name in ("project.aether", "backup.json", "catalog.aether")
                        or path in cx.owned
                    )
                ):
                    path.unlink()
            for sub in [*folder.iterdir(), folder]:
                if sub.is_dir():
                    try:
                        sub.rmdir()
                    except OSError:
                        pass
        raise
    finally:
        cx.close()


def init():
    for name in ["originals", "staging", "snapshots", "exports", "tmp"]:
        (HOME / name).mkdir(exist_ok=True, parents=True)
    catalog = HOME / "projects.sqlite"
    backup = HOME / "projects.before-v2.sqlite"
    if catalog.exists() and not backup.exists():
        with db() as cx:
            if cx.execute("PRAGMA user_version").fetchone()[0] == 0:
                temp = HOME / (uid() + ".sqlite")
                target = sqlite3.connect(temp)
                try:
                    cx.backup(target)
                finally:
                    target.close()
                temp.replace(backup)
    migration = HOME / "projects.before-v2.1.sqlite"
    if catalog.exists() and not migration.exists():
        with db() as cx:
            if cx.execute("PRAGMA user_version").fetchone()[0] < 3:
                temp = HOME / (uid() + ".sqlite")
                target = sqlite3.connect(temp)
                try:
                    cx.backup(target)
                finally:
                    target.close()
                temp.replace(migration)
    migration = HOME / "projects.before-v2.2.sqlite"
    if catalog.exists() and not migration.exists():
        with db() as cx:
            if cx.execute("PRAGMA user_version").fetchone()[0] < 4:
                temp = HOME / (uid() + ".sqlite")
                target = sqlite3.connect(temp)
                try:
                    cx.backup(target)
                finally:
                    target.close()
                temp.replace(migration)
    with db() as cx:
        cx.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS projects(
            id TEXT PRIMARY KEY, name TEXT NOT NULL, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS uploads(
            id TEXT PRIMARY KEY, name TEXT, ext TEXT, info TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS datasets(
            id TEXT PRIMARY KEY, project TEXT REFERENCES projects, name TEXT,
            original TEXT, head INTEGER DEFAULT 1, redo TEXT DEFAULT '[]', next_id INTEGER,
            created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS versions(
            dataset TEXT REFERENCES datasets, version INTEGER, parent INTEGER,
            snapshot TEXT, fields TEXT, n INTEGER, source TEXT, label TEXT,
            rule TEXT, affected INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY(dataset,version));
        CREATE TABLE IF NOT EXISTS events(
            dataset TEXT, action TEXT, base INTEGER, result INTEGER, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS resources(
            id TEXT PRIMARY KEY, project TEXT REFERENCES projects, kind TEXT, name TEXT,
            dataset TEXT REFERENCES datasets, version INTEGER, body TEXT, updated TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, body TEXT);
        CREATE TABLE IF NOT EXISTS previews(
            id TEXT PRIMARY KEY,dataset TEXT,version INTEGER,body TEXT,state TEXT);
        CREATE TABLE IF NOT EXISTS tasks(
            id TEXT PRIMARY KEY, project TEXT, dataset TEXT, version INTEGER,
            state TEXT, body TEXT, updated TEXT DEFAULT CURRENT_TIMESTAMP);
        """)
        for table, additions in {
            "projects": {
                "path": "TEXT",
                "memory": "TEXT DEFAULT ''",
                "opened": "TEXT",
                "hidden": "INTEGER DEFAULT 0",
                "state": "TEXT DEFAULT 'active'",
            },
            "tasks": {"thread": "TEXT", "title": "TEXT"},
            "datasets": {"temporary": "INTEGER DEFAULT 0", "state": "TEXT DEFAULT 'active'"},
            "uploads": {"external": "TEXT"},
            "resources": {
                "state": "TEXT DEFAULT 'active'",
                "revision": "INTEGER DEFAULT 1",
                "file": "TEXT",
                "digest": "TEXT",
            },
        }.items():
            existing = {r[1] for r in cx.execute(f"PRAGMA table_info({table})")}
            for key, dtype in additions.items():
                if key not in existing:
                    cx.execute(f"ALTER TABLE {table} ADD COLUMN {key} {dtype}")
        cx.executescript("""
        CREATE TABLE IF NOT EXISTS revisions(resource TEXT, revision INTEGER, name TEXT, version INTEGER, body TEXT, updated TEXT, PRIMARY KEY(resource,revision));
        CREATE TABLE IF NOT EXISTS sql_pending(id TEXT PRIMARY KEY, project TEXT, body TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS sql_log(dataset TEXT, sql TEXT, status TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE IF NOT EXISTS drafts(project TEXT, tab TEXT, body TEXT, PRIMARY KEY(project,tab));
        UPDATE tasks SET state='paused' WHERE state='running';
        UPDATE tasks SET thread=id WHERE thread IS NULL;
        CREATE INDEX IF NOT EXISTS threads ON tasks(project,thread,updated);
        CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,project TEXT,body TEXT);
        CREATE TABLE IF NOT EXISTS syncs(dataset TEXT PRIMARY KEY,source TEXT,sql TEXT,updated TEXT DEFAULT CURRENT_TIMESTAMP);
        PRAGMA user_version=4;
        """)
        if not cx.execute("SELECT 1 FROM projects WHERE state='active'").fetchone():
            cx.execute("INSERT INTO projects(id,name) VALUES (?,?)", (uid(), "我的项目"))


def one(cx, query, *args):
    row = cx.execute(query, args).fetchone()
    if not row:
        raise Problem("未找到指定的项目、数据或版本", 404)
    return dict(row)


def project_root(cx, pid):
    path = one(cx, "SELECT path FROM projects WHERE id=? AND state='active'", pid)["path"]
    return Path(path) if path else HOME


def info(cx, did, version=None):
    ds = one(cx, "SELECT * FROM datasets WHERE id=? AND state='active'", did)
    ds["root"] = project_root(cx, ds["project"])
    v = one(cx, "SELECT * FROM versions WHERE dataset=? AND version=?", did, version or ds["head"])
    return {**ds, **v, "fields": json.loads(v["fields"]), "redo": json.loads(ds["redo"])}


def describe(ds):
    return {
        k: ds[k]
        for k in (
            "id",
            "project",
            "name",
            "version",
            "n",
            "fields",
            "parent",
            "redo",
            "created",
            "temporary",
        )
    }


def check_version(ds, base):
    if ds["head"] != base:
        raise Problem("数据版本已变化，请刷新后重新预览", 409)


def connection():
    return duckdb.connect(
        config={
            "threads": 4,
            "memory_limit": "1200MB",
            "temp_directory": str(HOME / "tmp" / uid()),
            "autoload_known_extensions": False,
            "autoinstall_known_extensions": False,
        }
    )


def source(cx, ds):
    changes = []
    while not ds["snapshot"]:
        changes.append(json.loads(ds["rule"]))
        ds = info(cx, ds["id"], ds["parent"])
    path = ds["root"] / "snapshots" / ds["snapshot"]
    query = f"SELECT * FROM read_parquet({filename(path)})"
    # Combine consecutive cell patches into one projection, keeping the newest
    # value for each immutable row ID.
    if changes:
        edits = {}
        for edit in changes:
            edits.setdefault(edit["field"], {}).setdefault(edit["row"], edit["value"])
        expressions = []
        for field, patch in edits.items():
            col = ident(field)
            cases = " ".join(
                f"WHEN {key} THEN "
                + ("NULL" if val is None else f"CAST({lit(val)} AS {ds['fields'][field]})")
                for key, val in patch.items()
            )
            expressions.append(f"CASE {RID} {cases} ELSE {col} END AS {col}")
        query = f"SELECT * REPLACE ({','.join(expressions)}) FROM ({query})"
    return query, path, len(changes)


def columns(fields):
    return ",".join(map(ident, fields))


def records(cursor):
    names = [d[0] for d in cursor.description]
    return [
        dict(zip(names, (None if v is None else str(v) for v in row))) for row in cursor.fetchall()
    ]


def snapshot(con, query, root=HOME):
    name = uid() + ".parquet"
    path = root / "snapshots" / name
    try:
        con.execute(f"COPY ({query}) TO {filename(path)} (FORMAT PARQUET, COMPRESSION ZSTD)")
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return name


def commit_version(cx, ds, label, rule, affected, fields, n, snap=None, source="手动"):
    did = ds["id"]
    fresh = info(cx, did)
    check_version(fresh, ds["version"])
    if fresh["root"] != ds["root"]:
        raise Problem("项目已迁移，请重试", 409)
    version = cx.execute(
        "SELECT MAX(v)+1 FROM (SELECT MAX(version) v FROM versions WHERE dataset=? UNION ALL SELECT MAX(result) FROM events WHERE dataset=?)",
        (did, did),
    ).fetchone()[0]
    cx.execute(
        "INSERT INTO versions(dataset,version,parent,snapshot,fields,n,source,label,rule,affected) VALUES(?,?,?,?,?,?,?,?,?,?)",
        (did, version, ds["version"], snap, dump(fields), n, source, label, dump(rule), affected),
    )
    cx.execute("UPDATE datasets SET head=?,redo='[]' WHERE id=?", (version, did))
    cx.execute(
        "INSERT INTO events(dataset,action,base,result) VALUES(?,?,?,?)",
        (did, label, ds["version"], version),
    )
    return describe(info(cx, did))

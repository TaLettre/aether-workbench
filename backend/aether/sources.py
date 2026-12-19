"""Project-scoped read-only adapters, metadata and cancellable cursors."""

import json
import re
import socket
import sqlite3
import ssl
import subprocess
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

import duckdb
import keyring
import polars as pl
import sqlalchemy as sa
import sqlglot
from fastapi import APIRouter
from pydantic import Field, SecretStr
from sqlglot import exp

from . import native, query
from .data import write_table
from .diagnosis import connection_error
from .models import Named, Strict
from .storage import (
    HOME,
    RID,
    Problem,
    check_name,
    commit_version,
    connection,
    db,
    describe,
    dump,
    filename,
    info,
    one,
    project_root,
    snapshot,
    uid,
)

router = APIRouter(prefix="/api/sources")
pools = {}
jobs = {}
guard = threading.RLock()
service = "Aether.Database"
local = {"sqlite", "duckdb"}
mysql = {"mysql", "mariadb"}
dialects = {"mariadb": "mysql", "postgresql": "postgres", "mssql": "tsql"}
ports = {"mariadb": 3306, "mysql": 3306, "postgresql": 5432, "mssql": 1433}


class Config(Named):
    project: str
    id: str = ""
    kind: Literal["mysql", "mariadb", "postgresql", "mssql", "sqlite", "duckdb"]
    path: str = ""
    host: str = "localhost"
    port: int = Field(default=0, ge=0, le=65535)
    database: str = ""
    username: str = ""
    password: SecretStr | None = None
    remember: bool = False
    defaultSchema: str = ""
    charset: str = "utf8mb4"
    tls: Literal["verify", "require", "disable"] = "verify"
    windows: bool = False
    timeout: int = Field(default=8, ge=1, le=120)
    queryTimeout: int = Field(default=30, ge=1, le=1800)
    ssh: str = ""
    ca: str = ""
    cert: str = ""
    keyFile: str = ""
    timezone: str = ""
    poolSize: int = Field(default=3, ge=1, le=20)


class Run(Strict):
    sql: str = Field(min_length=1, max_length=20000)
    job: str = Field(default_factory=uid, max_length=100)
    offset: int = Field(default=0, ge=0, le=10000000)
    limit: int = Field(default=150, ge=1, le=500)
    name: str = "查询快照"


def config(sid, pid=None):
    with db() as cx:
        row = one(cx, "SELECT * FROM sources WHERE id=?", sid)
        if pid and row["project"] != pid:
            raise Problem("数据源不属于当前项目")
        project_root(cx, row["project"])
        return Config(**json.loads(row["body"]))


def public(c):
    return c.model_dump(exclude={"password"})


def password(c):
    if c.password:
        return c.password.get_secret_value()
    if c.id:
        old = config(c.id, c.project)
        if any(
            getattr(c, k) != getattr(old, k)
            for k in (
                "host",
                "port",
                "kind",
                "username",
                "ssh",
                "tls",
                "ca",
                "cert",
                "keyFile",
                "windows",
            )
        ):
            raise Problem("连接目标或身份已变化，请重新输入密码")
        if old.remember:
            try:
                return keyring.get_password(service, c.id) or ""
            except Exception:
                raise Problem("无法访问系统凭据库") from None
    return ""


def tunnel(c, session):
    if not re.fullmatch(r"[\w.]+@[\w][\w.-]*", c.ssh):
        raise Problem("SSH 跳板机请填写 user@host，使用系统密钥与已信任的主机")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    cmd = [
        "ssh",
        "-N",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-L",
        f"127.0.0.1:{port}:{c.host}:{c.port or ports[c.kind]}",
        c.ssh,
    ]
    p = session.ssh = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    for _ in range(c.timeout * 10):
        if p.poll() is not None:
            break
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                return "127.0.0.1", port
        except OSError:
            time.sleep(0.1)
    raise Problem("SSH 转发失败，请确认系统 OpenSSH、主机信任和密钥登录")


def engine(c, pw, session):
    opts = dict(
        pool_size=c.poolSize,
        max_overflow=0,
        pool_timeout=c.timeout,
        pool_pre_ping=True,
        pool_recycle=600,
        hide_parameters=True,
    )
    if c.kind in local:
        path = Path(c.path)
        if not path.is_absolute() or not path.is_file() or path.drive.startswith("\\\\"):
            raise Problem("请选择已有的本机数据库文件")
        if path.resolve() in [
            HOME / "projects.sqlite",
            HOME / "projects.before-v2.sqlite",
            HOME / "projects.before-v2.1.sqlite",
            HOME / "projects.before-v2.2.sqlite",
        ]:
            raise Problem("不能将工作台索引作为数据源")
        if c.kind == "duckdb":
            session.path = str(path)
            return None

        def connect():
            cx = sqlite3.connect(
                path.as_uri() + "?mode=ro", uri=True, check_same_thread=False, timeout=c.timeout
            )
            cx.execute("PRAGMA query_only=ON")
            cx.execute("PRAGMA trusted_schema=OFF")
            return cx

        return sa.create_engine("sqlite://", creator=connect, poolclass=sa.pool.QueuePool, **opts)
    if not re.fullmatch(r"[\w.:-]+", c.host) or "://" in c.host:
        raise Problem("主机地址无效，请填写域名或 IP")
    if c.ssh:
        session.phase("SSH 隧道")
        host, port = tunnel(c, session)
    else:
        host, port = c.host, c.port or ports[c.kind]
        session.phase("解析主机")
        socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    session.phase("建立网络连接")
    driver = {
        "mysql": "mysql+pymysql",
        "mariadb": "mysql+pymysql",
        "postgresql": "postgresql+psycopg",
        "mssql": "mssql+pyodbc",
    }[c.kind]
    args = {}
    if c.kind in mysql:
        args = dict(
            charset=c.charset,
            connect_timeout=c.timeout,
            read_timeout=c.queryTimeout,
            write_timeout=c.timeout,
            local_infile=False,
            ssl_disabled=c.tls == "disable",
        )
        if c.tls != "disable":
            session.phase("读取 TLS 证书")
            context = ssl.create_default_context(cafile=c.ca or None)
            if c.cert:
                context.load_cert_chain(c.cert, c.keyFile or None, password=lambda: b"")
            wrap = context.wrap_socket

            def secure(*a, **kw):
                session.phase("TLS 证书验证" if c.tls == "verify" else "TLS 握手")
                kw["server_hostname"] = c.host
                sock = wrap(*a, **kw)
                session.phase("身份验证")
                return sock

            context.wrap_socket = secure
            if c.tls == "require":
                context.check_hostname = False
                context.verify_mode = ssl.CERT_NONE
            args["ssl"] = context
        import pymysql

        class Driver(pymysql.connections.Connection):
            def _get_server_information(self):
                session.phase("初始握手")
                return super()._get_server_information()

            def _request_authentication(self):
                if (
                    c.tls != "disable"
                    and not self.server_capabilities & pymysql.constants.CLIENT.SSL
                ):
                    raise Problem("服务器不支持 TLS，已在发送认证信息前断开")
                if c.tls == "disable":
                    session.phase("身份验证")
                return super()._request_authentication()

        def create_mysql():
            session.phase("建立网络连接")
            return Driver(
                host=host,
                port=port,
                user=c.username,
                password=pw,
                database=c.database or None,
                **args,
            )

        opts["creator"] = create_mysql
    elif c.kind == "postgresql":
        args = dict(
            connect_timeout=c.timeout,
            sslmode={"verify": "verify-full", "disable": "disable", "require": "require"}[c.tls],
            options=f"-c default_transaction_read_only=on -c statement_timeout={c.queryTimeout * 1000}",
        )
        for key, val in (("sslrootcert", c.ca), ("sslcert", c.cert), ("sslkey", c.keyFile)):
            if val:
                args[key] = val
    else:
        import pyodbc

        installed = [
            d
            for d in pyodbc.drivers()
            if d in ("ODBC Driver 18 for SQL Server", "ODBC Driver 17 for SQL Server")
        ]
        if not installed:
            raise Problem("请先安装 Microsoft ODBC Driver 18 for SQL Server (x64)")
        if any(re.search(r"[;{}\x00]", x) for x in (c.database, c.username)):
            raise Problem("数据库或用户名包含无效字符")
        args = dict(timeout=c.timeout, readonly=True)
        opts["module"] = pyodbc
    windows = c.windows and c.kind == "mssql"
    extras = (
        {}
        if c.kind != "mssql"
        else dict(
            driver=sorted(installed)[-1],
            Encrypt="no" if c.tls == "disable" else "yes",
            TrustServerCertificate="no" if c.tls == "verify" else "yes",
            ApplicationIntent="ReadOnly",
        )
    )
    url = sa.URL.create(
        driver,
        None if windows else c.username,
        None if windows else pw,
        host,
        port,
        c.database or ("postgres" if c.kind == "postgresql" else None),
        query=extras,
    )
    eng = sa.create_engine(url, connect_args=args, **opts)

    @sa.event.listens_for(eng, "connect")
    def setup(conn, _):
        session.phase("权限检查")
        cursor = conn.cursor()
        try:
            if c.kind in mysql:
                if c.tls != "disable" and not conn._secure:
                    raise Problem("服务器未协商 TLS，已断开")
                cursor.execute("SET SESSION TRANSACTION READ ONLY")
                if "mariadb" in conn.get_server_info().lower():
                    cursor.execute("SET SESSION max_statement_time=" + str(c.queryTimeout))
                else:
                    cursor.execute("SET SESSION MAX_EXECUTION_TIME=" + str(c.queryTimeout * 1000))
                if c.timezone:
                    cursor.execute("SET SESSION time_zone=%s", (c.timezone,))
            if c.kind == "postgresql" and c.timezone:
                cursor.execute("SELECT set_config('TimeZone',%s,false)", (c.timezone,))
                conn.commit()
            if c.kind == "postgresql" and c.defaultSchema:
                cursor.execute('SET search_path TO "' + c.defaultSchema.replace('"', '""') + '"')
                conn.commit()
            if c.kind == "mssql":
                conn.timeout = c.queryTimeout
                cursor.execute(
                    "SELECT IS_SRVROLEMEMBER('sysadmin'), IS_MEMBER('db_owner'), IS_MEMBER('db_datawriter')"
                )
                if any(cursor.fetchone()):
                    raise Problem("SQL Server 请使用专用只读账号")
        finally:
            cursor.close()

    return eng


class Session:
    ssh = None
    path = None
    engine = None

    def phase(self, value):
        self.stage = value
        if self.progress:
            self.progress(value)

    def __init__(self, c, pw, progress=None):
        self.progress = progress
        started = time.monotonic()
        self.phase("打开文件" if c.kind in local else "检查配置")
        self.c = c.model_copy(update={"password": None})
        try:
            self.engine = engine(self.c, pw, self)
            with self.connect() as con:
                self.phase("权限检查")
                if self.run(con, "SELECT 1").fetchone()[0] != 1:
                    raise Problem("数据库探测失败")
                self.phase("读取数据库信息")
                self.details = self.describe(con)
                self.details["elapsed"] = round((time.monotonic() - started) * 1000)
                self.progress = None
        except Exception as e:
            self.close()
            raise connection_error(e, self.stage) from None

    def describe(self, con):
        c = self.c
        if c.kind in local:
            return dict(
                kind=c.kind,
                version=duckdb.__version__ if self.path else sqlite3.sqlite_version,
                database=Path(c.path).name,
                encryption="本地文件",
            )
        if c.kind in mysql:
            version, user, database, charset = self.run(
                con, "SELECT VERSION(),CURRENT_USER(),DATABASE(),@@character_set_connection"
            ).fetchone()
            count = len(self.run(con, "SHOW DATABASES").fetchall())
            cipher = self.run(con, "SHOW SESSION STATUS LIKE 'Ssl_cipher'").fetchone()[1]
        elif c.kind == "postgresql":
            version, user, database, charset = self.run(
                con,
                "SELECT version(),current_user,current_database(),current_setting('server_encoding')",
            ).fetchone()
            count = self.run(
                con,
                "SELECT count(*) FROM pg_database WHERE datallowconn AND has_database_privilege(datname,'CONNECT')",
            ).scalar()
            cipher = "TLS" if con.connection.driver_connection.pgconn.ssl_in_use else ""
        else:
            version, user, database, charset = self.run(
                con,
                "SELECT @@VERSION,SUSER_SNAME(),DB_NAME(),DATABASEPROPERTYEX(DB_NAME(),'Collation')",
            ).fetchone()
            count = self.run(
                con, "SELECT COUNT(*) FROM sys.databases WHERE HAS_DBACCESS(name)=1"
            ).scalar()
            cipher = "驱动要求加密" if c.tls != "disable" else "未强制加密"
        return dict(
            kind=c.kind,
            version=str(version),
            user=user,
            database=database,
            charset=str(charset),
            count=count,
            encryption=cipher or "未加密",
            verified=c.tls == "verify",
        )

    @contextmanager
    def connect(self):
        if self.engine is None:
            con = duckdb.connect(
                self.path,
                read_only=True,
                config={
                    "enable_external_access": False,
                    "autoload_known_extensions": False,
                    "autoinstall_known_extensions": False,
                    "threads": 2,
                    "memory_limit": "512MB",
                },
            )
            try:
                yield con
            finally:
                con.close()
        else:
            with self.engine.connect() as con:
                yield con

    def run(self, con, sql):
        return con.execute(sql) if self.path else con.exec_driver_sql(sql)

    def close(self):
        if self.engine is not None:
            self.engine.dispose()
        if self.ssh:
            self.ssh.terminate()
            self.ssh.wait(timeout=5)


def disconnect(sid):
    with guard:
        session = pools.pop(sid, None)
        for job in list(jobs.values()):
            if job.sid == sid:
                job.stop()
    if session:
        session.close()


def shutdown():
    for sid in list(pools):
        disconnect(sid)


def connected(sid):
    s = pools.get(sid)
    if not s:
        raise Problem("连接已断开，请重新连接")
    return s


@router.get("/project/{pid}")
def sources(pid: str):
    with db() as cx:
        return [
            dict(**json.loads(r["body"]), connected=r["id"] in pools)
            for r in cx.execute("SELECT * FROM sources WHERE project=? ORDER BY rowid DESC", (pid,))
        ]


@router.post("/pick")
def pick():
    path = native.choose()
    return str(path) if path else ""


@router.post("/test")
def test(c: Config):
    session = Session(c, password(c))
    session.close()
    return {"ok": True, **session.details}


@router.post("/probe")
def probe(c: Config):
    from queue import Queue

    from fastapi.responses import StreamingResponse

    messages = Queue()

    def work():
        try:
            s = Session(c, password(c), lambda stage: messages.put(dict(stage=stage)))
            s.close()
            messages.put(dict(ok=True, **s.details))
        except Exception as exc:
            err = connection_error(exc, "读取凭据")
            messages.put(dict(error=err.message, diagnostic=err.diagnostic))
        finally:
            messages.put(None)

    def events():
        threading.Thread(target=work, daemon=True).start()
        while (msg := messages.get()) is not None:
            yield dump(msg) + "\n"

    return StreamingResponse(events(), media_type="application/x-ndjson")


def forget(sid):
    try:
        if keyring.get_password(service, sid) is not None:
            keyring.delete_password(service, sid)
    except Exception:
        raise Problem("无法移除系统凭据，请确认凭据库可用") from None


@router.post("/save")
def save(c: Config, connect: bool = True):
    with db() as cx:
        project_root(cx, c.project)
    old = config(c.id, c.project) if c.id else None
    pw = password(c) if c.kind not in local and not (c.windows and c.kind == "mssql") else ""
    c.id = c.id or uid()
    c.remember = bool(c.remember and pw)
    session = Session(c, pw) if connect else None
    try:
        if c.remember:
            try:
                keyring.set_password(service, c.id, pw)
            except Exception:
                raise Problem("无法保存系统凭据，请取消保存密码后重试") from None
        elif old and old.remember:
            forget(c.id)
        with db(True) as cx:
            cx.execute(
                "INSERT OR REPLACE INTO sources VALUES(?,?,?)", (c.id, c.project, dump(public(c)))
            )
        disconnect(c.id)
        if session:
            pools[c.id] = session
        return public(c)
    except BaseException:
        if session:
            session.close()
        raise


@router.post("/{sid}/manage")
def manage(sid: str, action: Literal["connect", "disconnect", "delete"]):
    c = config(sid)
    disconnect(sid)
    if action == "connect":
        pools[sid] = Session(c, password(c))
    if action == "delete":
        if c.remember:
            forget(sid)
        with db(True) as cx:
            cx.execute("DELETE FROM sources WHERE id=?", (sid,))
            cx.execute("DELETE FROM sql_log WHERE dataset=?", (sid,))
    return {"ok": True}


@router.post("/{sid}/database")
def select_database(sid: str, database: str):
    previous = connected(sid)
    if previous.c.kind not in mysql:
        raise Problem("仅 MySQL 和 MariaDB 支持切换默认数据库")
    updated = previous.c.model_copy(update={"database": database})
    # Build a separate pool. A failed switch leaves the active pool intact.
    session = Session(updated, previous.engine.url.password or "")
    try:
        with guard, db(True) as cx:
            if pools.get(sid) is not previous:
                raise Problem("连接已变化，请刷新")
            cx.execute("UPDATE sources SET body=? WHERE id=?", (dump(public(updated)), sid))
        pools[sid] = session
    except BaseException:
        session.close()
        raise
    previous.close()
    return session.details


@router.get("/{sid}/search")
def search_columns(sid: str, q: str, system: bool = False):
    session = connected(sid)
    if not q.strip() or len(q) > 128 or session.c.kind not in mysql | {"postgresql"}:
        raise Problem("请输入 1 至 128 个字符，在 MySQL、MariaDB 或 PostgreSQL 中查找字段")
    exclude = (
        ""
        if system
        else " AND lower(table_schema) NOT IN ('mysql','sys','information_schema','performance_schema','pg_catalog')"
    )
    term = q.strip().replace("!", "!!").replace("%", "!%").replace("_", "!_")
    statement = sa.text(
        """SELECT table_schema,table_name,column_name FROM information_schema.columns
      WHERE (lower(column_name) LIKE lower(:term) ESCAPE '!' OR lower(table_name) LIKE lower(:term) ESCAPE '!')"""
        + exclude
        + " ORDER BY 1,2,3 LIMIT 101"
    )
    try:
        with session.connect() as con:
            rows = con.execute(statement, dict(term="%" + term + "%")).fetchall()
        return dict(
            hits=[dict(schema=a, table=b, column=c) for a, b, c in rows[:100]],
            limited=len(rows) > 100,
        )
    except Exception as e:
        raise connection_error(e) from None


@router.get("/{sid}/metadata")
def metadata(sid: str, schema: str = "", table: str = ""):
    session = connected(sid)
    try:
        with session.connect() as con:
            if session.path:
                if not schema:
                    return {
                        "schemas": [
                            r[0]
                            for r in con.execute(
                                "SELECT DISTINCT table_schema FROM information_schema.tables UNION SELECT 'main'"
                            ).fetchall()
                        ]
                    }
                if not table:
                    return {
                        "tables": [
                            dict(name=n, view=t == "VIEW", comment=c)
                            for n, t, c in con.execute(
                                "SELECT table_name,table_type,table_comment FROM information_schema.tables WHERE table_schema=? ORDER BY 1",
                                [schema],
                            ).fetchall()
                        ]
                    }

                def rows(sql):
                    return con.execute(
                        sql + " WHERE schema_name=? AND table_name=?", [schema, table]
                    ).fetchall()

                return dict(
                    columns=[
                        dict(name=n, type=t, comment=c)
                        for n, t, c in rows(
                            "SELECT column_name,data_type,comment FROM duckdb_columns()"
                        )
                    ],
                    ddl=con.execute(
                        "SELECT sql FROM duckdb_tables() WHERE schema_name=? AND table_name=? UNION ALL SELECT sql FROM duckdb_views() WHERE schema_name=? AND view_name=?",
                        [schema, table, schema, table],
                    ).fetchone()[0],
                    indexes=[r[0] for r in rows("SELECT index_name FROM duckdb_indexes()")],
                    constraints=[
                        r[0] for r in rows("SELECT constraint_text FROM duckdb_constraints()")
                    ],
                )
            inspector = sa.inspect(con)
            if session.c.kind in mysql:
                if not schema:
                    return {
                        "schemas": [r[0] for r in session.run(con, "SHOW DATABASES")],
                        "connection": session.details,
                    }
                if not table:
                    tables = con.exec_driver_sql(
                        "SELECT TABLE_NAME,TABLE_TYPE FROM information_schema.tables WHERE table_schema=%s ORDER BY 1",
                        (schema,),
                    ).fetchall()
                    routines = con.exec_driver_sql(
                        "SELECT ROUTINE_NAME,ROUTINE_TYPE FROM information_schema.routines WHERE routine_schema=%s ORDER BY 1",
                        (schema,),
                    ).fetchall()
                    return dict(
                        tables=[dict(name=n, view=t == "VIEW") for n, t in tables],
                        routines=[dict(name=n, kind=k) for n, k in routines],
                    )
            ddl = ""
            if table and session.c.kind in mysql:
                quote = con.dialect.identifier_preparer.quote_identifier
                try:
                    ddl = con.exec_driver_sql(
                        f"SHOW CREATE TABLE {quote(schema)}.{quote(table)}",
                        execution_options={"no_parameters": True},
                    ).fetchone()[1]
                except sa.exc.DBAPIError:
                    ddl = "当前账号无法读取定义"
            if table and session.c.kind == "sqlite":
                ddl = con.exec_driver_sql(
                    "SELECT sql FROM sqlite_master WHERE name=?", (table,)
                ).scalar()
            if not schema:
                return {"schemas": inspector.get_schema_names(), "connection": session.details}
            if not table:
                return {
                    "tables": [
                        dict(name=n, view=v)
                        for v in (False, True)
                        for n in (
                            inspector.get_view_names(schema)
                            if v
                            else inspector.get_table_names(schema)
                        )
                    ]
                }

            def meta(method, default):
                try:
                    return getattr(inspector, method)(table, schema=schema)
                except NotImplementedError:
                    return default

            return dict(
                columns=[
                    dict(name=r["name"], type=str(r["type"]), comment=r.get("comment"))
                    for r in inspector.get_columns(table, schema)
                ],
                indexes=[r["name"] for r in meta("get_indexes", [])],
                constraints=[
                    meta("get_pk_constraint", {}).get("constrained_columns", []),
                    *[
                        dict(
                            fields=r["constrained_columns"],
                            to=r["referred_table"],
                            columns=r["referred_columns"],
                        )
                        for r in meta("get_foreign_keys", [])
                    ],
                ],
                ddl=ddl,
                comment=meta("get_table_comment", {}).get("text"),
            )
    except Exception as e:
        raise connection_error(e) from None


FUNCTIONS = query.ALLOWED_FUNCS | set(
    "DATABASE CURRENT_SCHEMA CURRENT_DATE CURRENT_TIMESTAMP CURRENT_TIME DATE TIME GETDATE NOW TIMESTAMP DATE_FORMAT DATEDIFF TIMESTAMPDIFF DATETIME JULIANDAY STR_TO_TIME TIME_TO_STR DATE_FROM_PARTS DATEADD TIMESTAMP_ADD TIMESTAMP_DIFF CONCAT IIF LENGTH CHAR_LENGTH TOTAL ROW_NUMBER RANDOM JSON_EXTRACT CAST AGGREGATE FILTER WITHIN_GROUP".split()
)


def readonly(kind, sql):
    dialect = dialects.get(kind, kind)
    try:
        trees = sqlglot.parse(sql, read=dialect)
    except Exception as e:
        err = (getattr(e, "errors", []) or [{}])[0]
        raise Problem(
            f"SQL 解析失败，第 {err.get('line', 1)} 行第 {err.get('col', 1)} 列"
        ) from None
    if len(trees) != 1 or not isinstance(trees[0], query.READ):
        raise Problem("外部数据源仅允许单条只读查询")
    tree = trees[0]
    for n in tree.walk():
        if isinstance(
            n,
            (
                exp.DML,
                exp.DDL,
                exp.Into,
                exp.Command,
                exp.Lock,
                exp.Transaction,
                exp.Parameter,
                exp.Dot,
                exp.Set,
                exp.Hint,
                exp.Assignment if hasattr(exp, "Assignment") else exp.Command,
                exp.PropertyEQ,
                exp.NextValueFor,
            ),
        ):
            raise Problem("外部查询包含不允许的操作")
        if isinstance(n, exp.Table) and not isinstance(n.this, exp.Identifier):
            raise Problem("不允许表函数或外部扫描")
        if isinstance(n, exp.Func):
            name = n.name.upper() if isinstance(n, exp.Anonymous) else n.sql_name().upper()
            if name not in FUNCTIONS:
                raise Problem(f"只读环境尚未开放函数 {name}")
        if isinstance(n, exp.With) and n.args.get("recursive"):
            raise Problem("暂不支持递归查询")
    return tree.sql(dialect=dialect, comments=False, unsupported_level=sqlglot.ErrorLevel.RAISE)


def needs_approval(kind, sql):
    tree = sqlglot.parse_one(sql, read=dialects.get(kind, kind))
    count = tree.args.get("limit")
    limit = count and (count.expression or count.args.get("count"))
    return (
        not isinstance(limit, exp.Literal)
        or not limit.is_int
        or int(limit.this) > 500
        or tree.find(
            exp.Join,
            exp.AggFunc,
            exp.Window,
            exp.Distinct,
            exp.Order,
            exp.Group,
            exp.Offset,
            exp.With,
            exp.Subquery,
            exp.SetOperation,
        )
        is not None
    )


def preview_sql(kind, sql, limit, offset):
    text = readonly(kind, sql)
    if kind != "mssql":
        return f"SELECT * FROM ({text}) AS aether_page LIMIT {limit + 1} OFFSET {offset}", 0
    tree = sqlglot.parse_one(text, read="tsql")
    # Preserve an explicit TOP/FETCH in the user's query. Consume at most the
    # requested page from that bounded result using the driver cursor.
    if tree.args.get("limit") or tree.args.get("offset"):
        return text, offset
    page = tree.limit(limit + 1)
    if offset:
        page = page.offset(offset)
    return page.sql(dialect="tsql"), 0


class Job:
    def __init__(self, sid):
        self.sid = sid
        self.cancel = threading.Event()
        self.rows = 0
        self.interrupt = None

    def stop(self):
        self.cancel.set()
        if self.interrupt:
            try:
                self.interrupt()
            except Exception:
                pass

    def check(self):
        if self.cancel.is_set():
            raise Problem("查询已取消或超时")


@contextmanager
def cursor(sid, sql, key, external=None):
    session = connected(sid)
    kind = session.c.kind
    safe = readonly(kind, sql)
    job = Job(sid)
    with guard:
        if key in jobs:
            raise Problem("任务编号已在使用")
        jobs[key] = job
    timer = threading.Timer(session.c.queryTimeout, job.stop)
    try:
        with session.connect() as connection_:
            raw = connection_ if session.path else connection_.connection.driver_connection
            if kind in mysql:
                import pymysql

                cur = raw.cursor(pymysql.cursors.SSCursor)

                def stop():
                    if raw._sock:
                        raw._sock.shutdown(socket.SHUT_RDWR)

                job.interrupt = stop
            elif kind == "postgresql":
                cur = raw.cursor("aether_" + uid())
                job.interrupt = raw.cancel
            elif kind == "duckdb":
                cur = raw
                job.interrupt = raw.interrupt
            else:
                cur = raw.cursor()
                job.interrupt = raw.interrupt if kind == "sqlite" else cur.cancel
            if external:
                external.interrupt = job.stop
                external.check()
            timer.start()
            try:
                job.check()
                cur.execute(safe)
                cols = [str(i[0]) for i in cur.description]
                if len(set(k.lower() for k in cols)) != len(cols) or RID in cols or not all(cols):
                    raise Problem("查询列重名或没有名称，请使用 AS 指定唯一列名")
                yield cur, cols, job
                job.check()
            finally:
                timer.cancel()
                job.interrupt = None
                if cur is not raw:
                    cur.close()
    except Exception as e:
        job.check()
        raise connection_error(e) from None
    finally:
        if external:
            external.interrupt = None
        with guard:
            jobs.pop(key, None)


@router.post("/jobs/{key}/cancel")
def cancel(key: str):
    if job := jobs.get(key):
        job.stop()
    return {"ok": True}


@router.get("/jobs/{key}")
def status(key: str):
    j = jobs.get(key)
    return {"rows": j.rows if j else None}


@router.post("/{sid}/query")
def execute(sid: str, spec: Run):
    state = "失败"
    kind = connected(sid).c.kind
    try:
        text, skip = preview_sql(kind, spec.sql, spec.limit, spec.offset)
        with cursor(sid, text, spec.job) as (cur, cols, job):
            for i in range(0, skip, 500):
                if not cur.fetchmany(min(500, skip - i)):
                    break
                job.check()
            rows = cur.fetchmany(spec.limit + 1)
            result = [
                {k: None if v is None else str(v)[:16000] for k, v in zip(cols, row)}
                for row in rows[: spec.limit]
            ]
        extra = {}
        if rows and len(rows) <= spec.limit and not spec.offset:
            from .objects import frame

            try:
                df = pl.DataFrame(
                    [tuple(r) for r in rows], schema=cols, orient="row", infer_schema_length=None
                )
                if not any(t.is_nested() for t in df.dtypes):
                    extra["object"] = frame(
                        df,
                        config(sid).project,
                        dict(
                            object="database",
                            sourceId=sid,
                            sql=spec.sql,
                            dependencies={},
                            database=connected(sid).c.database,
                        ),
                        "数据库",
                    )["object"]
            except (TypeError, ValueError, pl.exceptions.PolarsError):
                extra["warning"] = "特殊类型仅支持预览，请显式转换为标量后分析"
        state = "只读"
        return dict(
            **extra,
            columns=cols,
            rows=result,
            limited=len(rows) > spec.limit,
            sql=spec.sql,
            source=sid,
        )
    finally:
        with db(True) as cx:
            cx.execute(
                "INSERT INTO sql_log(dataset,sql,status) VALUES(?,?,?)", (sid, spec.sql, state)
            )


@router.get("/{sid}/history")
def history(sid: str):
    return [dict(r) for r in _log(sid)]


def _log(sid):
    with db() as cx:
        return cx.execute(
            "SELECT sql,status,created FROM sql_log WHERE dataset=? ORDER BY rowid DESC LIMIT 50",
            (sid,),
        ).fetchall()


@contextmanager
def batches(sid, sql, key, external=None):
    with TemporaryDirectory(dir=HOME / "tmp") as tmp, connection() as con:
        with cursor(sid, sql, key, external) as (cur, cols, job):
            i = 0
            while True:
                job.check()
                block = cur.fetchmany(8192)
                if not block and i:
                    break
                df = pl.DataFrame(
                    [tuple(row) for row in block],
                    schema=cols,
                    orient="row",
                    infer_schema_length=None,
                )
                df.write_parquet(Path(tmp) / f"{i:09}.parquet")
                i += 1
                job.rows += len(block)
                if external:
                    external.progress(len(block))
                if not block:
                    break
            paths = filename(Path(tmp) / "*.parquet")
            q = f"SELECT * FROM read_parquet({paths},union_by_name=true)"
            job.interrupt = con.interrupt
            yield con, q, job


def export_source(sid, sql, t):
    with batches(sid, sql, uid(), t) as (con, q, job):
        if t.ext in ("csv", "xlsx"):
            t.rows = 0
        write_table(con, q, t.path, t.ext, t)


@router.post("/{sid}/snapshot")
def take_snapshot(sid: str, spec: Run, did: str = ""):
    return download_snapshot(sid, spec, did)


def download_snapshot(sid, spec, did="", operation=None):
    c = config(sid)
    with db() as cx:
        root = project_root(cx, c.project)
        if operation:
            done = cx.execute(
                "SELECT dataset FROM syncs WHERE dataset=? AND source=? AND sql=?",
                (operation, sid, spec.sql),
            ).fetchone()
            if done:
                previous = info(cx, operation, 1)
                if previous["project"] != c.project or previous["head"] != 1:
                    raise Problem("已批准的快照版本已变化")
                return describe(previous)
        if did:
            ds = info(cx, did)
            row = one(cx, "SELECT * FROM syncs WHERE dataset=? AND source=?", did, sid)
            if ds["project"] != c.project or row["sql"] != spec.sql:
                raise Problem("数据来源已变化")
    snap = None
    try:
        with batches(sid, spec.sql, spec.job) as (con, q, job):
            fields = {k: t for k, t, *_ in con.execute("DESCRIBE " + q).fetchall()}
            n = job.rows
            snap = snapshot(con, f"SELECT row_number() OVER ()::BIGINT AS {RID},* FROM ({q})", root)
            job.check()
        rule = dict(source=sid, name=c.name, sql=spec.sql)
        with db(True) as cx:
            if project_root(cx, c.project) != root:
                raise Problem("项目路径已变化")
            if did:
                result = commit_version(cx, ds, "刷新快照", rule, n, fields, n, snap, c.name)
                cx.execute("UPDATE datasets SET next_id=? WHERE id=?", (n + 1, did))
            else:
                did = operation or uid()
                cx.execute(
                    "INSERT INTO datasets(id,project,name,next_id) VALUES(?,?,?,?)",
                    (did, c.project, check_name(spec.name), n + 1),
                )
                cx.execute(
                    "INSERT INTO versions(dataset,version,snapshot,fields,n,source,label,rule,affected) VALUES(?,1,?,?,?,?,?,?,?)",
                    (did, snap, dump(fields), n, c.name, "数据库快照", dump(rule), n),
                )
                result = describe(info(cx, did))
            cx.execute(
                "INSERT OR REPLACE INTO syncs(dataset,source,sql) VALUES(?,?,?)",
                (did, sid, spec.sql),
            )
            return result
    except BaseException:
        if snap:
            (root / "snapshots" / snap).unlink(missing_ok=True)
        raise


@router.get("/snapshot/{did}/origin")
def origin(did: str):
    with db() as cx:
        row = cx.execute(
            "SELECT s.*,json_extract(c.body,'$.name') name FROM syncs s LEFT JOIN sources c ON c.id=s.source WHERE s.dataset=?",
            (did,),
        ).fetchone()
        return dict(row) if row else None

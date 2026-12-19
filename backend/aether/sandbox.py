"""CPython compiled for WASI. No inherited sockets, directories, env or host Python fallback."""

import atexit
import json
import os
import threading
from functools import lru_cache
from pathlib import Path

from pydantic import Field

from .data import require, where
from .models import Scope
from .storage import HOME, ROOT, Problem, columns, connection, db, dump, info, records, source, uid

MODULE = Path(os.getenv("AETHER_WASM", ROOT / "node_modules/@antonz/python-wasi/dist/python.wasm"))
MAX_OUTPUT = 64 * 1024


class Script(Scope):
    version: int
    code: str = Field(min_length=1, max_length=30000)


class Stats(Scope):
    version: int
    field: str
    other: str | None = None


def stats(did, spec: Stats):
    with db() as cx, connection() as con:
        ds = info(cx, did, spec.version)
        x = require(ds["fields"], spec.field)
        y = require(ds["fields"], spec.other) if spec.other else None
        q = source(cx, ds)[0] + where(ds["fields"], spec)
        con.execute(f"CREATE VIEW data AS {q}")
        corr = (
            f',corr({x},{y}) "皮尔逊相关系数", count(*) FILTER (WHERE {x} IS NOT NULL AND {y} IS NOT NULL) "配对数"'
            if y
            else ""
        )
        sql = f"""SELECT count({x}) "有效样本", count(*)-count({x}) "缺失",
        min({x}) "最小值", quantile_cont({x},0.25) "下四分位",median({x}) "中位数",
        avg({x}) "均值",quantile_cont({x},0.75) "上四分位",max({x}) "最大值",
        stddev_samp({x}) "样本标准差"{corr} FROM data"""
        rows = records(con.execute(sql))
        return {"rows": rows, "version": spec.version, "sql": sql}


def available():
    import importlib.util

    ok = MODULE.is_file() and importlib.util.find_spec("wasmtime") is not None
    return {
        "enabled": ok,
        "reason": ""
        if ok
        else "隔离运行时缺失，已禁用 Python 执行。请检查 wasmtime 和 @antonz/python-wasi。",
    }


@lru_cache(maxsize=1)
def runtime():
    import wasmtime

    cfg = wasmtime.Config()
    cfg.consume_fuel = True
    cfg.epoch_interruption = True
    engine = wasmtime.Engine(cfg)
    module = wasmtime.Module.from_file(engine, MODULE)
    atexit.register(runtime.cache_clear)
    return engine, module


def run(did, spec: Script):
    if not available()["enabled"]:
        raise Problem(available()["reason"])
    import wasmtime as wasm

    engine, module = runtime()
    with db() as cx, connection() as con:
        ds = info(cx, did, spec.version)
        q = source(cx, ds)[0] + where(ds["fields"], spec)
        con.execute(f"CREATE VIEW data AS {q}")
        sql = f"SELECT {columns(ds['fields'])} FROM data LIMIT 10000"
        total = con.execute("SELECT count(*) FROM data").fetchone()[0]
        rows = records(con.execute(sql))
    payload = dump(rows)
    if len(payload.encode()) > 4_000_000:
        raise Problem("输入超出 4 MB，请先筛选记录")
    out = bytearray()
    err = bytearray()

    def writer(buf):
        def append(chunk):
            buf.extend(chunk[: max(0, MAX_OUTPUT - len(buf))])
            return len(chunk)

        return append

    tmp = HOME / "tmp" / (uid() + ".json")
    tmp.write_text(payload, encoding="utf-8")
    try:
        wasi = wasm.WasiConfig()
        wasi.argv = [
            "python",
            "-I",
            "-B",
            "-c",
            "import json,sys\nrows=json.load(sys.stdin)\n"
            + spec.code
            + "\nif 'result' in globals() and isinstance(result,list): print('\\n__AETHER_TABLE__'+json.dumps(result,ensure_ascii=False,allow_nan=False))",
        ]
        wasi.stdin_file = tmp
        wasi.stdout_custom = writer(out)
        wasi.stderr_custom = writer(err)
        with wasm.Store(engine) as store, wasm.Linker(engine) as linker:
            store.set_wasi(wasi)
            store.set_limits(memory_size=256 * 1024 * 1024, instances=1, memories=1, tables=2)
            store.set_fuel(6_000_000_000)
            store.set_epoch_deadline(1)
            linker.define_wasi()
            instance = linker.instantiate(store, module)
            timer = threading.Timer(6, engine.increment_epoch)
            timer.start()
            try:
                instance.exports(store)["_start"](store)
            except wasm.ExitTrap as exc:
                if exc.code:
                    raise Problem(
                        err.decode("utf-8", "replace")[-1500:] or "Python 执行失败"
                    ) from None
            except wasm.Trap:
                raise Problem("沙箱已中止计算，可能超出 CPU、时间或内存额度") from None
            finally:
                timer.cancel()
        text, sep, raw = out.decode("utf-8", "replace").partition("\n__AETHER_TABLE__")
        extra = {}
        if sep:
            if len(out) >= MAX_OUTPUT or total > len(rows):
                raise Problem("Python 输入或输出已截断，不能发布为完整结果，请先用 SQL 汇总")
            import polars as pl

            from .objects import frame

            table = json.loads(raw)
            if (
                not table
                or not isinstance(table[0], dict)
                or any(not isinstance(r, dict) or r.keys() != table[0].keys() for r in table)
            ):
                raise Problem("result 需要字段一致的字典列表")
            extra = frame(
                pl.DataFrame(table, infer_schema_length=None),
                ds["project"],
                dict(
                    object="python",
                    dependencies={did: spec.version},
                    input=did,
                    **spec.model_dump(),
                ),
                "Python",
            )
        return {
            **extra,
            "output": text,
            "error": err.decode("utf-8", "replace"),
            "limited": len(out) >= MAX_OUTPUT,
            "total": total,
            "used": len(rows),
            "version": spec.version,
            "sql": sql,
        }
    finally:
        tmp.unlink(missing_ok=True)

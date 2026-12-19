"""Shared worker pool for CPU-intensive operations and model tools."""

import asyncio
from concurrent.futures import ProcessPoolExecutor
from contextlib import asynccontextmanager

from .storage import HOME, Problem, init

_pool: ProcessPoolExecutor | None = None


@asynccontextmanager
async def lifespan(app):
    global _pool
    init()
    from .maintenance import retain

    retain()
    from .objects import collect

    collect()
    with ProcessPoolExecutor(max_workers=2) as pool:
        _pool = pool
        try:
            yield
        finally:
            from .sources import shutdown
            from .workspace import save_on_exit

            shutdown()
            _pool = None
    save_on_exit()


def run_safe(fn, *args):
    try:
        return fn(*args)
    except Problem:
        raise
    except Exception as exc:
        reason = str(exc).replace(str(HOME), "本地目录").replace(HOME.as_posix(), "本地目录")
        raise Problem(f"处理失败，{reason[:650]}") from None


async def compute(fn, *args):
    if _pool is None:
        raise Problem("计算进程尚未就绪", 503)
    return await asyncio.get_running_loop().run_in_executor(_pool, run_safe, fn, *args)

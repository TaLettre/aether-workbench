import asyncio
import json
import os
import secrets
import shutil
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import FastAPI, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import (
    FileResponse,
    JSONResponse,
    RedirectResponse,
    Response,
    StreamingResponse,
)
from fastapi.staticfiles import StaticFiles
from starlette.background import BackgroundTask
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import charts, clean, data, imports, sandbox
from .agent import router as agent_router
from .conversations import router as conversations
from .exports import router as export_router
from .maintenance import router as maintenance_router
from .models import Change, Dataset, ImportSpec, Page, Rows
from .objects import router as object_router
from .sources import router as source_router
from .storage import (
    HOME,
    ROOT,
    Problem,
    db,
    one,
    uid,
)
from .workers import compute, lifespan, run_safe
from .workspace import router as workspace_router

app = FastAPI(title="Aether", version="2.2.0", lifespan=lifespan)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])
origins = {
    f"http://{h}:{p}"
    for h in ("localhost", "127.0.0.1")
    for p in ("5173", "8765", os.getenv("AETHER_PORT", "8765"))
}


desktop_secret = os.getenv("AETHER_SESSION")
desktop_cookie = secrets.token_urlsafe(32)
cookie_name = "aether_" + os.getenv("AETHER_PORT", "8765")
bootstrap_used = False


@app.middleware("http")
async def local_only(request: Request, call_next):
    origin = request.headers.get("origin")
    if (origin and origin not in origins) or request.headers.get("sec-fetch-site") == "cross-site":
        return JSONResponse({"detail": "仅限本机工作台访问"}, status_code=403)
    if desktop_secret:
        global bootstrap_used
        if (
            request.url.path.startswith("/_start/")
            and not bootstrap_used
            and secrets.compare_digest(request.url.path[8:].encode(), desktop_secret.encode())
        ):
            bootstrap_used = True
            response = RedirectResponse("/", status_code=303)
            response.set_cookie(cookie_name, desktop_cookie, httponly=True, samesite="strict")
            response.headers["Referrer-Policy"] = "no-referrer"
            response.headers["Cache-Control"] = "no-store"
            return response
        if not secrets.compare_digest(
            request.cookies.get(cookie_name, "").encode(), desktop_cookie.encode()
        ):
            return JSONResponse({"detail": "本机会话未授权"}, status_code=401)
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@app.exception_handler(RequestValidationError)
async def invalid(request, exc):
    # Never echo credential-bearing input values to a browser or log.
    return JSONResponse(
        {"detail": [{"msg": str(e["loc"][-1]) + " · " + e["msg"]} for e in exc.errors()]},
        status_code=422,
    )


@app.exception_handler(Problem)
async def problem(request, exc):
    return JSONResponse(
        {"detail": exc.message, "diagnostic": getattr(exc, "diagnostic", None)},
        status_code=exc.status,
    )


@app.post("/api/preferences")
def preferences(body: dict[str, str]):
    if not desktop_secret:
        raise Problem("Web 偏好仅保存于当前浏览器", 403)
    allowed = {
        "exportPrefs",
        "projectPrefs",
        "lastParent",
        "pid",
        "theme",
        "left",
        "right",
        "left-size",
        "right-size",
        "bottom-size",
        "compact",
        "guide",
        "bottom",
    }
    for key, val in body.items():
        if (key not in allowed and not key.startswith("tabs:")) or len(val) > 65536:
            raise Problem("无效的工作台偏好")
    with db(True) as cx:
        cx.executemany(
            "INSERT OR REPLACE INTO settings(key,body) VALUES(?,?)",
            [("ui:" + k, v) for k, v in body.items()],
        )
    return {"saved": True}


@app.post("/api/uploads")
async def upload(file: UploadFile):
    name = Path(file.filename or "").name
    ext = Path(name).suffix.lower()
    if ext not in (".csv", ".xlsx", ".parquet"):
        raise Problem("请使用 CSV、XLSX 或 Parquet 文件")
    token = uid()
    with (HOME / "originals" / (token + ext)).open("wb") as out:
        await asyncio.to_thread(shutil.copyfileobj, file.file, out, 1024 * 1024)
    with db(True) as cx:
        cx.execute("INSERT INTO uploads(id,name,ext) VALUES(?,?,?)", (token, name, ext))
    return await compute(imports.inspect_file, token)


@app.get("/api/uploads/{token}")
async def sheet(token: str, sheet: str):
    return await compute(imports.inspect_file, token, sheet)


@app.post("/api/import", response_model=Dataset)
async def import_dataset(spec: ImportSpec):
    return await compute(imports.create_dataset, spec)


@app.post("/api/data/{did}/rows", response_model=Page)
def page(did: str, spec: Rows):
    return run_safe(data.rows, did, spec)


@app.get("/api/data/{did}/profile")
async def profile(did: str):
    return await compute(data.profile, did)


@app.post("/api/data/{did}/change", response_model=Dataset)
async def mutate(did: str, spec: Change):
    return await compute(data.change, did, spec)


@app.get("/api/data/{did}/history")
def history(did: str):
    with db() as cx:
        return {
            "versions": [
                {**dict(r), "rule": json.loads(r["rule"])}
                for r in cx.execute(
                    "SELECT version,parent,label,source,affected,created,rule FROM versions WHERE dataset=? ORDER BY version DESC",
                    (did,),
                )
            ],
            "events": [
                dict(r)
                for r in cx.execute(
                    "SELECT * FROM events WHERE dataset=? ORDER BY rowid DESC LIMIT 100", (did,)
                )
            ],
        }


@app.get("/api/data/{did}/diff")
async def diff(did: str, left: int, right: int):
    return await compute(data.diff, did, left, right)


@app.get("/api/data/{did}/export")
async def export(did: str, fmt: Literal["csv", "xlsx", "parquet", "json"], version: int):
    path, name = await compute(data.export, did, fmt, version)
    if fmt == "csv":

        def stream():
            yield b"\xef\xbb\xbf"
            with path.open("rb") as f:
                while chunk := f.read(1024 * 1024):
                    yield chunk

        return StreamingResponse(
            stream(),
            media_type="text/csv",
            headers={"Content-Disposition": "attachment; filename*=UTF-8''" + quote(name, safe="")},
            background=BackgroundTask(path.unlink, missing_ok=True),
        )
    return FileResponse(
        path, filename=name, background=BackgroundTask(path.unlink, missing_ok=True)
    )


@app.get("/api/resources/{rid}")
def resource(rid: str):
    with db() as cx:
        r = one(cx, "SELECT * FROM resources WHERE state='active' AND id=?", rid)
        return {**r, "body": json.loads(r["body"])}


@app.get("/api/sandbox")
def availability():
    return sandbox.available()


@app.post("/api/data/{did}/python")
async def python_run(did: str, spec: sandbox.Script):
    return await compute(sandbox.run, did, spec)


@app.post("/api/data/{did}/stats")
async def stats(did: str, spec: sandbox.Stats):
    return await compute(sandbox.stats, did, spec)


@app.get("/api/chart-types")
def chart_types():
    return charts.catalog()


@app.post("/api/data/{did}/plot")
async def plot(
    did: str, spec: charts.ChartSpec, fmt: Literal["png", "svg", "pdf"] = "png", dark: bool = False
):
    content = await compute(charts.render, did, spec, fmt, dark)
    return Response(
        content,
        media_type={"png": "image/png", "svg": "image/svg+xml", "pdf": "application/pdf"}[fmt],
    )


@app.post("/api/data/{did}/chart")
async def chart(did: str, spec: charts.Chart):
    return await compute(charts.chart, did, spec)


@app.post("/api/data/{did}/preview")
async def preview(did: str, spec: clean.Preview):
    return await compute(clean.preview, did, spec)


@app.post("/api/data/{did}/preview/{token}/{decision}")
async def respond(did: str, token: str, decision: Literal["accept", "cancel", "reject"]):
    if decision == "accept":
        return await compute(clean.respond, did, token, decision)
    return clean.respond(did, token, decision)


app.include_router(maintenance_router)
app.include_router(source_router)
app.include_router(conversations)
app.include_router(export_router)
app.include_router(workspace_router)
app.include_router(agent_router)
app.include_router(object_router)

web = ROOT / "apps" / "web" / "dist"
if web.is_dir():
    app.mount("/", StaticFiles(directory=web, html=True), name="workbench")

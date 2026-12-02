from __future__ import annotations

import asyncio
import json
import logging
import mimetypes
import queue
import re
import secrets
import shutil
import sqlite3
import threading
from contextlib import asynccontextmanager, closing
from contextvars import ContextVar
from datetime import UTC, datetime
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Annotated, NoReturn
from urllib.parse import unquote, urljoin, urlparse

import httpx
from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, MutableHeaders, UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser
from starlette.routing import get_route_path
from starlette.types import ASGIApp, Receive, Scope, Send

from app.admin import router as admin_router
from app.auth import CurrentUser, StreamUser, bootstrap_admin, current_user, registration_settings
from app.auth import router as auth_router
from app.config import Settings, get_settings
from app.converter import ConversionOptions, EngineChoice, OcrModeChoice, check_engines
from app.db import LOCAL_USER_ID, Database
from app.security import (
    MAX_REDIRECTS, REDIRECT_STATUSES, SECURITY_HEADERS, SecurityHeadersMiddleware,
    SlidingWindowLimiter, client_ip, credential_query_filter, inline_headers, target_request, validate_target,
)
from app.shares import router as shares_router
from app.source_preview import build_source_preview
from app.tasks import TaskManager, TaskQuotaError, Tasks
from app.vlm import (
    MANAGED_VLM_STATUS_KEYS, VlmConfig, describe_image, managed_vlm_configured, test_vlm_connection, validate_vlm_target,
)

APP_VERSION = "4.0.0"
router = APIRouter()
REQUEST_ID_PATTERN = re.compile(r"[A-Za-z0-9._-]{1,64}")
request_id_context: ContextVar[str | None] = ContextVar("request_id", default=None)

ALLOWED_EXTENSIONS = {
    ".pdf",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
    ".ppt",
    ".pptx",
    ".html",
    ".htm",
    ".csv",
    ".json",
    ".xml",
    ".txt",
    ".md",
    ".epub",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".tif",
    ".tiff",
    ".bmp",
}

CONTENT_TYPE_EXT_MAP = {
    "application/pdf": ".pdf",
    "text/html": ".html",
    "application/xhtml+xml": ".html",
    "text/markdown": ".md",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "application/json": ".json",
    "application/xml": ".xml",
    "text/xml": ".xml",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
}

class VlmPayload(BaseModel):
    enabled: bool = False
    base_url: str = ""
    api_key: str = ""
    model: str = ""
    prompt: str = ""


class UpdateMarkdownPayload(BaseModel):
    markdown: str = Field(max_length=10_000_000)


class RetryPayload(BaseModel):
    engine: EngineChoice | None = None
    page_range: str | None = None
    ocr_mode: OcrModeChoice | None = None
    extract_images: bool | None = None
    use_vlm: bool | None = None
    frontmatter: bool | None = None
    vlm_config: VlmPayload | None = None


class RenamePayload(BaseModel):
    filename: str | None = Field(default=None, min_length=1, max_length=255)
    pinned: bool | None = None


class ConvertTextPayload(BaseModel):
    title: str = Field(default="剪贴板文稿", min_length=1, max_length=200)
    content: str = Field(min_length=1, max_length=5_000_000)
    format: str = Field(default="html", pattern="^(html|txt|csv|json|xml|md)$")
    engine: EngineChoice = "markitdown"
    frontmatter: bool = False


class UploadOptions(BaseModel):
    engine: EngineChoice = "auto"
    page_range: str = ""
    ocr_mode: OcrModeChoice = "auto"
    extract_images: str = "true"
    use_vlm: str = "false"
    frontmatter: str = "false"
    vlm_config: str | None = None


class UploadTooLarge(MultiPartException):
    pass


class LimitedMultipartParser(MultiPartParser):
    def __init__(self, request: Request, max_size: int) -> None:
        super().__init__(request.headers, request.stream(), max_files=1, max_fields=16)
        self.max_size = max_size
        self.file_size = 0

    def on_part_data(self, data: bytes, start: int, end: int) -> None:
        if self._current_part.file is not None:
            self.file_size += end - start
            if self.file_size > self.max_size:
                raise UploadTooLarge("File exceeds upload limit")
        super().on_part_data(data, start, end)


class ConvertUrlPayload(BaseModel):
    url: str = Field(min_length=4, max_length=2048)
    engine: EngineChoice = "auto"
    page_range: str = ""
    ocr_mode: OcrModeChoice = "auto"
    extract_images: bool = True
    use_vlm: bool = False
    frontmatter: bool = False
    vlm_config: VlmPayload | None = None


class BatchDeletePayload(BaseModel):
    task_ids: list[str] = Field(min_length=1, max_length=500)


class AnalyzeAssetPayload(BaseModel):
    vlm_config: VlmPayload | None = None
    prompt: str | None = None


class ExportVaultPayload(BaseModel):
    vault_path: str = Field(min_length=1, max_length=1024)
    subfolder: str = Field(default="MarkItDown", max_length=256)
    include_frontmatter: bool = True
    markdown: str | None = Field(default=None, max_length=10_000_000)


def conversion_user(request: Request, user: CurrentUser):
    settings = get_settings(request)
    if settings.rate_limit_enabled:
        subject = user["id"] if settings.enterprise else (client_ip(request) or "unknown")
        request.app.state.limiter.check("convert", subject, settings.rate_limit_convert_per_min)
    return user


ConversionUser = Annotated[dict, Depends(conversion_user)]


def _create_task(manager: TaskManager, request: Request, owner_id: str, **kwargs) -> dict:
    return manager.create_task(owner_id=owner_id, enforce_quotas=get_settings(request).enterprise,
                               ip=client_ip(request), **kwargs)


def _missing_task(manager: TaskManager, task_id: str, owner_id: str, own_detail: str = "Task not found") -> NoReturn:
    if own_detail != "Task not found" and manager.get_task(task_id, include_markdown=False, owner_id=owner_id):
        raise HTTPException(404, detail=own_detail)
    raise HTTPException(404, detail="Task not found")


def _parse_bool_form(val: str | bool | None, default: bool) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    return val.strip().lower() in ("1", "true", "yes", "on")


def _parse_vlm_json(raw: str | None, settings: Settings, db: Database) -> VlmConfig:
    try:
        parsed = json.loads(raw) if raw else None
    except ValueError:
        parsed = None
    return VlmConfig.from_dict_or_env(parsed if isinstance(parsed, dict) else None, settings=settings, db=db)


@router.get("/api/health")
def health(request: Request, manager: Tasks) -> dict:
    settings = get_settings(request)
    env_vlm = VlmConfig.from_dict_or_env(settings=settings)
    local_token = bool(settings.api_token.get_secret_value().strip())
    features = ["assets", "vlm", "url", "sse", "office_preview", "cancel", "auth", "multi_tenant", "rate_limit", "ssrf_guard"]
    bootstrap_needed = False
    allow_registration = settings.allow_registration
    vlm_configured = env_vlm.is_ready()
    if settings.enterprise:
        features.extend(("api_keys", "shares", "admin"))
        with manager.db.connect() as conn:
            bootstrap_needed = conn.execute(
                "SELECT 1 FROM users WHERE is_active = 1 AND id != ? LIMIT 1", (LOCAL_USER_ID,)
            ).fetchone() is None
            allow_registration = registration_settings(conn, settings)["allow_registration"]
            managed = Database.read_settings(conn, settings.signing_key(), MANAGED_VLM_STATUS_KEYS)
            vlm_configured = vlm_configured or managed_vlm_configured(managed)
    else:
        features.append("vault_export")
    return {
        "status": "ok",
        "version": APP_VERSION,
        "deployment_mode": settings.deployment_mode,
        "auth_mode": "jwt" if settings.enterprise else ("token" if local_token else "none"),
        "auth_required": settings.enterprise or local_token,
        "allow_registration": allow_registration,
        "bootstrap_admin_needed": bootstrap_needed,
        "engines": check_engines(),
        "max_upload_mb": settings.max_upload_mb,
        "allowed_extensions": sorted(ALLOWED_EXTENSIONS),
        "vlm_configured": vlm_configured,
        "features": features,
    }


@router.get("/api/health/live")
async def health_live() -> dict:
    return {"status": "alive", "version": APP_VERSION}


@router.get("/api/health/ready")
def health_ready(request: Request) -> JSONResponse:
    settings = get_settings(request)
    checks = {"database": "ok", "storage": "ok"}
    try:
        # Read the schema so SQLite checks the existing file without creating one.
        with closing(sqlite3.connect(f"{settings.db_path.as_uri()}?mode=ro", uri=True)) as conn:
            conn.execute("SELECT 1 FROM sqlite_schema LIMIT 1").fetchone()
    except (sqlite3.Error, ValueError) as exc:
        checks["database"] = str(exc)
    except (OSError, RuntimeError):
        checks["database"] = "Unable to resolve database path"
    try:
        with NamedTemporaryFile(dir=settings.data_dir, prefix=".ready-"):
            pass
    except OSError as exc:
        checks["storage"] = exc.strerror or type(exc).__name__
    ready = all(result == "ok" for result in checks.values())
    return JSONResponse(
        {"status": "ready" if ready else "not_ready", "version": APP_VERSION, "checks": checks},
        status_code=200 if ready else 503,
    )


@router.post("/api/vlm/test")
def test_vlm_endpoint(payload: VlmPayload, request: Request, user: CurrentUser, manager: Tasks) -> dict:
    settings = get_settings(request)
    if settings.rate_limit_enabled:
        request.app.state.limiter.check("vlm", user["id"], settings.rate_limit_convert_per_min)
    cfg = VlmConfig.from_dict_or_env(payload.model_dump(exclude_unset=True), settings=settings, db=manager.db)
    try:
        return test_vlm_connection(cfg)
    except HTTPException:
        raise
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=400, detail="VLM 连接测试失败：无法连接到模型服务") from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"VLM 连接测试失败: {exc}") from exc


@router.post(
    "/api/convert", status_code=202,
    openapi_extra={"requestBody": {"required": True, "content": {"multipart/form-data": {"schema": {
        **UploadOptions.model_json_schema(),
        "properties": {**UploadOptions.model_json_schema()["properties"], "file": {"type": "string", "format": "binary"}},
        "required": ["file"],
    }}}}},
)
async def create_conversion(request: Request, user: ConversionUser, manager: Tasks) -> dict:
    settings = get_settings(request)
    if request.headers.get("content-type", "").split(";", 1)[0].strip().lower() != "multipart/form-data":
        raise RequestValidationError([{"type": "missing", "loc": ("body", "file"), "msg": "Field required"}])
    try:
        form = await LimitedMultipartParser(request, settings.max_upload_mb * 1024**2).parse()
    except UploadTooLarge as exc:
        raise HTTPException(413, detail=f"File exceeds {settings.max_upload_mb} MB limit") from exc
    except MultiPartException as exc:
        raise HTTPException(400, detail=exc.message) from exc
    try:
        file = form.get("file")
        if not isinstance(file, UploadFile):
            raise RequestValidationError([{"type": "missing", "loc": ("body", "file"), "msg": "Field required"}])
        try:
            fields = UploadOptions.model_validate(form)
        except ValidationError as exc:
            raise RequestValidationError([dict(error, loc=("body", *error["loc"])) for error in exc.errors()]) from exc
        filename = Path(file.filename or "document.bin").name
        suffix = Path(filename).suffix.lower()
        if suffix not in ALLOWED_EXTENSIONS:
            raise HTTPException(415, detail=f"Unsupported file type: {suffix or 'unknown'}")
        if not file.size:
            raise HTTPException(400, detail="Uploaded file is empty")

        opts = ConversionOptions(
            page_range=fields.page_range.strip(), ocr_mode=fields.ocr_mode,
            extract_images=_parse_bool_form(fields.extract_images, True),
            use_vlm=_parse_bool_form(fields.use_vlm, False), frontmatter=_parse_bool_form(fields.frontmatter, False),
            vlm=_parse_vlm_json(fields.vlm_config, settings, manager.db),
        )
        if opts.use_vlm:
            await run_in_threadpool(validate_vlm_target, opts.vlm)
        with TemporaryDirectory(dir=manager.data_dir, prefix=".upload-") as temp_dir:
            staged = Path(temp_dir) / "source"
            with staged.open("wb") as destination:
                while chunk := await file.read(1024 * 1024):
                    await run_in_threadpool(destination.write, chunk)
            return await run_in_threadpool(_create_task, manager, request, user["id"], filename=filename,
                                           content=staged, engine=fields.engine, options=opts)
    finally:
        await form.close()


@router.post("/api/convert-text", status_code=202)
def create_text_conversion(payload: ConvertTextPayload, request: Request, user: ConversionUser, manager: Tasks) -> dict:
    raw = payload.content.strip()
    if not raw:
        raise HTTPException(status_code=400, detail="Content is empty")
    safe_stem = Path(payload.title.strip()).stem or "snippet"
    ext = f".{payload.format.lower()}"
    if payload.format == "html" and "<html" not in raw.lower():
        wrapped = (
            f"<!doctype html><html><head><meta charset='utf-8'><title>{safe_stem}</title>"
            f"</head><body>{raw}</body></html>"
        )
        content_bytes = wrapped.encode("utf-8")
    else:
        content_bytes = raw.encode("utf-8")
    opts = ConversionOptions(extract_images=False, frontmatter=payload.frontmatter)
    return _create_task(manager, request, user["id"],
        filename=f"{safe_stem}{ext}",
        content=content_bytes,
        engine=payload.engine,
        options=opts,
    )


def _derive_url_filename(url: str, content_type: str, content_disposition: str, body: bytes) -> str:
    # 1. Try Content-Disposition header
    if content_disposition:
        m = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";]+)"?', content_disposition, re.IGNORECASE)
        if m:
            candidate = Path(unquote(m.group(1)).strip()).name
            if Path(candidate).suffix.lower() in ALLOWED_EXTENSIONS:
                return candidate

    parsed = urlparse(url)
    url_name = Path(unquote(parsed.path)).name
    ct_base = content_type.split(";")[0].strip().lower()
    ext = Path(url_name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        ext = CONTENT_TYPE_EXT_MAP.get(ct_base, ".html")

    # 2. If HTML, try extracting <title> for readable filename
    stem = Path(url_name).stem if url_name and url_name not in ("/", "") else ""
    if ext == ".html":
        try:
            head_text = body[:16384].decode("utf-8", errors="ignore")
            tm = re.search(r"<title[^>]*>(.*?)</title>", head_text, re.IGNORECASE | re.DOTALL)
            if tm:
                title_clean = re.sub(r"\s+", " ", tm.group(1)).strip()
                title_clean = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", title_clean)[:80].strip(" .")
                if title_clean:
                    stem = title_clean
        except Exception:
            pass

    if not stem:
        stem = (parsed.netloc or "webpage").replace(":", "_")
    return f"{stem}{ext}"


async def _download_url(raw_url: str, staged: Path, settings: Settings) -> tuple[str, str, str]:
    current = raw_url
    limit = settings.max_upload_mb * 1024**2
    headers = {"User-Agent": "MarkItDown-Desktop/4.0", "Accept-Encoding": "identity"}
    try:
        for hop in range(MAX_REDIRECTS + 1):
            url, ip = await run_in_threadpool(validate_target, current, settings)
            async with httpx.AsyncClient(follow_redirects=False, timeout=30.0,
                                         trust_env=not settings.guard_remote_urls) as client:
                async with client.stream("GET", **target_request(url, ip, headers)) as resp:
                    location = resp.headers.get("location")
                    if resp.status_code in REDIRECT_STATUSES and location:
                        if hop == MAX_REDIRECTS:
                            raise HTTPException(400, detail="远程 URL 重定向次数过多")
                        current = urljoin(str(url), location)
                        continue
                    resp.raise_for_status()
                    encoding = resp.headers.get("content-encoding", "identity").strip().lower()
                    if encoding != "identity" and settings.enterprise:
                        raise HTTPException(502, detail="远程服务器未返回请求的未压缩内容")
                    total = 0
                    chunks = resp.aiter_raw if encoding == "identity" else resp.aiter_bytes
                    with staged.open("wb") as destination:
                        async for chunk in chunks(chunk_size=256 * 1024):
                            total += len(chunk)
                            if total > limit:
                                raise HTTPException(413, detail=f"远程资源超过 {settings.max_upload_mb} MB 上限")
                            await run_in_threadpool(destination.write, chunk)
                    if not total:
                        raise HTTPException(400, detail="远程 URL 返回内容为空")
                    return str(url), resp.headers.get("content-type", ""), resp.headers.get("content-disposition", "")
    except httpx.HTTPStatusError as exc:
        raise HTTPException(502, detail=f"抓取远程 URL 失败：HTTP {exc.response.status_code}") from exc
    except httpx.HTTPError as exc:
        raise HTTPException(502, detail="抓取远程 URL 失败：无法读取远程资源") from exc
    raise AssertionError("Redirection loop must terminate")


@router.post("/api/convert-url", status_code=202)
async def create_url_conversion(payload: ConvertUrlPayload, request: Request, user: ConversionUser, manager: Tasks) -> dict:
    settings = get_settings(request)
    raw_vlm = payload.vlm_config.model_dump(exclude_unset=True) if payload.vlm_config else None
    cfg = VlmConfig.from_dict_or_env(raw_vlm, settings=settings, db=manager.db)
    opts = ConversionOptions(
        page_range=payload.page_range.strip(),
        ocr_mode=payload.ocr_mode,
        extract_images=payload.extract_images,
        use_vlm=payload.use_vlm,
        frontmatter=payload.frontmatter,
        vlm=cfg,
    )
    if opts.use_vlm:
        await run_in_threadpool(validate_vlm_target, opts.vlm)
    raw_url = payload.url.strip()
    with TemporaryDirectory(dir=manager.data_dir, prefix=".download-") as temp_dir:
        staged = Path(temp_dir) / "source"
        url, content_type, content_disposition = await _download_url(raw_url, staged, settings)
        with staged.open("rb") as source:
            filename = _derive_url_filename(url, content_type, content_disposition, source.read(16384))
        return await run_in_threadpool(_create_task, manager, request, user["id"], filename=filename,
                                       content=staged, engine=payload.engine, options=opts, source_url=raw_url)


@router.post("/api/tasks/batch-delete")
def batch_delete_tasks(payload: BatchDeletePayload, request: Request, user: CurrentUser, manager: Tasks) -> dict:
    deleted: list[str] = []
    for tid in payload.task_ids:
        if manager.delete_task(tid, owner_id=user["id"], ip=client_ip(request)):
            deleted.append(tid)
    with manager.db.connect(write=True) as conn:
        manager.db.audit(conn, "task.batch_delete", 200, user_id=user["id"], ip=client_ip(request), resource_type="task")
    return {"deleted": deleted}


@router.get("/api/tasks")
def list_tasks(
    user: CurrentUser, manager: Tasks, q: str | None = Query(default=None), status: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500), offset: int = Query(default=0, ge=0),
) -> dict:
    tasks, total = manager.list_task_page(limit=limit, offset=offset, q=q, status=status, owner_id=user["id"])
    return {"tasks": tasks, "total": total}


@router.get("/api/tasks/events")
async def stream_task_events(request: Request, user: StreamUser, manager: Tasks) -> StreamingResponse:

    async def _event_generator():
        sub_queue = manager.subscribe(user["id"])
        loop = asyncio.get_running_loop()
        next_ping = loop.time() + 15
        try:
            yield f"data: {json.dumps({'type': 'connected'}, ensure_ascii=False)}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    event = sub_queue.get_nowait()
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
                except queue.Empty:
                    if loop.time() >= next_ping:
                        yield ": keep-alive\n\n"
                        next_ping = loop.time() + 15
                    await asyncio.sleep(0.15)
        finally:
            manager.unsubscribe(sub_queue)

    return StreamingResponse(
        _event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/api/tasks/export-zip")
def export_tasks_zip(user: CurrentUser, manager: Tasks, ids: str | None = Query(default=None)) -> Response:
    task_ids = [item.strip() for item in ids.split(",") if item.strip()] if ids else None
    payload = manager.build_export_zip(task_ids=task_ids, owner_id=user["id"])
    if payload is None:
        raise HTTPException(status_code=404, detail="No completed tasks available for export")
    return Response(
        content=payload,
        media_type="application/zip",
        headers={"Content-Disposition": 'attachment; filename="markitdown-export.zip"'},
    )


@router.get("/api/tasks/{task_id}")
def get_task(task_id: str, user: CurrentUser, manager: Tasks) -> dict:
    task = manager.get_task(task_id, include_markdown=True, owner_id=user["id"])
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@router.put("/api/tasks/{task_id}/markdown")
def update_task_markdown(
    task_id: str,
    payload: UpdateMarkdownPayload,
    request: Request,
    user: CurrentUser,
    manager: Tasks,
) -> dict:
    updated = manager.update_markdown(
        task_id,
        payload.markdown,
        owner_id=user["id"],
        enforce_quotas=get_settings(request).enterprise,
    )
    if updated is None:
        _missing_task(manager, task_id, user["id"], "Completed task not found")
    return updated


@router.post("/api/tasks/{task_id}/retry", status_code=202)
def retry_task(task_id: str, request: Request, user: CurrentUser, manager: Tasks, payload: RetryPayload | None = None) -> dict:
    settings = get_settings(request)
    engine = payload.engine if payload else None
    opts: ConversionOptions | None = None
    if payload and any(
        v is not None
        for v in (
            payload.page_range,
            payload.ocr_mode,
            payload.extract_images,
            payload.use_vlm,
            payload.frontmatter,
            payload.vlm_config,
        )
    ):
        vlm_cfg = VlmConfig.from_dict_or_env(
            payload.vlm_config.model_dump(exclude_unset=True) if payload.vlm_config else None,
            settings=settings, db=manager.db,
        )
        opts = ConversionOptions(
            page_range=(payload.page_range or "").strip(),
            ocr_mode=payload.ocr_mode or "auto",
            extract_images=True if payload.extract_images is None else payload.extract_images,
            use_vlm=False if payload.use_vlm is None else payload.use_vlm,
            frontmatter=False if payload.frontmatter is None else payload.frontmatter,
            vlm=vlm_cfg,
        )
    retried = manager.retry_task(task_id, engine=engine, options=opts, owner_id=user["id"], settings=settings)
    if retried is None:
        _missing_task(manager, task_id, user["id"], "Task or source file not found")
    return retried


@router.post("/api/tasks/{task_id}/cancel")
def cancel_task(task_id: str, user: CurrentUser, manager: Tasks) -> dict:
    cancelled = manager.cancel_task(task_id, owner_id=user["id"])
    if cancelled is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return cancelled


@router.get("/api/tasks/{task_id}/download")
def download_task(task_id: str, user: CurrentUser, manager: Tasks) -> FileResponse:
    found = manager.get_result_file(task_id, owner_id=user["id"])
    if found is None:
        _missing_task(manager, task_id, user["id"], "Converted file not ready or not found")
    path, download_name = found
    return FileResponse(path=path, media_type="text/markdown; charset=utf-8", filename=download_name)


@router.get("/api/tasks/{task_id}/source")
def get_task_source(task_id: str, user: StreamUser, manager: Tasks) -> FileResponse:
    found = manager.get_source_file(task_id, owner_id=user["id"])
    if found is None:
        _missing_task(manager, task_id, user["id"], "Source file not found")
    path, original_name = found
    mime_type, _ = mimetypes.guess_type(original_name)
    return FileResponse(
        path=path,
        media_type=mime_type or "application/octet-stream",
        content_disposition_type="inline",
        headers=inline_headers(mime_type),
    )


@router.get("/api/tasks/{task_id}/source-preview")
def get_task_source_preview(task_id: str, user: CurrentUser, manager: Tasks) -> dict:
    found = manager.get_source_file(task_id, owner_id=user["id"])
    if found is None:
        _missing_task(manager, task_id, user["id"], "Source file not found")
    path, original_name = found
    try:
        return build_source_preview(path, original_name)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"生成原文件预览失败: {exc}") from exc


@router.get("/api/tasks/{task_id}/assets/{filename}")
def get_task_asset(task_id: str, filename: str, user: StreamUser, manager: Tasks) -> FileResponse:
    asset_path = manager.get_asset_file(task_id, filename, owner_id=user["id"])
    if asset_path is None:
        _missing_task(manager, task_id, user["id"], "Asset not found")
    mime_type, _ = mimetypes.guess_type(asset_path.name)
    return FileResponse(
        path=asset_path,
        media_type=mime_type or "application/octet-stream",
        content_disposition_type="inline",
        headers=inline_headers(mime_type),
    )


@router.post("/api/tasks/{task_id}/assets/{filename}/analyze")
def analyze_task_asset(task_id: str, filename: str, request: Request, user: CurrentUser, manager: Tasks,
                       payload: AnalyzeAssetPayload | None = None) -> dict:
    settings = get_settings(request)
    if settings.rate_limit_enabled:
        request.app.state.limiter.check("vlm", user["id"], settings.rate_limit_convert_per_min)
    asset_path = manager.get_asset_file(task_id, filename, owner_id=user["id"])
    if asset_path is None:
        _missing_task(manager, task_id, user["id"], "Asset not found")
    raw_cfg = payload.vlm_config.model_dump(exclude_unset=True) if (payload and payload.vlm_config) else None
    cfg = VlmConfig.from_dict_or_env(raw_cfg, settings=settings, db=manager.db)
    if not cfg.base_url or not cfg.model:
        raise HTTPException(status_code=400, detail="请先在设置中配置 VLM Base URL 和模型名称")
    try:
        description = describe_image(asset_path, cfg, custom_prompt=payload.prompt if payload else None)
    except HTTPException:
        raise
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="VLM 视觉解读失败：无法连接到模型服务") from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"VLM 视觉解读失败: {exc}") from exc
    return {"filename": asset_path.name, "model": cfg.model, "description": description}


def _vault_user(request: Request):
    if get_settings(request).enterprise:
        raise HTTPException(403, detail="多用户企业模式已禁用服务器本地路径写入，请使用导出 ZIP 或 Markdown")
    return current_user(request)


@router.post("/api/tasks/{task_id}/export-to-vault")
def export_task_to_vault(task_id: str, payload: ExportVaultPayload, user: Annotated[dict, Depends(_vault_user)],
                         manager: Tasks) -> dict:
    try:
        return manager.export_to_vault(
            task_id,
            payload.vault_path,
            subfolder=payload.subfolder,
            include_frontmatter=payload.include_frontmatter,
            markdown_override=payload.markdown,
            owner_id=user["id"],
        )
    except FileNotFoundError as exc:
        _missing_task(manager, task_id, user["id"], str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"写入知识库目录失败: {exc}") from exc


@router.patch("/api/tasks/{task_id}")
def update_task_meta(task_id: str, payload: RenamePayload, user: CurrentUser, manager: Tasks) -> dict:
    name: str | None = None
    if payload.filename is not None:
        name = Path(payload.filename.strip()).name
        if not name:
            if manager.get_task(task_id, include_markdown=False, owner_id=user["id"]) is None:
                _missing_task(manager, task_id, user["id"])
            raise HTTPException(status_code=400, detail="Invalid filename")
    updated = manager.update_task_meta(task_id, filename=name, pinned=payload.pinned, owner_id=user["id"])
    if updated is None:
        raise HTTPException(status_code=404, detail="Task not found")
    return updated


@router.delete("/api/tasks/{task_id}")
def delete_task(task_id: str, request: Request, user: CurrentUser, manager: Tasks) -> dict:
    if not manager.delete_task(task_id, owner_id=user["id"], ip=client_ip(request)):
        raise HTTPException(status_code=404, detail="Task not found")
    return {"deleted": task_id}


class RequestIdMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        supplied = Headers(scope=scope).get("x-request-id", "")
        request_id = supplied if REQUEST_ID_PATTERN.fullmatch(supplied) else secrets.token_hex(16)
        token = request_id_context.set(request_id)

        async def send_with_request_id(message):
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["X-Request-ID"] = request_id
            await send(message)

        try:
            await self.app(scope, receive, send_with_request_id)
        finally:
            request_id_context.reset(token)


class RequestIdFastAPI(FastAPI):
    def build_middleware_stack(self) -> ASGIApp:
        # Trace error responses sent by Starlette's outer server error handler too.
        return RequestIdMiddleware(super().build_middleware_stack())


class JsonLogFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        message = record.getMessage()
        if record.exc_info:
            message += "\n" + self.formatException(record.exc_info)
        return json.dumps({
            "ts": datetime.fromtimestamp(record.created, UTC).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "message": message,
            "request_id": request_id_context.get(),
        }, ensure_ascii=False)


def _configure_logging(settings: Settings) -> None:
    formatter = (JsonLogFormatter() if settings.log_format == "json"
                 else logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    level = settings.log_level.strip().upper()
    logging.basicConfig()
    for name in ("", "uvicorn", "uvicorn.error", "uvicorn.access", "uvicorn.asgi"):
        logger = logging.getLogger(name)
        logger.setLevel(level)
        for handler in logger.handlers:
            handler.setFormatter(formatter)
    logging.getLogger("uvicorn.access").addFilter(credential_query_filter)


def _cleanup_staging(data_dir: Path) -> None:
    try:
        entries = list(data_dir.resolve().iterdir())
    except (OSError, RuntimeError):
        return
    for entry in entries:
        if entry.name.startswith((".upload-", ".download-")):
            try:
                if entry.resolve() == entry and entry.is_dir():
                    shutil.rmtree(entry, ignore_errors=True)
            except (OSError, RuntimeError):
                pass


def _spa_file(root: Path, route_path: str) -> Path | None:
    try:
        requested = (root / route_path.lstrip("/")).resolve()
        if not requested.is_relative_to(root):
            return None
        if requested.is_file():
            return requested
        index = (root / "index.html").resolve()
        if index.is_relative_to(root) and index.is_file():
            return index
    except (OSError, RuntimeError, ValueError):
        pass
    return None


def _mount_spa(application: FastAPI, directory: str) -> None:
    if not directory:
        return
    try:
        root = Path(directory).resolve()
    except (OSError, RuntimeError, ValueError):
        return
    if _spa_file(root, "index.html") is None:
        return

    not_found = application.router.default

    async def serve_spa(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and scope["method"] == "GET":
            path = get_route_path(scope)
            if path not in {"/api", "/docs", "/redoc", "/openapi.json"} and not path.startswith("/api/"):
                file = await run_in_threadpool(_spa_file, root, path)
                if file is not None:
                    await FileResponse(file)(scope, receive, send)
                    return
        await not_found(scope, receive, send)

    # Use the router fallback so existing routes, redirects and method errors keep priority.
    application.router.default = serve_spa


def create_app(settings: Settings | None = None) -> FastAPI:
    initial_config = settings or Settings()
    # Uvicorn installs its CLI handlers before importing the application.
    if logging.getLogger("uvicorn").handlers:
        _configure_logging(initial_config)
    runtimes: dict[tuple[Path, Path], TaskManager] = {}
    runtime_lock = threading.Lock()

    def get_runtime(config: Settings) -> TaskManager:
        layout = (config.data_dir.resolve(), config.db_path)
        with runtime_lock:
            manager = runtimes.get(layout)
            if manager is None:
                config.signing_key()
                db = Database(layout[1])
                bootstrap_admin(db, config)
                manager = TaskManager(layout[0], max_workers=config.max_workers, db=db, settings=config)
                runtimes[layout] = manager
            else:
                bootstrap_admin(manager.db, config)
            return manager

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        config = settings or Settings()
        _configure_logging(config)
        config.signing_key()
        await run_in_threadpool(_cleanup_staging, config.data_dir)
        await run_in_threadpool(get_runtime, config)
        try:
            yield
        finally:
            with runtime_lock:
                managers = list(runtimes.values())
                runtimes.clear()
            for manager in managers:
                await run_in_threadpool(manager.close)

    application = RequestIdFastAPI(title="MarkItDown Multi-Platform Converter API", version=APP_VERSION, lifespan=lifespan)
    application.state.settings = settings
    application.state.get_runtime = get_runtime
    application.state.limiter = SlidingWindowLimiter()
    origins = [origin.strip() for origin in initial_config.cors_origins.split(",") if origin.strip()]
    application.add_middleware(CORSMiddleware, allow_origins=origins, allow_credentials=False,
                               allow_methods=["*"], allow_headers=["*"])
    application.add_middleware(SecurityHeadersMiddleware)

    @application.middleware("http")
    async def limit_json_body_size(request: Request, call_next):
        ct = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if ct != "multipart/form-data":
            max_non_upload_bytes = 12 * 1024 * 1024
            raw_len = request.headers.get("content-length")
            if raw_len and raw_len.isdigit() and int(raw_len) > max_non_upload_bytes:
                return JSONResponse({"detail": "Request body too large"}, status_code=413, headers=SECURITY_HEADERS)
        return await call_next(request)

    @application.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [{key: value for key, value in error.items() if key not in {"input", "ctx"}} for error in exc.errors()]
        return JSONResponse({"detail": errors}, status_code=422)

    @application.exception_handler(TaskQuotaError)
    async def task_quota_error(_request: Request, exc: TaskQuotaError) -> JSONResponse:
        return JSONResponse({"detail": str(exc)}, status_code=exc.status_code)

    @application.exception_handler(500)
    async def server_error(_request: Request, _exc: Exception) -> Response:
        return Response("Internal Server Error", status_code=500, headers=SECURITY_HEADERS, media_type="text/plain")

    application.include_router(auth_router)
    application.include_router(admin_router)
    application.include_router(shares_router)
    application.include_router(router)
    _mount_spa(application, initial_config.serve_static_dir)
    return application


app = create_app()

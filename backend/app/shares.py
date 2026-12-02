from __future__ import annotations

import json
import mimetypes
import re
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.auth import CurrentUser, _load_user, get_database, get_settings
from app.db import Database, now_iso
from app.security import client_ip, inline_headers
from app.tasks import TaskManager, Tasks

INVALID_SHARE = "分享链接不存在或已失效"


def share_access(request: Request, response: Response) -> None:
    if not get_settings(request).enterprise:
        raise HTTPException(404, detail="Not Found")
    response.headers["Cache-Control"] = "private, no-store"


router = APIRouter(prefix="/api", tags=["shares"], dependencies=[Depends(share_access)])


class SharePayload(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    expires_in_hours: int | None = Field(default=None, ge=1, le=8760)
    allow_download: bool = True


def _owned_task(conn: sqlite3.Connection, task_id: str, owner_id: str) -> sqlite3.Row:
    task = conn.execute("SELECT filename, status FROM tasks WHERE task_id = ? AND owner_id = ?",
                        (task_id, owner_id)).fetchone()
    if task is None:
        raise HTTPException(404, detail="Task not found")
    return task


def _share_public(row: sqlite3.Row, filename: str, status: str, timestamp: str) -> dict:
    public = {key: row[key] for key in (
        "id", "task_id", "token", "title", "expires_at", "revoked_at", "view_count", "created_at",
    )}
    public["filename"] = filename
    public["allow_download"] = bool(row["allow_download"])
    public["is_active"] = (status == "completed" and row["revoked_at"] is None
                           and (row["expires_at"] is None or row["expires_at"] > timestamp))
    return public


@router.post("/tasks/{task_id}/shares", status_code=201)
def create_share(task_id: str, request: Request, user: CurrentUser, payload: SharePayload | None = None) -> dict:
    payload = payload or SharePayload()
    share_id = f"shr_{secrets.token_hex(6)}"
    with get_database(request).connect(write=True) as conn:
        task = _owned_task(conn, task_id, user["id"])
        if task["status"] != "completed":
            raise HTTPException(400, detail="仅已完成的文档支持创建分享链接")
        now = datetime.now(timezone.utc)
        timestamp = now.isoformat()
        expires = None if payload.expires_in_hours is None else (now + timedelta(hours=payload.expires_in_hours)).isoformat()
        row = conn.execute(
            """INSERT INTO share_links (id, task_id, owner_id, token, title, allow_download, expires_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *""",
            (share_id, task_id, user["id"], secrets.token_urlsafe(32), payload.title or task["filename"][:120],
             payload.allow_download, expires, timestamp),
        ).fetchone()
        Database.audit(conn, "share.create", 201, user_id=user["id"], ip=client_ip(request),
                       resource_type="share", resource_id=share_id)
        return {"share": _share_public(row, task["filename"], task["status"], timestamp)}


@router.get("/tasks/{task_id}/shares")
def task_shares(task_id: str, request: Request, user: CurrentUser) -> dict:
    timestamp = now_iso()
    with get_database(request).connect() as conn:
        conn.execute("BEGIN")
        task = _owned_task(conn, task_id, user["id"])
        rows = conn.execute(
            """SELECT * FROM share_links WHERE task_id = ? AND owner_id = ? ORDER BY created_at DESC, id DESC""",
            (task_id, user["id"]),
        )
        return {"shares": [_share_public(row, task["filename"], task["status"], timestamp) for row in rows]}


@router.get("/shares")
def list_shares(request: Request, user: CurrentUser) -> dict:
    timestamp = now_iso()
    with get_database(request).connect() as conn:
        rows = conn.execute(
            """SELECT s.*, t.filename, t.status FROM share_links s
               JOIN tasks t ON t.task_id = s.task_id AND t.owner_id = s.owner_id
               WHERE s.owner_id = ? ORDER BY s.created_at DESC, s.id DESC""",
            (user["id"],),
        )
        return {"shares": [_share_public(row, row["filename"], row["status"], timestamp) for row in rows]}


@router.delete("/shares/{share_id}")
def revoke_share(share_id: str, request: Request, user: CurrentUser) -> dict:
    with get_database(request).connect(write=True) as conn:
        actor = _load_user(conn, user["id"])
        row = conn.execute("SELECT owner_id, revoked_at FROM share_links WHERE id = ?", (share_id,)).fetchone()
        if (row is None or actor is None or not actor["is_active"]
                or (row["owner_id"] != actor["id"] and actor["role"] != "admin")):
            raise HTTPException(404, detail=INVALID_SHARE)
        if row["revoked_at"] is None:
            conn.execute("UPDATE share_links SET revoked_at = ? WHERE id = ?", (now_iso(), share_id))
            Database.audit(conn, "share.revoke", 200, user_id=user["id"], ip=client_ip(request),
                           resource_type="share", resource_id=share_id)
    return {"revoked": share_id}


def public_share_rate_limit(request: Request) -> None:
    settings = get_settings(request)
    if settings.rate_limit_enabled:
        request.app.state.limiter.check(
            "public_share",
            client_ip(request) or "unknown",
            max(60, settings.rate_limit_convert_per_min * 2),
        )


def public_share_asset_rate_limit(token: str, request: Request) -> None:
    settings = get_settings(request)
    if settings.rate_limit_enabled:
        subject = f"{client_ip(request) or 'unknown'}:{token[:16]}"
        request.app.state.limiter.check(
            "public_share_asset",
            subject,
            max(180, settings.rate_limit_convert_per_min * 6),
        )


def _valid_share(conn: sqlite3.Connection, token: str) -> sqlite3.Row:
    share = conn.execute(
        """SELECT s.*, t.filename, t.engine_used, t.assets_json, t.source_url, u.display_name AS owner_display_name
           FROM share_links s JOIN tasks t ON t.task_id = s.task_id AND t.owner_id = s.owner_id
           JOIN users u ON u.id = s.owner_id
           WHERE s.token = ? AND t.status = 'completed' AND s.revoked_at IS NULL AND u.is_active = 1
             AND (s.expires_at IS NULL OR s.expires_at > ?)""",
        (token, now_iso()),
    ).fetchone()
    if share is None:
        raise HTTPException(404, detail=INVALID_SHARE)
    return share


def _shared_markdown(manager: TaskManager, share: sqlite3.Row) -> tuple[str, str]:
    result = manager.read_result(share["task_id"], owner_id=share["owner_id"])
    if result is None:
        raise HTTPException(404, detail=INVALID_SHARE)
    markdown, filename = result
    if share["source_url"] and markdown.startswith("---\n"):
        header, separator, body = markdown.partition("\n---\n")
        if separator:
            source = share["source_url"].replace('"', '\\"')
            header = "\n".join(line for line in header.split("\n") if line != f'source: "{source}"')
            markdown = header + separator + body
    return markdown, filename


@router.get("/shares/{token}", dependencies=[Depends(public_share_rate_limit)])
def public_share(token: str, manager: Tasks) -> dict:
    with manager.db.connect() as conn:
        share = _valid_share(conn, token)
    markdown, _ = _shared_markdown(manager, share)
    with manager.db.connect(write=True) as conn:
        share = _valid_share(conn, token)
        view_count = conn.execute("UPDATE share_links SET view_count = view_count + 1 WHERE id = ? RETURNING view_count",
                                  (share["id"],)).fetchone()[0]
    public = {key: share[key] for key in (
        "id", "title", "filename", "engine_used", "created_at", "expires_at", "owner_display_name",
    )}
    return {"share": {**public, "allow_download": bool(share["allow_download"]), "view_count": view_count,
                      "assets": json.loads(share["assets_json"])}, "markdown": markdown}


@router.get("/shares/{token}/assets/{filename}", dependencies=[Depends(public_share_asset_rate_limit)])
def public_asset(token: str, filename: str, manager: Tasks) -> FileResponse:
    with manager.db.connect() as conn:
        share = _valid_share(conn, token)
    if (not filename or filename.endswith((".", " ")) or re.search(r'[<>:"/\\|?*\x00-\x1f]', filename)
            or filename not in json.loads(share["assets_json"])):
        raise HTTPException(404, detail="Asset not found")
    path = manager.get_asset_file(share["task_id"], filename, owner_id=share["owner_id"])
    expected_assets_dir = (manager.tasks_dir / share["task_id"] / "assets").resolve()
    if path is None or path.parent.resolve() != expected_assets_dir:
        raise HTTPException(404, detail="Asset not found")
    mime_type, _ = mimetypes.guess_type(path.name)
    return FileResponse(path, media_type=mime_type or "application/octet-stream", headers=inline_headers(mime_type))


@router.get("/shares/{token}/download", dependencies=[Depends(public_share_rate_limit)])
def public_download(token: str, manager: Tasks) -> Response:
    with manager.db.connect() as conn:
        share = _valid_share(conn, token)
    if not share["allow_download"]:
        raise HTTPException(403, detail="该分享链接未开启下载权限")
    markdown, filename = _shared_markdown(manager, share)
    headers = inline_headers("text/markdown")
    headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(filename, safe='')}"
    return Response(markdown, media_type="text/markdown", headers=headers)

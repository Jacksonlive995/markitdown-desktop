from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta, timezone
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, BeforeValidator, Field, SecretStr

from app.auth import (
    DailyTaskLimit, EnterpriseSession, NewPasswordPayload, RegisterPayload, StorageQuota,
    _load_user, _make_user, _public_user, get_database, get_settings, hash_password, registration_settings,
)
from app.converter import check_engines
from app.db import LOCAL_USER_ID, Database, now_iso
from app.security import client_ip, validate_target
from app.vlm import MANAGED_VLM_KEYS

router = APIRouter(prefix="/api/admin", tags=["admin"])
ADMIN_REQUIRED = "需要管理员权限"
LOCKOUT_ERROR = "不能停用当前账号或降级系统最后一个管理员"

Role = Literal["admin", "member"]
PageLimit = Annotated[int, Query(ge=1, le=200)]
PageOffset = Annotated[int, Query(ge=0, le=2**63 - 1)]


class CreateUserPayload(RegisterPayload):
    role: Role = "member"
    storage_quota_mb: StorageQuota | None = None
    daily_task_limit: DailyTaskLimit | None = None


class UpdateUserPayload(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=64)
    role: Role | None = None
    is_active: bool | None = None
    storage_quota_mb: StorageQuota | None = None
    daily_task_limit: DailyTaskLimit | None = None


class UpdateSettingsPayload(BaseModel):
    allow_registration: bool | None = None
    default_user_storage_quota_mb: StorageQuota | None = None
    default_user_daily_task_limit: DailyTaskLimit | None = None
    vlm_enabled: bool | None = None
    vlm_base_url: str | None = None
    vlm_model: str | None = None
    vlm_prompt: str | None = None
    vlm_api_key: SecretStr | None = None


def _check_admin(user: sqlite3.Row | None) -> None:
    if user is None or user["role"] != "admin" or not user["is_active"]:
        raise HTTPException(403, detail=ADMIN_REQUIRED)


def require_admin(user: EnterpriseSession) -> sqlite3.Row:
    _check_admin(user)
    return user


AdminUser = Annotated[sqlite3.Row, Depends(require_admin)]


def _target_user(conn: sqlite3.Connection, user_id: str) -> sqlite3.Row:
    user = _load_user(conn, user_id) if user_id != LOCAL_USER_ID else None
    if user is None:
        raise HTTPException(404, detail="User not found")
    return user


@router.get("/overview")
def overview(request: Request, _admin: AdminUser) -> dict:
    now = datetime.now(timezone.utc)
    day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    with get_database(request).connect() as conn:
        conn.execute("BEGIN")
        users = dict(conn.execute(
            """SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE is_active = 1) AS active,
                      COUNT(*) FILTER (WHERE role = 'admin') AS admins,
                      COALESCE(SUM(storage_quota_mb), 0) AS quota_mb
               FROM users WHERE id != ?""",
            (LOCAL_USER_ID,),
        ).fetchone())
        tasks = dict(conn.execute(
            """SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'completed') AS completed,
                      COUNT(*) FILTER (WHERE status = 'failed') AS failed,
                      COUNT(*) FILTER (WHERE status IN ('queued', 'processing')) AS active,
                      COUNT(*) FILTER (WHERE created_at >= ? AND created_at < ?) AS today,
                      COALESCE(SUM(file_size + markdown_length), 0) AS used_bytes
               FROM tasks WHERE owner_id != ?""",
            (day_start.isoformat(), (day_start + timedelta(days=1)).isoformat(), LOCAL_USER_ID),
        ).fetchone())
        shares = conn.execute(
            """SELECT COUNT(*) FROM share_links s JOIN tasks t ON t.task_id = s.task_id AND t.owner_id = s.owner_id
               WHERE s.owner_id != ? AND t.status = 'completed' AND s.revoked_at IS NULL
                 AND (s.expires_at IS NULL OR s.expires_at > ?)""",
            (LOCAL_USER_ID, now.isoformat()),
        ).fetchone()[0]
        api_keys = conn.execute(
            """SELECT COUNT(*) FROM api_keys k JOIN users u ON u.id = k.user_id
               WHERE u.id != ? AND u.is_active = 1 AND k.revoked_at IS NULL
                 AND (k.expires_at IS NULL OR k.expires_at > ?)""",
            (LOCAL_USER_ID, now.isoformat()),
        ).fetchone()[0]
    storage = {"used_bytes": tasks.pop("used_bytes"), "quota_bytes": users.pop("quota_mb") * 1024**2}
    return {
        "users": users, "tasks": tasks, "storage": storage,
        "shares": {"active": shares}, "api_keys": {"active": api_keys},
        "system": {"version": request.app.version, "deployment_mode": get_settings(request).deployment_mode,
                   "engines": check_engines()},
    }


@router.get("/users")
def list_users(request: Request, _admin: AdminUser, q: str = "", role: Literal["", "admin", "member"] = "",
               is_active: Annotated[bool | None, BeforeValidator(lambda value: None if value == "" else value)] = None,
               limit: PageLimit = 50, offset: PageOffset = 0) -> dict:
    clauses = ["id != ?"]
    params: list = [LOCAL_USER_ID]
    if query := q.strip():
        clauses.append("(instr(lower(username), lower(?)) OR instr(lower(email), lower(?)) "
                       "OR instr(lower(display_name), lower(?)))")
        params.extend((query, query, query))
    if role:
        clauses.append("role = ?")
        params.append(role)
    if is_active is not None:
        clauses.append("is_active = ?")
        params.append(is_active)
    where = " AND ".join(clauses)
    with get_database(request).connect() as conn:
        conn.execute("BEGIN")
        total = conn.execute(f"SELECT COUNT(*) FROM users WHERE {where}", params).fetchone()[0]
        rows = conn.execute(f"SELECT * FROM users WHERE {where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
                            (*params, limit, offset))
        return {"users": [_public_user(conn, row) for row in rows], "total": total}


@router.post("/users", status_code=201)
def create_user(payload: CreateUserPayload, request: Request, admin: AdminUser) -> dict:
    password_hash = hash_password(payload.password)
    with get_database(request).connect(write=True) as conn:
        _check_admin(_load_user(conn, admin["id"]))
        defaults = registration_settings(conn, get_settings(request))
        try:
            user_id = _make_user(
                conn, payload, password_hash, role=payload.role,
                storage_quota_mb=payload.storage_quota_mb or defaults["default_user_storage_quota_mb"],
                daily_task_limit=payload.daily_task_limit or defaults["default_user_daily_task_limit"],
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(409, detail="用户名或邮箱已被注册") from exc
        Database.audit(conn, "admin.user_create", 201, user_id=admin["id"], ip=client_ip(request),
                       resource_type="user", resource_id=user_id)
        return {"user": _public_user(conn, _load_user(conn, user_id))}


@router.patch("/users/{user_id}")
def update_user(user_id: str, payload: UpdateUserPayload, request: Request, admin: AdminUser) -> dict:
    changes = payload.model_dump(exclude_none=True)
    with get_database(request).connect(write=True) as conn:
        _check_admin(_load_user(conn, admin["id"]))
        target = _target_user(conn, user_id)
        disabling = changes.get("is_active") is False
        if disabling and user_id == admin["id"]:
            raise HTTPException(400, detail=LOCKOUT_ERROR)
        if target["role"] == "admin" and target["is_active"] and (disabling or changes.get("role") == "member"):
            remaining = conn.execute(
                "SELECT 1 FROM users WHERE role = 'admin' AND is_active = 1 AND id NOT IN (?, ?) LIMIT 1",
                (LOCAL_USER_ID, user_id),
            ).fetchone()
            if remaining is None:
                raise HTTPException(400, detail=LOCKOUT_ERROR)
        timestamp = now_iso()
        if changes:
            assignments = ", ".join(f"{key} = ?" for key in changes)
            target = conn.execute(
                f"UPDATE users SET {assignments}, updated_at = ? WHERE id = ? RETURNING *",
                (*changes.values(), timestamp, user_id),
            ).fetchone()
        if disabling:
            conn.execute("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                         (timestamp, user_id))
            conn.execute("UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                         (timestamp, user_id))
        Database.audit(conn, "admin.user_update", 200, user_id=admin["id"], ip=client_ip(request),
                       resource_type="user", resource_id=user_id)
        return {"user": _public_user(conn, target)}


@router.post("/users/{user_id}/reset-password")
def reset_password(user_id: str, payload: NewPasswordPayload, request: Request, admin: AdminUser) -> dict:
    password_hash = hash_password(payload.new_password)
    with get_database(request).connect(write=True) as conn:
        _check_admin(_load_user(conn, admin["id"]))
        _target_user(conn, user_id)
        timestamp = now_iso()
        conn.execute("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                     (password_hash, timestamp, user_id))
        conn.execute("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                     (timestamp, user_id))
        Database.audit(conn, "admin.reset_password", 200, user_id=admin["id"], ip=client_ip(request),
                       resource_type="user", resource_id=user_id)
    return {"ok": True}


@router.get("/audit-logs")
def audit_logs(request: Request, _admin: AdminUser, action: str = "", user_id: str = "",
               limit: PageLimit = 50, offset: PageOffset = 0) -> dict:
    clauses = []
    params = []
    if action:
        if action.endswith("."):
            clauses.append("l.action LIKE ?")
            params.append(f"{action}%")
        else:
            clauses.append("l.action = ?")
            params.append(action)
    if user_id:
        clauses.append("l.user_id = ?")
        params.append(user_id)
    where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
    with get_database(request).connect() as conn:
        conn.execute("BEGIN")
        total = conn.execute(f"SELECT COUNT(*) FROM audit_logs l{where}", params).fetchone()[0]
        rows = conn.execute(
            f"""SELECT l.*, u.username FROM audit_logs l LEFT JOIN users u ON u.id = l.user_id{where}
                ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?""",
            (*params, limit, offset),
        )
        return {"logs": [dict(row) for row in rows], "total": total}


def _public_settings(conn: sqlite3.Connection, request: Request) -> dict:
    settings = get_settings(request)
    stored = Database.read_settings(conn, settings.signing_key(), MANAGED_VLM_KEYS)
    secret = stored.pop("vlm_api_key", "")
    return {
        **registration_settings(conn, settings),
        "vlm_enabled": False, "vlm_base_url": "", "vlm_model": "", "vlm_prompt": "", **stored,
        "vlm_api_key_configured": bool(secret),
        "vlm_api_key_hint": "****" + (secret[-4:] if len(secret) > 4 else "") if secret else "",
    }


@router.get("/settings")
def read_settings(request: Request, _admin: AdminUser) -> dict:
    with get_database(request).connect() as conn:
        conn.execute("BEGIN")
        return {"settings": _public_settings(conn, request)}


@router.put("/settings")
def update_settings(payload: UpdateSettingsPayload, request: Request, admin: AdminUser) -> dict:
    settings = get_settings(request)
    changes = payload.model_dump(exclude_none=True, exclude={"vlm_api_key"})
    if payload.vlm_base_url is not None:
        base_url = payload.vlm_base_url.strip().rstrip("/")
        if payload.vlm_base_url.strip() and settings.guard_remote_urls:
            validate_target(base_url, settings)
        changes["vlm_base_url"] = base_url
    if payload.vlm_model is not None:
        changes["vlm_model"] = payload.vlm_model.strip()
    secret = payload.vlm_api_key.get_secret_value() if payload.vlm_api_key else ""
    with get_database(request).connect(write=True) as conn:
        _check_admin(_load_user(conn, admin["id"]))
        if secret == "__CLEAR__":
            conn.execute("DELETE FROM system_settings WHERE key = 'vlm_api_key'")
        elif secret:
            changes["vlm_api_key"] = secret
        Database.write_settings(conn, settings.signing_key(), changes, admin["id"])
        Database.audit(conn, "admin.settings_update", 200, user_id=admin["id"], ip=client_ip(request),
                       resource_type="system_settings")
        return {"settings": _public_settings(conn, request)}

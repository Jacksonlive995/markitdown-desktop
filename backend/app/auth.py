from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from typing import Annotated

import jwt
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field, ValidationError, field_validator

from app.config import Settings
from app.db import LOCAL_USER_ID, Database, now_iso
from app.security import client_ip

router = APIRouter(prefix="/api/auth", tags=["auth"])
INVALID_SESSION = "登录状态已失效，请重新登录"
INACTIVE_ACCOUNT = "账号已被停用，请联系管理员"
INVALID_CREDENTIALS = "用户名或密码错误"
INTERACTIVE_ONLY = "此操作仅允许交互式登录会话，不支持 API Key"
API_KEY_PREFIX = "mkd_live_"
DUMMY_PASSWORD_HASH = f"scrypt${secrets.token_hex(16)}${secrets.token_hex(32)}"


def get_settings(request: Request) -> Settings:
    if not hasattr(request.state, "settings"):
        request.state.settings = request.app.state.settings or Settings()
    return request.state.settings


def get_database(request: Request) -> Database:
    return request.app.state.get_runtime(get_settings(request)).db


def _scrypt(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**15, r=8, p=3, dklen=32, maxmem=64 * 1024**2)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    return f"scrypt${salt.hex()}${_scrypt(password, salt).hex()}"


def verify_password(password: str, stored: str) -> bool:
    algorithm, salt, digest = stored.split("$")
    return algorithm == "scrypt" and hmac.compare_digest(_scrypt(password, bytes.fromhex(salt)), bytes.fromhex(digest))


def _validate_password(password: str) -> str:
    if not any(char.isalpha() for char in password) or not any(char.isdecimal() for char in password):
        raise ValueError("密码必须包含至少一个字母和一个数字")
    return password


Password = Annotated[str, Field(min_length=8, max_length=128)]
StorageQuota = Annotated[int, Field(ge=1, le=1_048_576)]
DailyTaskLimit = Annotated[int, Field(ge=1, le=1_000_000)]


class RegisterPayload(BaseModel):
    username: str = Field(pattern=r"^[a-zA-Z0-9_-]{3,32}$")
    email: str = Field(max_length=254)
    password: Password
    display_name: str | None = Field(default=None, max_length=64)

    @field_validator("email")
    @classmethod
    def validate_email(cls, email: str) -> str:
        local, separator, domain = email.rpartition("@")
        if (
            not separator or not re.fullmatch(r"[\w.!#$%&'*+/=?^`{|}~-]{1,64}", local)
            or local.startswith(".") or local.endswith(".") or ".." in local
            or "." not in domain
            or any(not re.fullmatch(r"[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?", label)
                   for label in domain.split("."))
        ):
            raise ValueError("请输入有效的邮箱地址")
        return email

    _password_rules = field_validator("password")(_validate_password)


class LoginPayload(BaseModel):
    identifier: str = Field(min_length=1, max_length=254)
    password: str = Field(max_length=128)


class RefreshPayload(BaseModel):
    refresh_token: str = Field(max_length=2048)


class LogoutPayload(BaseModel):
    refresh_token: str | None = Field(default=None, max_length=2048)


class ProfilePayload(BaseModel):
    display_name: str = Field(min_length=1, max_length=64)


class NewPasswordPayload(BaseModel):
    new_password: Password

    _password_rules = field_validator("new_password")(_validate_password)


class ChangePasswordPayload(NewPasswordPayload):
    current_password: str = Field(max_length=128)


class ApiKeyPayload(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    expires_in_days: int | None = Field(default=None, ge=1, le=365)


def registration_settings(conn: sqlite3.Connection, settings: Settings) -> dict:
    defaults = {
        "allow_registration": settings.allow_registration,
        "default_user_storage_quota_mb": settings.default_user_storage_quota_mb,
        "default_user_daily_task_limit": settings.default_user_daily_task_limit,
    }
    if not settings.enterprise:
        return defaults
    return defaults | Database.read_settings(conn, settings.signing_key(), tuple(defaults))


def _make_user(conn: sqlite3.Connection, payload: RegisterPayload, password_hash: str, *, role: str,
               storage_quota_mb: int, daily_task_limit: int) -> str:
    user_id = f"usr_{secrets.token_hex(6)}"
    timestamp = now_iso()
    conn.execute(
        """INSERT INTO users (id, username, email, display_name, password_hash, role,
                              storage_quota_mb, daily_task_limit, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (user_id, payload.username, payload.email.lower(), payload.display_name or payload.username,
         password_hash, role, storage_quota_mb, daily_task_limit, timestamp, timestamp),
    )
    return user_id


def _has_real_users(conn: sqlite3.Connection) -> bool:
    return conn.execute("SELECT 1 FROM users WHERE id != ? LIMIT 1", (LOCAL_USER_ID,)).fetchone() is not None


def bootstrap_admin(db: Database, settings: Settings) -> None:
    username = settings.admin_bootstrap_username
    email = settings.admin_bootstrap_email
    password = settings.admin_bootstrap_password.get_secret_value()
    if not settings.enterprise or not (username and email and password):
        return
    with db.connect() as conn:
        if _has_real_users(conn):
            return
    try:
        payload = RegisterPayload(username=username, email=email, password=password)
    except ValidationError:
        raise ValueError("Invalid ADMIN_BOOTSTRAP username, email or password") from None
    password_hash = hash_password(password)
    with db.connect(write=True) as conn:
        if not _has_real_users(conn):
            defaults = registration_settings(conn, settings)
            user_id = _make_user(conn, payload, password_hash, role="admin",
                                 storage_quota_mb=defaults["default_user_storage_quota_mb"],
                                 daily_task_limit=defaults["default_user_daily_task_limit"])
            Database.audit(conn, "auth.register", 201, user_id=user_id)


def _load_user(conn: sqlite3.Connection, user_id: str) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()


def _local_user(db: Database) -> sqlite3.Row:
    with db.connect() as conn:
        user = _load_user(conn, LOCAL_USER_ID)
    if user is not None:
        return user
    timestamp = now_iso()
    with db.connect(write=True) as conn:
        username_taken = conn.execute("SELECT 1 FROM users WHERE username = ?", (LOCAL_USER_ID,)).fetchone()
        username = "local-user@localhost" if username_taken else LOCAL_USER_ID
        conn.execute(
            """INSERT OR IGNORE INTO users (id, username, email, display_name, password_hash, role,
                                            created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'admin', ?, ?)""",
            (LOCAL_USER_ID, username, "local-user@localhost", "Local User", DUMMY_PASSWORD_HASH, timestamp, timestamp),
        )
        return _load_user(conn, LOCAL_USER_ID)


def _public_user(conn: sqlite3.Connection, user: sqlite3.Row) -> dict:
    public = dict(user)
    del public["password_hash"]
    del public["updated_at"]
    public["is_active"] = bool(public["is_active"])
    public["storage_used_bytes"], public["today_task_count"] = Database.task_usage(conn, public["id"])
    return public


def _encode_token(key: bytes, user_id: str, purpose: str, seconds: int) -> str:
    now = datetime.now(timezone.utc)
    return jwt.encode(
        {"sub": user_id, "purpose": purpose, "iat": now, "exp": now + timedelta(seconds=seconds),
         "jti": secrets.token_hex(12)},
        key, algorithm="HS256",
    )


def _decode_token(settings: Settings, token: str) -> dict:
    try:
        return jwt.decode(token, settings.signing_key(), algorithms=["HS256"],
                          options={"require": ["sub", "purpose", "exp"]})
    except jwt.InvalidTokenError as exc:
        raise HTTPException(401, detail=INVALID_SESSION, headers={"WWW-Authenticate": "Bearer"}) from exc


def _bearer(request: Request) -> str | None:
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    return value.strip() or None if scheme.lower() == "bearer" else None


def _api_key_credential(request: Request, bearer: str | None) -> str | None:
    if bearer:
        return bearer if bearer.startswith(API_KEY_PREFIX) else None
    return request.headers.get("x-api-key", "").strip() or None


def _api_key_user(request: Request, secret: str) -> sqlite3.Row:
    with get_database(request).connect(write=True) as conn:
        timestamp = now_iso()
        matched = conn.execute(
            """UPDATE api_keys SET last_used_at = ?
               WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
                 AND user_id IN (SELECT id FROM users WHERE is_active = 1 AND id != ?)
               RETURNING user_id""",
            (timestamp, _token_hash(secret), timestamp, LOCAL_USER_ID),
        ).fetchone()
        if matched is None:
            raise HTTPException(401, detail="Invalid API Key", headers={"WWW-Authenticate": "Bearer"})
        user = _load_user(conn, matched["user_id"])
    request.state.api_key_authenticated = True
    return user


def _authenticate(request: Request, *, stream: bool) -> sqlite3.Row:
    settings = get_settings(request)
    bearer = _bearer(request)
    ticket = request.query_params.get("ticket") if stream else None
    if settings.enterprise and (api_key := _api_key_credential(request, bearer)):
        return _api_key_user(request, api_key)
    if settings.enterprise or ticket is not None and not bearer:
        token = bearer or ticket
        if not token:
            raise HTTPException(401, detail="Missing Bearer token", headers={"WWW-Authenticate": "Bearer"})
        claims = _decode_token(settings, token)
        expected = "access" if bearer else "stream"
        if claims["purpose"] != expected and not (stream and claims["purpose"] == "stream"):
            raise HTTPException(401, detail=INVALID_SESSION)
        if settings.enterprise and claims["sub"] == LOCAL_USER_ID:
            raise HTTPException(401, detail=INVALID_SESSION)
        with get_database(request).connect() as conn:
            user = _load_user(conn, claims["sub"])
        if user is None:
            raise HTTPException(401, detail=INVALID_SESSION)
        if not user["is_active"]:
            raise HTTPException(403, detail=INACTIVE_ACCOUNT)
        return user

    expected = settings.api_token.get_secret_value().strip()
    provided = bearer or (request.query_params.get("token") if stream else None)
    if expected:
        if not provided:
            raise HTTPException(401, detail="Missing Bearer token")
        if not hmac.compare_digest(provided.strip().encode("utf-8"), expected.encode("utf-8")):
            if stream and bearer and bearer.count(".") == 2:
                claims = _decode_token(settings, bearer)
                if claims["purpose"] == "stream" and claims["sub"] == LOCAL_USER_ID:
                    return _local_user(get_database(request))
            raise HTTPException(403, detail="Invalid API token")
    elif bearer and bearer.count(".") == 2:
        claims = _decode_token(settings, bearer)
        if claims["purpose"] == "stream" and not stream:
            raise HTTPException(401, detail=INVALID_SESSION)
    elif not stream and request.query_params.get("ticket"):
        raise HTTPException(401, detail=INVALID_SESSION)
    return _local_user(get_database(request))


def current_user(request: Request) -> sqlite3.Row:
    return _authenticate(request, stream=False)


def stream_user(request: Request) -> sqlite3.Row:
    return _authenticate(request, stream=True)


CurrentUser = Annotated[sqlite3.Row, Depends(current_user)]
StreamUser = Annotated[sqlite3.Row, Depends(stream_user)]


def interactive_user(request: Request, user: CurrentUser) -> sqlite3.Row:
    if getattr(request.state, "api_key_authenticated", False):
        raise HTTPException(403, detail=INTERACTIVE_ONLY)
    return user


InteractiveUser = Annotated[sqlite3.Row, Depends(interactive_user)]


def enterprise_session(request: Request) -> sqlite3.Row:
    if not get_settings(request).enterprise:
        raise HTTPException(401, detail="Missing Bearer token", headers={"WWW-Authenticate": "Bearer"})
    return interactive_user(request, current_user(request))


EnterpriseSession = Annotated[sqlite3.Row, Depends(enterprise_session)]


def auth_rate_limit(request: Request) -> None:
    settings = get_settings(request)
    if settings.rate_limit_enabled:
        request.app.state.limiter.check("auth", client_ip(request) or "unknown", settings.rate_limit_auth_per_min)


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _issue_session(conn: sqlite3.Connection, user_id: str, request: Request) -> dict:
    settings = get_settings(request)
    now = datetime.now(timezone.utc)
    expires = now + timedelta(days=settings.refresh_token_expire_days)
    refresh_token = secrets.token_urlsafe(48)
    conn.execute(
        """INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at, user_agent, ip_address)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (secrets.token_hex(16), user_id, _token_hash(refresh_token), expires.isoformat(), now.isoformat(),
         request.headers.get("user-agent"), client_ip(request)),
    )
    seconds = settings.access_token_expire_minutes * 60
    return {
        "access_token": _encode_token(settings.signing_key(), user_id, "access", seconds),
        "refresh_token": refresh_token,
        "token_type": "bearer",
        "expires_in": seconds,
        "user": _public_user(conn, _load_user(conn, user_id)),
    }


@router.post("/register", status_code=201, dependencies=[Depends(auth_rate_limit)])
def register(payload: RegisterPayload, request: Request) -> dict:
    db = get_database(request)
    settings = get_settings(request)
    with db.connect() as conn:
        if not registration_settings(conn, settings)["allow_registration"] and _has_real_users(conn):
            raise HTTPException(403, detail="管理员已关闭公开注册")
    password_hash = hash_password(payload.password)
    with db.connect(write=True) as conn:
        first = not _has_real_users(conn)
        defaults = registration_settings(conn, settings)
        if not first and not defaults["allow_registration"]:
            raise HTTPException(403, detail="管理员已关闭公开注册")
        try:
            user_id = _make_user(conn, payload, password_hash, role="admin" if first else "member",
                                 storage_quota_mb=defaults["default_user_storage_quota_mb"],
                                 daily_task_limit=defaults["default_user_daily_task_limit"])
        except sqlite3.IntegrityError as exc:
            raise HTTPException(409, detail="用户名或邮箱已被注册") from exc
        Database.audit(conn, "auth.register", 201, user_id=user_id, ip=client_ip(request))
        return _issue_session(conn, user_id, request)


@router.post("/login", dependencies=[Depends(auth_rate_limit)])
def login(payload: LoginPayload, request: Request) -> dict:
    db = get_database(request)
    with db.connect() as conn:
        user = conn.execute(
            "SELECT * FROM users WHERE id != ? AND (username = ? OR email = ?)",
            (LOCAL_USER_ID, payload.identifier, payload.identifier),
        ).fetchone()
    password_hash = user["password_hash"] if user else DUMMY_PASSWORD_HASH
    valid = verify_password(payload.password, password_hash) and user is not None
    error: HTTPException | None = None
    user_id = user["id"] if user is not None else None
    with db.connect(write=True) as conn:
        latest = _load_user(conn, user_id) if user_id is not None else None
        if not valid or latest is None or latest["password_hash"] != password_hash:
            error = HTTPException(401, detail=INVALID_CREDENTIALS)
        elif not latest["is_active"]:
            error = HTTPException(403, detail=INACTIVE_ACCOUNT)
        if error is None:
            conn.execute("UPDATE users SET last_login_at = ? WHERE id = ?", (now_iso(), user_id))
            Database.audit(conn, "auth.login", 200, user_id=user_id, ip=client_ip(request))
            return _issue_session(conn, user_id, request)
        Database.audit(conn, "auth.login_failed", error.status_code, user_id=user_id, ip=client_ip(request))
    raise error


@router.post("/refresh")
def refresh(payload: RefreshPayload, request: Request) -> dict:
    db = get_database(request)
    with db.connect(write=True) as conn:
        token = conn.execute(
            """SELECT t.id, t.user_id FROM refresh_tokens t JOIN users u ON u.id = t.user_id
               WHERE t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > ? AND u.is_active = 1""",
            (_token_hash(payload.refresh_token), now_iso()),
        ).fetchone()
        if token is None:
            raise HTTPException(401, detail=INVALID_SESSION)
        conn.execute("UPDATE refresh_tokens SET revoked_at = ? WHERE id = ?", (now_iso(), token["id"]))
        return _issue_session(conn, token["user_id"], request)


@router.post("/logout")
def logout(request: Request, payload: LogoutPayload | None = None) -> dict:
    db = get_database(request)
    user_id = None
    bearer = _bearer(request)
    if bearer and not (get_settings(request).enterprise and _api_key_credential(request, bearer)):
        try:
            user_id = current_user(request)["id"]
        except HTTPException:
            pass  # Logout can still revoke a refresh token after the access token expires.
    with db.connect(write=True) as conn:
        if payload and payload.refresh_token:
            token = conn.execute(
                """UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL
                   RETURNING user_id""",
                (now_iso(), _token_hash(payload.refresh_token)),
            ).fetchone()
            if token:
                user_id = token["user_id"]
        Database.audit(conn, "auth.logout", 200, user_id=user_id, ip=client_ip(request))
    return {"ok": True}


@router.get("/me")
def get_me(request: Request, user: CurrentUser) -> dict:
    with get_database(request).connect() as conn:
        return {"user": _public_user(conn, user)}


@router.patch("/me")
def update_me(payload: ProfilePayload, request: Request, user: InteractiveUser) -> dict:
    with get_database(request).connect(write=True) as conn:
        conn.execute("UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?",
                     (payload.display_name, now_iso(), user["id"]))
        return {"user": _public_user(conn, _load_user(conn, user["id"]))}


@router.post("/change-password")
def change_password(payload: ChangePasswordPayload, request: Request, user: InteractiveUser) -> dict:
    if not verify_password(payload.current_password, user["password_hash"]):
        raise HTTPException(400, detail="当前密码不正确")
    password_hash = hash_password(payload.new_password)
    timestamp = now_iso()
    with get_database(request).connect(write=True) as conn:
        result = conn.execute(
            "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ? AND password_hash = ?",
            (password_hash, timestamp, user["id"], user["password_hash"]),
        )
        if result.rowcount != 1:
            raise HTTPException(400, detail="当前密码不正确")
        conn.execute("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                     (timestamp, user["id"]))
        Database.audit(conn, "auth.change_password", 200, user_id=user["id"], ip=client_ip(request))
    return {"ok": True}


@router.post("/stream-ticket")
def stream_ticket(request: Request, user: CurrentUser) -> dict:
    settings = get_settings(request)
    if settings.rate_limit_enabled:
        request.app.state.limiter.check("stream_ticket", user["id"], max(60, settings.rate_limit_convert_per_min * 2))
    seconds = settings.stream_ticket_expire_seconds
    return {"ticket": _encode_token(settings.signing_key(), user["id"], "stream", seconds), "expires_in": seconds}


def _public_api_key(row: sqlite3.Row, timestamp: str) -> dict:
    public = {key: row[key] for key in (
        "id", "name", "key_prefix", "last_used_at", "expires_at", "revoked_at", "created_at",
    )}
    public["is_active"] = row["revoked_at"] is None and (row["expires_at"] is None or row["expires_at"] > timestamp)
    return public


@router.get("/api-keys")
def list_api_keys(request: Request, user: EnterpriseSession) -> dict:
    timestamp = now_iso()
    with get_database(request).connect() as conn:
        rows = conn.execute("SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC, id DESC", (user["id"],))
        return {"api_keys": [_public_api_key(row, timestamp) for row in rows]}


@router.post("/api-keys", status_code=201)
def create_api_key(payload: ApiKeyPayload, request: Request, response: Response, user: EnterpriseSession) -> dict:
    user_id = user["id"]
    secret = API_KEY_PREFIX + secrets.token_hex(20)
    key_id = f"key_{secrets.token_hex(6)}"
    with get_database(request).connect(write=True) as conn:
        latest = _load_user(conn, user_id)
        if latest is None or not latest["is_active"]:
            raise HTTPException(403, detail=INACTIVE_ACCOUNT)
        count = conn.execute("SELECT COUNT(*) FROM api_keys WHERE user_id = ? AND revoked_at IS NULL", (user_id,)).fetchone()[0]
        if count >= 20:
            raise HTTPException(400, detail="每个用户最多保留 20 个未吊销的 API Key")
        now = datetime.now(timezone.utc)
        timestamp = now.isoformat()
        expires = None if payload.expires_in_days is None else (now + timedelta(days=payload.expires_in_days)).isoformat()
        row = conn.execute(
            """INSERT INTO api_keys (id, user_id, name, key_prefix, key_hash, expires_at, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *""",
            (key_id, user_id, payload.name, secret[:16], _token_hash(secret), expires, timestamp),
        ).fetchone()
        Database.audit(conn, "api_key.create", 201, user_id=user_id, ip=client_ip(request),
                       resource_type="api_key", resource_id=key_id)
    response.headers["Cache-Control"] = "private, no-store"
    return {"api_key": _public_api_key(row, timestamp), "secret": secret}


@router.delete("/api-keys/{key_id}")
def revoke_api_key(key_id: str, request: Request, user: EnterpriseSession) -> dict:
    with get_database(request).connect(write=True) as conn:
        row = conn.execute("SELECT revoked_at FROM api_keys WHERE id = ? AND user_id = ?", (key_id, user["id"])).fetchone()
        if row is None:
            raise HTTPException(404, detail="API Key not found")
        if row["revoked_at"] is None:
            conn.execute("UPDATE api_keys SET revoked_at = ? WHERE id = ?", (now_iso(), key_id))
            Database.audit(conn, "api_key.revoke", 200, user_id=user["id"], ip=client_ip(request),
                           resource_type="api_key", resource_id=key_id)
    return {"revoked": key_id}

from __future__ import annotations

import os
import secrets
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict
from starlette.requests import Request

BACKEND_DIR = Path(__file__).resolve().parents[1]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=(BACKEND_DIR / ".env", ".env"), extra="ignore", hide_input_in_errors=True)

    deployment_mode: Literal["enterprise", "local"] = "enterprise"
    data_dir: Path = BACKEND_DIR / "data"
    database_url: str = ""
    jwt_secret: SecretStr = SecretStr("")
    require_explicit_jwt_secret: bool = False
    access_token_expire_minutes: int = Field(default=60, gt=0)
    refresh_token_expire_days: int = Field(default=14, gt=0)
    stream_ticket_expire_seconds: int = Field(default=300, gt=0)
    allow_registration: bool = True
    default_user_storage_quota_mb: int = Field(default=1024, ge=0)
    default_user_daily_task_limit: int = Field(default=200, ge=0)
    ssrf_protection: bool | None = None
    allow_private_urls: bool = False
    rate_limit_enabled: bool = True
    rate_limit_auth_per_min: int = Field(default=20, gt=0)
    rate_limit_convert_per_min: int = Field(default=30, gt=0)
    trusted_proxies: str = ""
    serve_static_dir: str = ""
    log_format: Literal["text", "json"] = "text"
    log_level: str = "INFO"
    cors_origins: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:1420,http://127.0.0.1:1420,"
        "tauri://localhost,http://tauri.localhost"
    )
    api_token: SecretStr = SecretStr("")
    admin_bootstrap_username: str = ""
    admin_bootstrap_email: str = ""
    admin_bootstrap_password: SecretStr = SecretStr("")
    max_upload_mb: int = Field(default=200, gt=0)
    max_workers: int = Field(default=2, gt=0)
    vlm_base_url: str = ""
    vlm_api_key: SecretStr = SecretStr("")
    vlm_model: str = ""
    vlm_prompt: str = ""

    @property
    def enterprise(self) -> bool:
        return self.deployment_mode == "enterprise"

    @property
    def guard_remote_urls(self) -> bool:
        enabled = self.enterprise if self.ssrf_protection is None else self.ssrf_protection
        return enabled and not self.allow_private_urls

    @property
    def db_path(self) -> Path:
        if not self.database_url:
            return self.data_dir.resolve() / "app.db"
        prefix = "sqlite:///"
        if not self.database_url.startswith(prefix) or not self.database_url[len(prefix):]:
            raise ValueError("Phase 1 requires a file-backed sqlite:/// DATABASE_URL")
        return Path(self.database_url[len(prefix):]).resolve()

    def signing_key(self) -> bytes:
        explicit = self.jwt_secret.get_secret_value().encode("utf-8")
        if explicit:
            if len(explicit) < 32:
                raise ValueError("JWT_SECRET must contain at least 32 bytes")
            return explicit
        if self.require_explicit_jwt_secret:
            raise ValueError("JWT_SECRET is required")

        path = self.data_dir.resolve() / ".jwt_secret"
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            # Publish a completely written key atomically, including on concurrent startup.
            with TemporaryDirectory(dir=path.parent) as tmp:
                staged = Path(tmp) / path.name
                fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
                with os.fdopen(fd, "wb") as target:
                    target.write(secrets.token_bytes(32))
                try:
                    os.link(staged, path)
                except FileExistsError:
                    pass
                except OSError:
                    if not path.exists():
                        os.replace(staged, path)
        key = path.read_bytes()
        if len(key) < 32:
            raise ValueError("Persisted JWT signing key must contain at least 32 bytes")
        return key


def get_settings(request: Request) -> Settings:
    if not hasattr(request.state, "settings"):
        app_state = getattr(request.scope.get("app"), "state", None)
        request.state.settings = getattr(app_state, "settings", None) or Settings()
    return request.state.settings

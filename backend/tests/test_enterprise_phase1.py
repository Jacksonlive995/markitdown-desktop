"""Phase 1 企业级认证、多租户隔离与安全加固测试集。

契约来源：``contracts/phase1-enterprise-auth-isolation.md``（LOCKED v4.0-phase1）。
所有断言只依据该契约的接口路径、请求体字段、响应体外层字段与状态码。

隔离策略：每个测试用 ``tmp_path`` 作为独立 ``DATA_DIR``，重新构建应用实例
（优先 ``create_app()``，否则 ``importlib.reload``），测试之间不共享数据库与文件。
"""

from __future__ import annotations

import importlib
import os
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

import pytest
from fastapi.testclient import TestClient

# --------------------------------------------------------------------------------------
# Phase 1 就绪探测：后端并行开发中，若认证路由尚未合并则整体跳过（原因写入报告），
# 一旦认证路由存在，全部用例真实执行；部分实现时不会跳过，直接暴露失败。
# --------------------------------------------------------------------------------------

REQUIRED_PHASE1_ROUTES = (
    "/api/auth/register",
    "/api/auth/login",
    "/api/auth/refresh",
    "/api/auth/stream-ticket",
)


def _purge_app_modules() -> None:
    for name in [n for n in sys.modules if n == "app" or n.startswith("app.")]:
        del sys.modules[name]


def _probe_phase1_missing_routes() -> list[str] | None:
    """返回缺失的认证路由列表；若后端导入失败则返回 None（表示不跳过，让用例真实报错）。"""
    backup = dict(os.environ)
    probe_dir = tempfile.mkdtemp(prefix="markitdown-phase1-probe-")
    try:
        os.environ.update(
            {
                "DEPLOYMENT_MODE": "enterprise",
                "DATA_DIR": probe_dir,
                "ALLOW_REGISTRATION": "true",
                "ALLOW_PRIVATE_URLS": "false",
                "RATE_LIMIT_ENABLED": "false",
                "API_TOKEN": "",
            }
        )
        _purge_app_modules()
        main_module = importlib.import_module("app.main")
        paths = {getattr(route, "path", "") for route in main_module.app.routes}
        return [path for path in REQUIRED_PHASE1_ROUTES if path not in paths]
    except Exception:  # pragma: no cover - 后端尚不可导入时不静默跳过
        return None
    finally:
        os.environ.clear()
        os.environ.update(backup)
        _purge_app_modules()


_MISSING_ROUTES = _probe_phase1_missing_routes()

pytestmark = pytest.mark.skipif(
    bool(_MISSING_ROUTES),
    reason=(
        "当前分支的后端尚未实现 Phase 1 认证路由，跳过企业多用户/安全测试：缺少 "
        + ", ".join(_MISSING_ROUTES or [])
    ),
)


# --------------------------------------------------------------------------------------
# 应用构建与通用辅助
# --------------------------------------------------------------------------------------

ENTERPRISE_ENV = {
    "DEPLOYMENT_MODE": "enterprise",
    "ALLOW_REGISTRATION": "true",
    "ALLOW_PRIVATE_URLS": "false",
    "RATE_LIMIT_ENABLED": "false",
    "API_TOKEN": "",
}


@contextmanager
def enterprise_client(tmp_path: Path, **overrides: str) -> Iterator[TestClient]:
    """以独立 ``DATA_DIR`` 与企业模式环境变量构建全新的应用实例。"""
    backup = dict(os.environ)
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    env = {**ENTERPRISE_ENV, "DATA_DIR": str(data_dir)}
    env.update({key: str(value) for key, value in overrides.items()})
    os.environ.update(env)
    _purge_app_modules()
    try:
        main_module = importlib.import_module("app.main")
        factory = getattr(main_module, "create_app", None)
        app = factory() if callable(factory) else importlib.reload(main_module).app
        with TestClient(app) as client:
            yield client
    finally:
        os.environ.clear()
        os.environ.update(backup)
        _purge_app_modules()


def _register_payload(
    username: str,
    password: str = "Password123",
    email: str | None = None,
    display_name: str | None = None,
) -> dict:
    payload = {
        "username": username,
        "email": email if email is not None else f"{username}@example.com",
        "password": password,
    }
    if display_name is not None:
        payload["display_name"] = display_name
    return payload


def register(client: TestClient, username: str, **kwargs) -> dict:
    resp = client.post("/api/auth/register", json=_register_payload(username, **kwargs))
    assert resp.status_code == 201, resp.text
    return resp.json()


def bearer(tokens: dict) -> dict:
    return {"Authorization": f"Bearer {tokens['access_token']}"}


def login(client: TestClient, identifier: str, password: str = "Password123"):
    return client.post("/api/auth/login", json={"identifier": identifier, "password": password})


def _wait_task(client: TestClient, headers: dict, task_id: str, timeout: float = 120.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        resp = client.get(f"/api/tasks/{task_id}", headers=headers)
        assert resp.status_code == 200, resp.text
        data = resp.json()
        if data["status"] in ("completed", "failed"):
            return data
        time.sleep(0.2)
    raise TimeoutError(f"Task {task_id} did not finish within {timeout}s")


def create_task(client: TestClient, tokens: dict, title: str = "tenant-probe") -> str:
    """用文本片段接口建一个快速完成的任务（不依赖 Docling，秒级完成）。"""
    resp = client.post(
        "/api/convert-text",
        json={
            "title": title,
            "content": "<h1>Tenant Isolation Probe</h1><p>phase1 security fixture.</p>",
            "format": "html",
            "engine": "markitdown",
        },
        headers=bearer(tokens),
    )
    assert resp.status_code == 202, resp.text
    task_id = resp.json()["task_id"]
    _wait_task(client, bearer(tokens), task_id)
    return task_id


# --------------------------------------------------------------------------------------
# Health 与引导态
# --------------------------------------------------------------------------------------


def test_health_reports_enterprise_bootstrap_state(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        resp = client.get("/api/health")
        assert resp.status_code == 200
        body = resp.json()
        assert body["status"] == "ok"
        assert body["deployment_mode"] == "enterprise"
        assert body["auth_mode"] == "jwt"
        assert body["auth_required"] is True
        assert body["allow_registration"] is True
        assert body["bootstrap_admin_needed"] is True
        assert "vault_export" not in body["features"]
        for feature in ("auth", "multi_tenant", "rate_limit", "ssrf_guard"):
            assert feature in body["features"]


def test_security_headers_on_success_and_error_responses(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        ok = client.get("/api/health")
        assert ok.headers.get("x-content-type-options", "").lower() == "nosniff"
        assert "strict-origin-when-cross-origin" in ok.headers.get("referrer-policy", "").lower()
        assert ok.headers.get("x-frame-options", "").upper() in ("SAMEORIGIN", "DENY")

        denied = client.get("/api/tasks")
        assert denied.status_code in (401, 403), denied.text
        assert denied.headers.get("x-content-type-options", "").lower() == "nosniff"
        assert denied.headers.get("referrer-policy")
        assert denied.headers.get("x-frame-options")


# --------------------------------------------------------------------------------------
# 注册 / 登录 / 会话生命周期
# --------------------------------------------------------------------------------------


def test_first_user_becomes_admin_then_member_and_duplicates_conflict(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        assert alice["user"]["username"] == "alice"
        assert alice["user"]["role"] == "admin"
        assert alice["token_type"] == "bearer"
        assert alice["access_token"] and alice["refresh_token"]
        assert client.get("/api/health").json()["bootstrap_admin_needed"] is False

        bob = register(client, "bob")
        assert bob["user"]["role"] == "member"

        dup_username = client.post(
            "/api/auth/register", json=_register_payload("alice", email="other@example.com")
        )
        assert dup_username.status_code == 409, dup_username.text
        assert "注册" in dup_username.json()["detail"]

        dup_email = client.post(
            "/api/auth/register", json=_register_payload("alice2", email="alice@example.com")
        )
        assert dup_email.status_code == 409, dup_email.text


@pytest.mark.parametrize(
    "payload",
    [
        pytest.param({"username": "ab", "email": "ab@example.com", "password": "Password123"}, id="username-too-short"),
        pytest.param({"username": "bad name", "email": "bad@example.com", "password": "Password123"}, id="username-illegal-char"),
        pytest.param({"username": "alice", "email": "not-an-email", "password": "Password123"}, id="email-invalid"),
        pytest.param({"username": "alice", "email": "alice@example.com", "password": "Ab1"}, id="password-too-short"),
        pytest.param({"username": "alice", "email": "alice@example.com", "password": "onlyletters"}, id="password-no-digit"),
        pytest.param({"username": "alice", "email": "alice@example.com", "password": "12345678"}, id="password-no-letter"),
        pytest.param({"username": "alice", "email": "alice@example.com", "password": "A" * 129 + "1"}, id="password-too-long"),
    ],
)
def test_registration_rejects_invalid_payload(tmp_path: Path, payload: dict) -> None:
    with enterprise_client(tmp_path) as client:
        resp = client.post("/api/auth/register", json=payload)
        assert resp.status_code in (400, 422), resp.text


def test_registration_disabled_rejects_public_signup(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        register(client, "alice")

    with enterprise_client(tmp_path, ALLOW_REGISTRATION="false") as client:
        health = client.get("/api/health").json()
        assert health["allow_registration"] is False
        assert health["bootstrap_admin_needed"] is False
        resp = client.post("/api/auth/register", json=_register_payload("bob"))
        assert resp.status_code == 403, resp.text
        assert "注册" in resp.json()["detail"]


def test_login_accepts_username_or_email_and_rejects_wrong_password(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        register(client, "alice")

        for identifier in ("alice", "ALICE", "alice@example.com", "Alice@Example.com"):
            resp = login(client, identifier)
            assert resp.status_code == 200, (identifier, resp.text)
            body = resp.json()
            assert body["user"]["username"] == "alice"
            assert body["access_token"] and body["refresh_token"]

        wrong = login(client, "alice", "WrongPassword123")
        assert wrong.status_code == 401, wrong.text
        assert "密码" in wrong.json()["detail"]

        unknown = login(client, "nobody", "Password123")
        assert unknown.status_code == 401


def test_refresh_rotates_token_and_blocks_replay(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        tokens = register(client, "alice")
        old_refresh = tokens["refresh_token"]

        rotated = client.post("/api/auth/refresh", json={"refresh_token": old_refresh})
        assert rotated.status_code == 200, rotated.text
        new_tokens = rotated.json()
        assert new_tokens["refresh_token"] and new_tokens["refresh_token"] != old_refresh
        assert new_tokens["access_token"]
        assert client.get("/api/auth/me", headers=bearer(new_tokens)).status_code == 200

        replay = client.post("/api/auth/refresh", json={"refresh_token": old_refresh})
        assert replay.status_code == 401, replay.text

        garbage = client.post("/api/auth/refresh", json={"refresh_token": "not-a-real-token"})
        assert garbage.status_code == 401


def test_logout_revokes_refresh_token(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        tokens = register(client, "alice")
        resp = client.post(
            "/api/auth/logout",
            json={"refresh_token": tokens["refresh_token"]},
            headers=bearer(tokens),
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["ok"] is True
        assert client.post("/api/auth/refresh", json={"refresh_token": tokens["refresh_token"]}).status_code == 401


def test_current_user_profile_read_and_update(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        tokens = register(client, "alice", display_name="Alice")

        anonymous = client.get("/api/auth/me")
        assert anonymous.status_code in (401, 403)

        me = client.get("/api/auth/me", headers=bearer(tokens))
        assert me.status_code == 200, me.text
        user = me.json()["user"]
        assert user["username"] == "alice"
        assert user["role"] == "admin"
        assert isinstance(user["storage_used_bytes"], int)
        assert user["storage_quota_mb"] >= 1
        assert isinstance(user["today_task_count"], int)
        assert user["daily_task_limit"] >= 1

        patched = client.patch("/api/auth/me", json={"display_name": "Alice Wang"}, headers=bearer(tokens))
        assert patched.status_code == 200, patched.text
        assert patched.json()["user"]["display_name"] == "Alice Wang"

        too_long = client.patch("/api/auth/me", json={"display_name": "x" * 65}, headers=bearer(tokens))
        assert too_long.status_code in (400, 422)


def test_change_password_invalidates_old_credentials_and_refresh_tokens(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        tokens = register(client, "alice")
        old_refresh = tokens["refresh_token"]

        wrong_current = client.post(
            "/api/auth/change-password",
            json={"current_password": "WrongPassword123", "new_password": "NewPassword456"},
            headers=bearer(tokens),
        )
        assert wrong_current.status_code == 400, wrong_current.text

        weak_new = client.post(
            "/api/auth/change-password",
            json={"current_password": "Password123", "new_password": "short"},
            headers=bearer(tokens),
        )
        assert weak_new.status_code in (400, 422)

        changed = client.post(
            "/api/auth/change-password",
            json={"current_password": "Password123", "new_password": "NewPassword456"},
            headers=bearer(tokens),
        )
        assert changed.status_code == 200, changed.text
        assert changed.json()["ok"] is True

        assert login(client, "alice", "Password123").status_code == 401
        assert client.post("/api/auth/refresh", json={"refresh_token": old_refresh}).status_code == 401
        assert login(client, "alice", "NewPassword456").status_code == 200


# --------------------------------------------------------------------------------------
# 多租户 IDOR 隔离（P0）
# --------------------------------------------------------------------------------------


def test_cross_tenant_task_access_returns_404(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        task_id = create_task(client, alice)
        alice_headers = bearer(alice)
        bob_headers = bearer(bob)

        detail = client.get(f"/api/tasks/{task_id}", headers=alice_headers).json()
        assert detail["owner_id"] == alice["user"]["id"]

        vlm_payload = {
            "enabled": False,
            "base_url": "",
            "api_key": "",
            "model": "",
            "prompt": "",
        }
        cross_tenant_calls = [
            client.get(f"/api/tasks/{task_id}", headers=bob_headers),
            client.put(f"/api/tasks/{task_id}/markdown", json={"markdown": "# hijacked"}, headers=bob_headers),
            client.patch(f"/api/tasks/{task_id}", json={"filename": "hijacked.md"}, headers=bob_headers),
            client.post(f"/api/tasks/{task_id}/retry", json={"engine": "markitdown"}, headers=bob_headers),
            client.post(f"/api/tasks/{task_id}/cancel", headers=bob_headers),
            client.get(f"/api/tasks/{task_id}/download", headers=bob_headers),
            client.get(f"/api/tasks/{task_id}/source", headers=bob_headers),
            client.get(f"/api/tasks/{task_id}/source-preview", headers=bob_headers),
            client.get(f"/api/tasks/{task_id}/assets/fig_01.png", headers=bob_headers),
            client.post(
                f"/api/tasks/{task_id}/assets/fig_01.png/analyze",
                json={"vlm_config": vlm_payload},
                headers=bob_headers,
            ),
        ]
        for resp in cross_tenant_calls:
            assert resp.status_code == 404, (
                resp.request.method,
                str(resp.request.url),
                resp.status_code,
                resp.text,
            )

        # DELETE 置于最后，避免后面的用例因任务被删而混淆判断
        assert client.delete(f"/api/tasks/{task_id}", headers=bob_headers).status_code == 404

        # 用户 A 的任务未被篡改或删除
        still_there = client.get(f"/api/tasks/{task_id}", headers=alice_headers)
        assert still_there.status_code == 200, still_there.text
        assert still_there.json()["filename"] != "hijacked.md"
        assert "# hijacked" not in still_there.json().get("markdown", "")

        # 列表隔离：B 看不到 A 的任务
        listed = client.get("/api/tasks", headers=bob_headers)
        assert listed.status_code == 200
        assert all(item["task_id"] != task_id for item in listed.json()["tasks"])


def test_cross_tenant_batch_delete_is_ignored(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        task_id = create_task(client, alice)

        resp = client.post("/api/tasks/batch-delete", json={"task_ids": [task_id]}, headers=bearer(bob))
        assert resp.status_code == 200, resp.text
        assert task_id not in resp.json().get("deleted", [])
        assert client.get(f"/api/tasks/{task_id}", headers=bearer(alice)).status_code == 200


def test_cross_tenant_export_zip_returns_404(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        task_id = create_task(client, alice)

        hijack = client.get(f"/api/tasks/export-zip?ids={task_id}", headers=bearer(bob))
        assert hijack.status_code == 404, hijack.text

        own = client.get(f"/api/tasks/export-zip?ids={task_id}", headers=bearer(alice))
        assert own.status_code == 200, own.text


# --------------------------------------------------------------------------------------
# 短时效 Stream Ticket
# --------------------------------------------------------------------------------------


def test_stream_ticket_only_unlocks_media_routes(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        task_id = create_task(client, alice)

        issued = client.post("/api/auth/stream-ticket", headers=bearer(alice))
        assert issued.status_code == 200, issued.text
        ticket_body = issued.json()
        ticket = ticket_body["ticket"]
        assert ticket
        assert ticket_body["expires_in"] <= 300

        # ticket 不能被当作长效 Bearer 令牌调用普通接口
        as_bearer = client.get("/api/tasks", headers={"Authorization": f"Bearer {ticket}"})
        assert as_bearer.status_code in (401, 403), as_bearer.text

        # ticket 可以用于受保护的原件路由（query 参数）
        source = client.get(f"/api/tasks/{task_id}/source", params={"ticket": ticket})
        assert source.status_code == 200, source.text

        # 无凭证访问原件必须被拒
        anonymous = client.get(f"/api/tasks/{task_id}/source")
        assert anonymous.status_code in (401, 403)

        # 他人的 ticket 不能读取 A 的原件（保持 404 不泄露存在性）
        bob = register(client, "bob")
        bob_ticket = client.post("/api/auth/stream-ticket", headers=bearer(bob)).json()["ticket"]
        cross = client.get(f"/api/tasks/{task_id}/source", params={"ticket": bob_ticket})
        assert cross.status_code == 404, cross.text


# --------------------------------------------------------------------------------------
# SSRF 与任意路径写入防护（P0）
# --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "url",
    [
        pytest.param("http://127.0.0.1:8000/api/health", id="loopback-self"),
        pytest.param("http://169.254.169.254/latest/meta-data/", id="cloud-metadata"),
        pytest.param("http://localhost/", id="localhost"),
    ],
)
def test_ssrf_guard_blocks_internal_targets(tmp_path: Path, url: str) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        resp = client.post(
            "/api/convert-url",
            json={"url": url, "engine": "markitdown"},
            headers=bearer(alice),
        )
        assert resp.status_code == 400, (url, resp.status_code, resp.text)
        assert "内网" in resp.json()["detail"] or "受限" in resp.json()["detail"]


def test_enterprise_mode_forbids_local_vault_write(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        task_id = create_task(client, alice)
        vault = tmp_path / "vault"
        vault.mkdir()

        resp = client.post(
            f"/api/tasks/{task_id}/export-to-vault",
            json={"vault_path": str(vault), "subfolder": "Inbox", "include_frontmatter": True},
            headers=bearer(alice),
        )
        assert resp.status_code == 403, resp.text
        assert "企业" in resp.json()["detail"]
        assert list(vault.iterdir()) == []


# --------------------------------------------------------------------------------------
# 配额与限流
# --------------------------------------------------------------------------------------


def test_storage_quota_exceeded_returns_413(tmp_path: Path) -> None:
    with enterprise_client(tmp_path, DEFAULT_USER_STORAGE_QUOTA_MB="1") as client:
        alice = register(client, "alice")
        oversized = b"A" * (2 * 1024 * 1024)
        resp = client.post(
            "/api/convert",
            files={"file": ("quota-probe.txt", oversized, "text/plain")},
            data={"engine": "markitdown"},
            headers=bearer(alice),
        )
        assert resp.status_code == 413, resp.text
        assert "配额" in resp.json()["detail"]


def test_daily_task_limit_returns_429(tmp_path: Path) -> None:
    with enterprise_client(tmp_path, DEFAULT_USER_DAILY_TASK_LIMIT="2") as client:
        alice = register(client, "alice")
        headers = bearer(alice)
        body = {
            "title": "daily-limit-probe",
            "content": "<h1>Daily limit probe</h1>",
            "format": "html",
            "engine": "markitdown",
        }

        for index in range(2):
            ok = client.post("/api/convert-text", json={**body, "title": f"daily-limit-{index}"}, headers=headers)
            assert ok.status_code == 202, ok.text

        exceeded = client.post("/api/convert-text", json=body, headers=headers)
        assert exceeded.status_code == 429, exceeded.text
        assert "今日" in exceeded.json()["detail"]


def test_auth_rate_limit_returns_429_with_retry_after(tmp_path: Path) -> None:
    with enterprise_client(
        tmp_path,
        RATE_LIMIT_ENABLED="true",
        RATE_LIMIT_AUTH_PER_MIN="2",
    ) as client:
        register(client, "alice")

        limited = None
        for _ in range(8):
            resp = login(client, "alice")
            if resp.status_code == 429:
                limited = resp
                break
        assert limited is not None, "认证接口未触发限流（应为 429）"
        assert any(key.lower() == "retry-after" for key in limited.headers)

"""Phase 2 企业级管理员后台、个人 API Key、只读外部分享与全局 VLM 加密托管测试集。

契约来源：``contracts/phase2-admin-apikeys-sharing.md``（LOCKED v4.0-phase2）。
所有断言只依据该契约的接口路径、请求体字段、响应体外层字段、状态码与权限规则。

隔离策略：与 ``test_enterprise_phase1.py`` 一致，直接复用 ``Settings`` + ``create_app(settings)``，
每个测试用 ``tmp_path`` 作为独立 ``DATA_DIR`` 构建全新应用实例，测试之间不共享数据库与文件，
不做任何 import 期 ``sys.modules`` 清理或路由跳过探针。
"""

from __future__ import annotations

import base64
import os
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

import pytest
from fastapi.testclient import TestClient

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

# 公开分享响应中严禁出现的内部隐私字段（契约 §4.3 P0 脱敏）
FORBIDDEN_PUBLIC_SHARE_KEYS = ("owner_id", "email", "source_url", "password_hash", "options")

# 1x1 PNG（仅用于让 markitdown 从 data URI 提取出真实插图，非任何密钥）
TINY_PNG_HEX = (
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489"
    "0000000a49444154789c6360000002000154a24f6d0000000049454e44ae426082"
)


@contextmanager
def enterprise_client(tmp_path: Path, **overrides: str) -> Iterator[TestClient]:
    """以独立 ``DATA_DIR`` 与企业模式环境变量构建全新的应用实例。"""
    from app.config import Settings
    from app.main import create_app

    backup = dict(os.environ)
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    env = {**ENTERPRISE_ENV, "DATA_DIR": str(data_dir)}
    env.update({key: str(value) for key, value in overrides.items()})
    os.environ.update(env)
    try:
        settings = Settings()
        app = create_app(settings=settings)
        with TestClient(app) as client:
            yield client
    finally:
        os.environ.clear()
        os.environ.update(backup)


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


def create_completed_task(client: TestClient, tokens: dict, title: str = "phase2-probe") -> str:
    """用文本片段接口建一个秒级完成的 ``completed`` 任务（不依赖 Docling）。"""
    resp = client.post(
        "/api/convert-text",
        json={
            "title": title,
            "content": "<h1>Phase 2 Probe</h1><p>sharing fixture.</p>",
            "format": "html",
            "engine": "markitdown",
        },
        headers=bearer(tokens),
    )
    assert resp.status_code == 202, resp.text
    task_id = resp.json()["task_id"]
    completed = _wait_task(client, bearer(tokens), task_id)
    assert completed["status"] == "completed", completed
    return task_id


def _markdown_with_asset_image() -> str:
    encoded = base64.b64encode(bytes.fromhex(TINY_PNG_HEX)).decode("ascii")
    return f"# Phase 2 分享夹具\n\n![fig](data:image/png;base64,{encoded})\n\nphase2 sharing fixture.\n"


def create_completed_task_with_asset(
    client: TestClient, tokens: dict, stem: str = "phase2-share-fixture"
) -> tuple[str, list[str]]:
    """上传含 data URI 插图的 Markdown，产出带真实提取插图的 ``completed`` 任务。"""
    resp = client.post(
        "/api/convert",
        files={"file": (f"{stem}.md", _markdown_with_asset_image().encode("utf-8"), "text/markdown")},
        data={"engine": "markitdown"},
        headers=bearer(tokens),
    )
    assert resp.status_code == 202, resp.text
    task_id = resp.json()["task_id"]
    completed = _wait_task(client, bearer(tokens), task_id)
    assert completed["status"] == "completed", completed
    assets = list(completed.get("assets") or [])
    assert assets, f"markitdown 未从 data URI 提取出插图，分享插图用例无法成立：{completed}"
    return task_id, assets


def create_api_key(client: TestClient, tokens: dict, name: str = "CI 自动化脚本",
                   expires_in_days: int = 90) -> tuple[dict, str]:
    """创建个人 API Key，返回 ``(ApiKeyPublic, 一次性明文 secret)``。"""
    resp = client.post(
        "/api/auth/api-keys",
        json={"name": name, "expires_in_days": expires_in_days},
        headers=bearer(tokens),
    )
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert "api_key" in body and "secret" in body, body
    return body["api_key"], body["secret"]


def api_key_headers(secret: str, *, header: str = "Authorization") -> dict:
    if header == "Authorization":
        return {"Authorization": f"Bearer {secret}"}
    return {"X-API-Key": secret}


def create_share(client: TestClient, tokens: dict, task_id: str, **overrides) -> dict:
    payload = {"title": "季度技术报告", "expires_in_hours": 168, "allow_download": True}
    payload.update(overrides)
    resp = client.post(f"/api/tasks/{task_id}/shares", json=payload, headers=bearer(tokens))
    assert resp.status_code == 201, resp.text
    return resp.json()["share"]


def _json_keys(payload: object) -> set[str]:
    keys: set[str] = set()
    if isinstance(payload, dict):
        for key, value in payload.items():
            keys.add(str(key))
            keys |= _json_keys(value)
    elif isinstance(payload, list):
        for item in payload:
            keys |= _json_keys(item)
    return keys


def assert_public_share_desensitized(text: str, body: dict, owner: dict) -> None:
    """P0：公开分享响应绝不泄露内部隐私字段与用户身份。"""
    leaked = _json_keys(body) & set(FORBIDDEN_PUBLIC_SHARE_KEYS)
    assert not leaked, f"公开分享响应泄露内部字段 {sorted(leaked)}：{text}"
    assert owner["id"] not in text, f"公开分享响应泄露 owner 用户 ID：{text}"
    assert owner["email"] not in text, f"公开分享响应泄露用户邮箱：{text}"


# --------------------------------------------------------------------------------------
# Health 扩展（契约 §2）
# --------------------------------------------------------------------------------------


def test_health_features_extend_to_phase2_modules(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        resp = client.get("/api/health")
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["deployment_mode"] == "enterprise"
        for feature in ("api_keys", "shares", "admin", "auth", "multi_tenant"):
            assert feature in body["features"], (feature, body["features"])
        assert isinstance(body["vlm_configured"], bool)
        assert isinstance(body["allow_registration"], bool)


# --------------------------------------------------------------------------------------
# 个人 API Key：全生命周期（契约 §3）
# --------------------------------------------------------------------------------------


def test_api_key_creation_returns_one_time_secret_and_no_hash(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        headers = bearer(alice)

        api_key, secret = create_api_key(client, alice, name="CI 自动化脚本", expires_in_days=90)
        assert secret.startswith("mkd_live_"), secret
        assert len(secret) > len("mkd_live_") + 20, "API Key 明文熵不足"
        assert api_key["id"].startswith("key_"), api_key
        assert api_key["name"] == "CI 自动化脚本"
        assert api_key["key_prefix"] and secret.startswith(api_key["key_prefix"]), api_key
        assert api_key["is_active"] is True
        assert api_key["revoked_at"] is None
        assert api_key["expires_at"], api_key
        assert "secret" not in api_key and "key_hash" not in api_key, api_key

        listed = client.get("/api/auth/api-keys", headers=headers)
        assert listed.status_code == 200, listed.text
        keys = listed.json()["api_keys"]
        assert any(item["id"] == api_key["id"] for item in keys), keys
        assert secret not in listed.text, "列表接口回显了 API Key 明文"
        assert "key_hash" not in listed.text, "列表接口泄露了 key_hash"
        assert all("secret" not in item for item in keys)

        # 每用户最多 20 个未吊销 Key
        for index in range(19):
            create_api_key(client, alice, name=f"bulk-{index}", expires_in_days=None)
        overflow = client.post(
            "/api/auth/api-keys", json={"name": "overflow", "expires_in_days": None}, headers=headers
        )
        assert overflow.status_code == 400, overflow.text


@pytest.mark.parametrize("header", ["Authorization", "X-API-Key"])
def test_api_key_authenticates_business_apis(tmp_path: Path, header: str) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        _, secret = create_api_key(client, alice)
        key_headers = api_key_headers(secret, header=header)

        me = client.get("/api/auth/me", headers=key_headers)
        assert me.status_code == 200, me.text
        assert me.json()["user"]["id"] == alice["user"]["id"]

        listed_tasks = client.get("/api/tasks", headers=key_headers)
        assert listed_tasks.status_code == 200, listed_tasks.text

        converted = client.post(
            "/api/convert-text",
            json={
                "title": "api-key-probe",
                "content": "<h1>API Key Probe</h1>",
                "format": "html",
                "engine": "markitdown",
            },
            headers=key_headers,
        )
        assert converted.status_code == 202, converted.text
        task_id = converted.json()["task_id"]
        finished = _wait_task(client, key_headers, task_id)
        assert finished["status"] == "completed", finished

        ticket = client.post("/api/auth/stream-ticket", headers=key_headers)
        assert ticket.status_code == 200, ticket.text
        assert ticket.json()["ticket"]

        # 使用后写入 last_used_at，但仍不返回明文
        listed = client.get("/api/auth/api-keys", headers=bearer(alice))
        assert listed.status_code == 200, listed.text
        assert secret not in listed.text
        entry = next(item for item in listed.json()["api_keys"])
        assert entry["last_used_at"], entry


@pytest.mark.parametrize("header", ["Authorization", "X-API-Key"])
def test_api_key_cannot_touch_privileged_routes(tmp_path: Path, header: str) -> None:
    """P0：API Key 仅限普通业务 API，严禁改密 / 管理 Key / 触达管理后台。"""
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")  # 首位用户为 admin，其 Key 同样受限
        bob = register(client, "bob")
        alice_key, alice_secret = create_api_key(client, alice, name="admin-key")
        bob_key, bob_secret = create_api_key(client, bob, name="member-key")

        for owner, api_key, secret in ((alice, alice_key, alice_secret), (bob, bob_key, bob_secret)):
            headers = api_key_headers(secret, header=header)
            attempts = [
                ("post", "/api/auth/change-password",
                 {"current_password": "Password123", "new_password": "NewPassword456"}),
                ("get", "/api/auth/api-keys", None),
                ("post", "/api/auth/api-keys", {"name": "should-not-exist", "expires_in_days": 30}),
                ("delete", f"/api/auth/api-keys/{api_key['id']}", None),
                ("get", "/api/admin/overview", None),
                ("get", "/api/admin/users", None),
                ("post", "/api/admin/users",
                 {"username": "ghost", "email": "ghost@example.com", "password": "Password123"}),
                ("patch", f"/api/admin/users/{owner['user']['id']}", {"role": "admin"}),
                ("post", f"/api/admin/users/{owner['user']['id']}/reset-password",
                 {"new_password": "NewPassword456"}),
                ("get", "/api/admin/audit-logs", None),
                ("get", "/api/admin/settings", None),
                ("put", "/api/admin/settings", {"allow_registration": True}),
            ]
            for method, path, payload in attempts:
                resp = client.request(method, path, json=payload, headers=headers)
                assert resp.status_code == 403, (header, method, path, resp.status_code, resp.text)
                if path == "/api/admin/overview" or path == "/api/auth/api-keys":
                    assert "API Key" in resp.json()["detail"], resp.text

            # 被拒后 Key 仍可用，且密码未被修改
            assert client.get("/api/tasks", headers=headers).status_code == 200
            assert login(client, "alice").status_code == 200

        # 禁止的写操作没有落地
        assert client.get("/api/admin/users/ghost", headers=bearer(alice)).status_code in (404, 405)
        admin_users = client.get("/api/admin/users?q=ghost", headers=bearer(alice))
        if admin_users.status_code == 200:
            assert admin_users.json()["total"] == 0, admin_users.text


def test_api_key_cross_tenant_isolation_and_revocation(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        alice_task = create_completed_task(client, alice, title="alice-private")
        alice_key, _ = create_api_key(client, alice, name="alice-key")
        bob_key, bob_secret = create_api_key(client, bob, name="bob-key")
        bob_headers = api_key_headers(bob_secret, header="X-API-Key")

        # 跨租户：B 的 Key 访问 A 的资源统一 404（不泄露存在性）
        for path in (
            f"/api/tasks/{alice_task}",
            f"/api/tasks/{alice_task}/download",
            f"/api/tasks/{alice_task}/source",
        ):
            resp = client.get(path, headers=bob_headers)
            assert resp.status_code == 404, (path, resp.status_code, resp.text)
        assert client.get(f"/api/tasks/{alice_task}/shares", headers=bearer(bob)).status_code == 404

        # 非本人吊销 404
        stolen = client.delete(f"/api/auth/api-keys/{alice_key['id']}", headers=bearer(bob))
        assert stolen.status_code == 404, stolen.text
        assert stolen.json()["detail"] == "API Key not found"
        assert client.get("/api/tasks", headers=bearer(alice)).status_code == 200

        # 本人吊销 200，随后原 Key 立即失效
        revoked = client.delete(f"/api/auth/api-keys/{bob_key['id']}", headers=bearer(bob))
        assert revoked.status_code == 200, revoked.text
        assert revoked.json()["revoked"] == bob_key["id"]

        for headers in (bob_headers, {"Authorization": f"Bearer {bob_secret}"}):
            assert client.get("/api/tasks", headers=headers).status_code == 401
            assert client.get("/api/auth/me", headers=headers).status_code == 401


# --------------------------------------------------------------------------------------
# 只读外部分享链接（契约 §4）
# --------------------------------------------------------------------------------------


def test_share_creation_isolation_and_public_desensitized_view(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice", display_name="Alice")
        bob = register(client, "bob", display_name="Bob")
        task_id, assets = create_completed_task_with_asset(client, alice)
        asset_name = assets[0]

        share = create_share(client, alice, task_id, title="季度技术报告", expires_in_hours=168)
        assert share["id"].startswith("shr_"), share
        assert share["task_id"] == task_id
        assert share["token"] and len(share["token"]) >= 32, share
        assert share["title"] == "季度技术报告"
        assert share["allow_download"] is True
        assert share["revoked_at"] is None and share["is_active"] is True
        assert share["filename"].endswith(".md")
        assert share["view_count"] == 0

        # 跨租户为他人任务创建/查看分享 → 404
        cross_create = client.post(
            f"/api/tasks/{task_id}/shares", json={"title": "hijack"}, headers=bearer(bob)
        )
        assert cross_create.status_code == 404, cross_create.text
        cross_list = client.get(f"/api/tasks/{task_id}/shares", headers=bearer(bob))
        assert cross_list.status_code == 404, cross_list.text
        assert client.get(f"/api/tasks/{task_id}/shares", headers=bearer(alice)).status_code == 200

        # 分享列表租户隔离
        bob_list = client.get("/api/shares", headers=bearer(bob))
        assert bob_list.status_code == 200, bob_list.text
        assert all(item["id"] != share["id"] for item in bob_list.json()["shares"])
        alice_list = client.get("/api/shares", headers=bearer(alice))
        assert alice_list.status_code == 200, alice_list.text
        assert any(item["id"] == share["id"] for item in alice_list.json()["shares"])

        # 仅已完成的文档支持创建分享链接（不存在的任务 → 404）
        assert client.post(
            "/api/tasks/does-not-exist/shares", json={}, headers=bearer(alice)
        ).status_code == 404

        # 公开只读访问：免登录 200，返回 markdown 与 share，且自增 view_count
        public = client.get(f"/api/shares/{share['token']}")
        assert public.status_code == 200, public.text
        body = public.json()
        assert isinstance(body.get("markdown"), str) and body["markdown"], body
        assert asset_name in body["markdown"], body["markdown"]
        public_share = body["share"]
        assert public_share["title"] == "季度技术报告"
        assert public_share["allow_download"] is True
        assert public_share["owner_display_name"].lower() == "alice", public_share
        assert asset_name in (public_share.get("assets") or []), public_share
        assert public_share["view_count"] >= 1, public_share
        assert_public_share_desensitized(public.text, body, alice["user"])

        again = client.get(f"/api/shares/{share['token']}")
        assert again.status_code == 200, again.text
        assert again.json()["share"]["view_count"] > public_share["view_count"]

        # 失效 token → 404（不泄露存在性）
        assert client.get("/api/shares/not-a-real-token").status_code == 404


def test_share_api_key_business_access_allowed(tmp_path: Path) -> None:
    """API Key 属于普通业务 API 范畴：可创建与查看自己的分享。"""
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        task_id = create_completed_task(client, alice)
        _, secret = create_api_key(client, alice)
        key_headers = api_key_headers(secret, header="X-API-Key")

        created = client.post(
            f"/api/tasks/{task_id}/shares",
            json={"title": "API Key 分享", "expires_in_hours": 24},
            headers=key_headers,
        )
        assert created.status_code == 201, created.text
        token = created.json()["share"]["token"]
        assert client.get(f"/api/tasks/{task_id}/shares", headers=key_headers).status_code == 200
        assert client.get(f"/api/shares/{token}").status_code == 200


def test_share_download_permissions_and_markdown_attachment(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        task_id = create_completed_task(client, alice)
        downloadable = create_share(client, alice, task_id, title="可下载", allow_download=True)
        locked = create_share(client, alice, task_id, title="禁下载", allow_download=False)

        ok = client.get(f"/api/shares/{downloadable['token']}/download")
        assert ok.status_code == 200, ok.text
        assert "text/markdown" in ok.headers.get("content-type", "").lower(), ok.headers
        assert "attachment" in ok.headers.get("content-disposition", "").lower(), ok.headers
        assert ok.text.strip(), "下载内容为空"

        blocked = client.get(f"/api/shares/{locked['token']}/download")
        assert blocked.status_code == 403, blocked.text
        assert "下载" in blocked.json()["detail"], blocked.text

        # 无效 token 下载 → 404
        assert client.get("/api/shares/not-a-real-token/download").status_code == 404


def test_share_public_assets_and_path_traversal_guard(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        task_id, assets = create_completed_task_with_asset(client, alice)
        asset_name = assets[0]
        share = create_share(client, alice, task_id)

        asset = client.get(f"/api/shares/{share['token']}/assets/{asset_name}")
        assert asset.status_code == 200, asset.text
        assert asset.headers.get("content-type", "").startswith("image/"), asset.headers

        # 严格路径穿越校验：任何穿越变体都必须 404，且绝不回吐 app.db
        traversal_variants = (
            "../../app.db",
            "..%2F..%2Fapp.db",
            "%2e%2e%2f%2e%2e%2fapp.db",
            "..%5C..%5Capp.db",
            "....//....//app.db",
        )
        for candidate in traversal_variants:
            resp = client.get(f"/api/shares/{share['token']}/assets/{candidate}")
            assert resp.status_code == 404, (candidate, resp.status_code, resp.text[:200])
            assert not resp.content.startswith(b"SQLite format 3"), candidate

        # 不存在的插图 → 404
        assert client.get(f"/api/shares/{share['token']}/assets/not-there.png").status_code == 404
        # 无效 token → 404
        assert client.get(f"/api/shares/nope/assets/{asset_name}").status_code == 404


def test_share_revocation_by_owner_and_admin(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")  # admin
        bob = register(client, "bob")  # member
        alice_task, alice_assets = create_completed_task_with_asset(client, alice)
        alice_share = create_share(client, alice, alice_task)
        bob_task = create_completed_task(client, bob, title="bob-doc")
        bob_share = create_share(client, bob, bob_task, title="Bob 的分享")

        # 非本人（普通成员）撤销 → 404
        denied = client.delete(f"/api/shares/{alice_share['id']}", headers=bearer(bob))
        assert denied.status_code == 404, denied.text
        assert client.get(f"/api/shares/{alice_share['token']}").status_code == 200

        # 本人撤销 → 200，公开访问/下载/插图立即 404
        revoked = client.delete(f"/api/shares/{alice_share['id']}", headers=bearer(alice))
        assert revoked.status_code == 200, revoked.text
        assert revoked.json()["revoked"] == alice_share["id"]
        assert client.get(f"/api/shares/{alice_share['token']}").status_code == 404
        assert client.get(f"/api/shares/{alice_share['token']}/download").status_code == 404
        assert client.get(
            f"/api/shares/{alice_share['token']}/assets/{alice_assets[0]}"
        ).status_code == 404

        # 管理员可撤销他人分享 → 200，随后公开访问 404
        admin_revoke = client.delete(f"/api/shares/{bob_share['id']}", headers=bearer(alice))
        assert admin_revoke.status_code == 200, admin_revoke.text
        assert client.get(f"/api/shares/{bob_share['token']}").status_code == 404

        # 重复撤销与未知 ID → 404
        assert client.delete(f"/api/shares/{bob_share['id']}", headers=bearer(alice)).status_code in (200, 404)
        assert client.delete("/api/shares/shr_000000000000", headers=bearer(alice)).status_code == 404


# --------------------------------------------------------------------------------------
# 管理员 RBAC 与防自锁（契约 §5）
# --------------------------------------------------------------------------------------


def test_admin_routes_require_admin_and_reject_anonymous(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        admin_routes = (
            ("get", "/api/admin/overview", None),
            ("get", "/api/admin/users", None),
            ("post", "/api/admin/users",
             {"username": "carol", "email": "carol@example.com", "password": "Password123"}),
            ("patch", f"/api/admin/users/{alice['user']['id']}", {"role": "member"}),
            ("post", f"/api/admin/users/{alice['user']['id']}/reset-password",
             {"new_password": "NewPassword456"}),
            ("get", "/api/admin/audit-logs", None),
            ("get", "/api/admin/settings", None),
            ("put", "/api/admin/settings", {"allow_registration": False}),
        )

        for method, path, payload in admin_routes:
            anonymous = client.request(method, path, json=payload)
            assert anonymous.status_code == 401, (method, path, anonymous.status_code, anonymous.text)

            member = client.request(method, path, json=payload, headers=bearer(bob))
            assert member.status_code == 403, (method, path, member.status_code, member.text)
            assert "管理员" in member.json()["detail"], member.text

        # 普通成员的管理尝试全部未落地
        assert login(client, "alice").status_code == 200
        assert client.get("/api/health").json()["allow_registration"] is True
        assert client.get("/api/admin/users?q=carol", headers=bearer(alice)).json()["total"] == 0


def test_admin_overview_statistics_structure(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        headers = bearer(alice)
        task_id = create_completed_task(client, alice)
        create_api_key(client, bob, name="bob-ci")
        create_share(client, alice, task_id)

        resp = client.get("/api/admin/overview", headers=headers)
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert set(body) >= {"users", "tasks", "storage", "shares", "api_keys", "system"}, body
        assert {"total", "active", "admins"} <= set(body["users"]), body["users"]
        assert {"total", "completed", "failed", "active", "today"} <= set(body["tasks"]), body["tasks"]
        assert {"used_bytes", "quota_bytes"} <= set(body["storage"]), body["storage"]
        assert "active" in body["shares"] and "active" in body["api_keys"]
        assert "version" in body["system"]
        assert body["system"]["deployment_mode"] == "enterprise"
        assert {name for name in ("markitdown", "docling")} <= set(body["system"]["engines"])

        assert body["users"]["total"] >= 2
        assert body["users"]["admins"] >= 1
        assert body["tasks"]["total"] >= 1
        assert body["tasks"]["completed"] >= 1
        assert body["shares"]["active"] >= 1
        assert body["api_keys"]["active"] >= 1
        assert body["storage"]["quota_bytes"] > 0


def test_admin_user_management_when_registration_is_disabled(tmp_path: Path) -> None:
    with enterprise_client(tmp_path, ALLOW_REGISTRATION="false") as client:
        alice = register(client, "alice")
        assert alice["user"]["role"] == "admin"
        headers = bearer(alice)

        # 公开注册已关闭
        assert client.post("/api/auth/register", json=_register_payload("carol")).status_code == 403

        payload = {
            "username": "bob",
            "email": "bob@example.com",
            "password": "Password123",
            "display_name": "Bob",
            "role": "member",
            "storage_quota_mb": 1024,
            "daily_task_limit": 200,
        }
        created = client.post("/api/admin/users", json=payload, headers=headers)
        assert created.status_code == 201, created.text
        bob = created.json()["user"]
        assert bob["username"] == "bob" and bob["role"] == "member" and bob["is_active"] is True
        assert bob["email"] == "bob@example.com" and bob["display_name"] == "Bob"
        assert "password_hash" not in bob
        assert login(client, "bob").status_code == 200

        duplicate = client.post("/api/admin/users", json=payload, headers=headers)
        assert duplicate.status_code == 409, duplicate.text

        weak = client.post(
            "/api/admin/users", json={**payload, "username": "dave", "email": "dave@example.com", "password": "weak"},
            headers=headers,
        )
        assert weak.status_code in (400, 422), weak.text

        # 搜索过滤
        listed = client.get("/api/admin/users", headers=headers)
        assert listed.status_code == 200, listed.text
        listing = listed.json()
        assert set(listing) >= {"users", "total"}, listing
        assert listing["total"] >= 2
        assert all("password_hash" not in item for item in listing["users"])

        filtered = client.get("/api/admin/users?q=bob", headers=headers)
        assert filtered.status_code == 200, filtered.text
        filtered_body = filtered.json()
        assert filtered_body["total"] >= 1
        assert all("bob" in (item["username"] + item.get("email", "") + (item.get("display_name") or "")).lower()
                   for item in filtered_body["users"]), filtered_body
        assert all(item["username"] != "alice" for item in filtered_body["users"])

        role_filtered = client.get("/api/admin/users?role=admin", headers=headers)
        assert role_filtered.status_code == 200, role_filtered.text
        assert all(item["role"] == "admin" for item in role_filtered.json()["users"])

        # 配额与角色修改立即生效
        patched = client.patch(
            f"/api/admin/users/{bob['id']}",
            json={"storage_quota_mb": 2048, "daily_task_limit": 50, "display_name": "Bob Zhang"},
            headers=headers,
        )
        assert patched.status_code == 200, patched.text
        bob_after = patched.json()["user"]
        assert bob_after["storage_quota_mb"] == 2048 and bob_after["daily_task_limit"] == 50
        assert bob_after["display_name"] == "Bob Zhang"

        bob_me = client.get("/api/auth/me", headers=bearer(login(client, "bob").json()))
        assert bob_me.status_code == 200, bob_me.text
        assert bob_me.json()["user"]["storage_quota_mb"] == 2048
        assert bob_me.json()["user"]["daily_task_limit"] == 50

        promoted = client.patch(f"/api/admin/users/{bob['id']}", json={"role": "admin"}, headers=headers)
        assert promoted.status_code == 200, promoted.text
        assert promoted.json()["user"]["role"] == "admin"
        assert client.get("/api/admin/overview", headers=bearer(login(client, "bob").json())).status_code == 200

        # 配额下限校验
        invalid = client.patch(f"/api/admin/users/{bob['id']}", json={"storage_quota_mb": 0}, headers=headers)
        assert invalid.status_code in (400, 422), invalid.text


def test_admin_cannot_lock_out_self_or_last_admin(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        headers = bearer(alice)
        assert alice["user"]["role"] == "admin" and bob["user"]["role"] == "member"

        deactivate_self = client.patch(
            f"/api/admin/users/{alice['user']['id']}", json={"is_active": False}, headers=headers
        )
        assert deactivate_self.status_code == 400, deactivate_self.text
        assert "不能停用" in deactivate_self.json()["detail"], deactivate_self.text

        demote_self = client.patch(
            f"/api/admin/users/{alice['user']['id']}", json={"role": "member"}, headers=headers
        )
        assert demote_self.status_code == 400, demote_self.text
        assert "不能停用" in demote_self.json()["detail"], demote_self.text

        # 自身仍是活跃管理员，管理后台仍可用
        me = client.get("/api/auth/me", headers=headers).json()["user"]
        assert me["role"] == "admin" and me["is_active"] is True
        assert client.get("/api/admin/overview", headers=headers).status_code == 200

        # 有第二个管理员后，才允许自我降级
        client.patch(f"/api/admin/users/{bob['user']['id']}", json={"role": "admin"}, headers=headers)
        allowed = client.patch(
            f"/api/admin/users/{alice['user']['id']}", json={"role": "member"}, headers=headers
        )
        assert allowed.status_code == 200, allowed.text
        assert allowed.json()["user"]["role"] == "member"

        # 新管理员（bob）同样不能停用最后一个活跃管理员（此时 alice 已是 member，bob 是唯一 admin）
        bob_headers = bearer(login(client, "bob").json())
        last_admin = client.patch(
            f"/api/admin/users/{bob['user']['id']}", json={"role": "member"}, headers=bob_headers
        )
        assert last_admin.status_code == 400, last_admin.text


def test_deactivating_user_immediately_revokes_refresh_token_and_api_key(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        headers = bearer(alice)
        bob_tokens = login(client, "bob").json()
        _, bob_secret = create_api_key(client, bob, name="bob-key")
        bob_key_headers = api_key_headers(bob_secret, header="X-API-Key")

        assert client.get("/api/tasks", headers=bob_key_headers).status_code == 200
        rotated = client.post("/api/auth/refresh", json={"refresh_token": bob_tokens["refresh_token"]})
        assert rotated.status_code == 200, rotated.text
        active_refresh = rotated.json()["refresh_token"]
        assert active_refresh != bob_tokens["refresh_token"]

        deactivated = client.patch(
            f"/api/admin/users/{bob['user']['id']}", json={"is_active": False}, headers=headers
        )
        assert deactivated.status_code == 200, deactivated.text
        assert deactivated.json()["user"]["is_active"] is False

        # refresh_token 与 api_key 立即失效；被停用账号登录被拒
        assert client.post("/api/auth/refresh", json={"refresh_token": active_refresh}).status_code == 401
        assert client.get("/api/tasks", headers=bob_key_headers).status_code in (401, 403)
        assert login(client, "bob").status_code in (401, 403)

        # 重新启用后可登录，旧 refresh_token 仍不可重放
        reactivated = client.patch(
            f"/api/admin/users/{bob['user']['id']}", json={"is_active": True}, headers=headers
        )
        assert reactivated.status_code == 200, reactivated.text
        assert login(client, "bob").status_code == 200
        assert client.post("/api/auth/refresh", json={"refresh_token": active_refresh}).status_code == 401
        assert client.get("/api/tasks", headers=bob_key_headers).status_code in (401, 403)


def test_admin_reset_password_invalidates_sessions(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        headers = bearer(alice)
        bob_tokens = login(client, "bob").json()

        weak = client.post(
            f"/api/admin/users/{bob['user']['id']}/reset-password",
            json={"new_password": "short"},
            headers=headers,
        )
        assert weak.status_code in (400, 422), weak.text

        reset = client.post(
            f"/api/admin/users/{bob['user']['id']}/reset-password",
            json={"new_password": "NewPassword456"},
            headers=headers,
        )
        assert reset.status_code == 200, reset.text
        assert reset.json()["ok"] is True

        assert client.post(
            "/api/auth/refresh", json={"refresh_token": bob_tokens["refresh_token"]}
        ).status_code == 401
        assert login(client, "bob", "Password123").status_code == 401
        assert login(client, "bob", "NewPassword456").status_code == 200

        missing = client.post(
            "/api/admin/users/usr_000000000000/reset-password",
            json={"new_password": "NewPassword456"},
            headers=headers,
        )
        assert missing.status_code == 404, missing.text


def test_admin_audit_logs_record_real_activity(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        bob = register(client, "bob")
        headers = bearer(alice)
        client.patch(f"/api/admin/users/{bob['user']['id']}", json={"daily_task_limit": 300}, headers=headers)

        resp = client.get("/api/admin/audit-logs", headers=headers)
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert set(body) >= {"logs", "total"}, body
        assert isinstance(body["total"], int) and body["total"] >= 1
        logs = body["logs"]
        assert logs, "审计日志为空，管理员操作未被记录"
        for log in logs:
            for field in ("id", "action", "status_code", "created_at", "username"):
                assert field in log, (field, log)

        actions = {str(log["action"]) for log in logs}
        assert any(action.startswith("admin.") for action in actions), actions
        assert any(action.startswith("auth.") for action in actions), actions

        target = next(action for action in sorted(actions) if action.startswith("admin."))
        filtered = client.get("/api/admin/audit-logs", params={"action": target}, headers=headers)
        assert filtered.status_code == 200, filtered.text
        filtered_body = filtered.json()
        assert filtered_body["total"] >= 1
        assert all(log["action"] == target for log in filtered_body["logs"])

        paged = client.get("/api/admin/audit-logs", params={"limit": 1, "offset": 0}, headers=headers)
        assert paged.status_code == 200, paged.text
        assert len(paged.json()["logs"]) <= 1


def test_admin_settings_gate_registration_and_encrypt_global_vlm_key(tmp_path: Path) -> None:
    with enterprise_client(tmp_path) as client:
        alice = register(client, "alice")
        headers = bearer(alice)

        initial = client.get("/api/admin/settings", headers=headers)
        assert initial.status_code == 200, initial.text
        settings_body = initial.json()["settings"]
        for field in (
            "allow_registration",
            "default_user_storage_quota_mb",
            "default_user_daily_task_limit",
            "vlm_enabled",
            "vlm_base_url",
            "vlm_model",
            "vlm_prompt",
            "vlm_api_key_configured",
            "vlm_api_key_hint",
        ):
            assert field in settings_body, (field, settings_body)
        assert settings_body["allow_registration"] is True
        assert settings_body["vlm_api_key_configured"] is False
        assert settings_body["vlm_api_key_hint"] == ""

        # 切换公开注册开关：立即对 /api/health 与 /api/auth/register 生效
        disabled = client.put("/api/admin/settings", json={"allow_registration": False}, headers=headers)
        assert disabled.status_code == 200, disabled.text
        assert disabled.json()["settings"]["allow_registration"] is False
        assert client.get("/api/health").json()["allow_registration"] is False
        blocked = client.post("/api/auth/register", json=_register_payload("carol"))
        assert blocked.status_code == 403, blocked.text

        # 托管 VLM 密钥：加密落盘，响应仅返回脱敏提示，审计/响应绝无明文
        plaintext_key = "test-vlm-secret-9876"
        stored = client.put("/api/admin/settings", json={"vlm_api_key": plaintext_key}, headers=headers)
        assert stored.status_code == 200, stored.text
        stored_settings = stored.json()["settings"]
        assert stored_settings["vlm_api_key_configured"] is True, stored_settings
        assert stored_settings["vlm_api_key_hint"].endswith("9876"), stored_settings
        assert plaintext_key not in stored.text, "PUT 响应回显了 VLM 明文密钥"
        assert "9876" == stored_settings["vlm_api_key_hint"][-4:]

        fetched = client.get("/api/admin/settings", headers=headers)
        assert fetched.status_code == 200, fetched.text
        assert fetched.json()["settings"]["vlm_api_key_configured"] is True
        assert plaintext_key not in fetched.text, "GET 响应回显了 VLM 明文密钥"

        # 传空字符串：保留已加密密钥
        kept = client.put("/api/admin/settings", json={"vlm_api_key": ""}, headers=headers)
        assert kept.status_code == 200, kept.text
        assert kept.json()["settings"]["vlm_api_key_configured"] is True

        # 传 __CLEAR__：清除密钥
        cleared = client.put("/api/admin/settings", json={"vlm_api_key": "__CLEAR__"}, headers=headers)
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["settings"]["vlm_api_key_configured"] is False
        assert cleared.json()["settings"]["vlm_api_key_hint"] == ""

        # 私网 / 云元数据 VLM Base URL 必须被 SSRF 校验拒绝，且不落盘
        for private_url in ("http://169.254.169.254/v1", "http://127.0.0.1:8000/v1"):
            rejected = client.put(
                "/api/admin/settings",
                json={"vlm_enabled": True, "vlm_base_url": private_url, "vlm_model": "probe-model"},
                headers=headers,
            )
            assert rejected.status_code == 400, (private_url, rejected.status_code, rejected.text)
            persisted = client.get("/api/admin/settings", headers=headers).json()["settings"]
            assert persisted["vlm_base_url"] != private_url, persisted

        # 审计日志中同样不得出现明文密钥
        audit = client.get("/api/admin/audit-logs", params={"limit": 50}, headers=headers)
        assert audit.status_code == 200, audit.text
        assert plaintext_key not in audit.text, "审计日志泄露 VLM 明文密钥"

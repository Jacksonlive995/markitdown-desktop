"""Phase 3 生产级可观测、可信反代与静态托管测试集。

契约来源：``contracts/phase3-production-ops.md``（LOCKED v4.0-phase3）。

覆盖范围（只断言契约明文声明的行为，不断言内部实现）：

1. ``GET /api/health/live``：免鉴权 200 + ``{"status": "alive", "version": ...}``；
2. ``GET /api/health/ready``：200 + ``checks.database == "ok"`` / ``checks.storage == "ok"``；
3. ``X-Request-ID``：缺省自动生成、合法值原样透传、非法值（含 CR/LF、超长、空格）丢弃并替换；
4. ``TRUSTED_PROXIES``：未配置时伪造 ``X-Forwarded-For`` 不能绕过登录限流；
   配置可信反代后不同真实 IP 拥有独立限流桶；
5. ``SERVE_STATIC_DIR``：``/``、静态资源、SPA 回退、``/api/*`` 严格 404 JSON、路径穿防护；
6. 启动 ``lifespan`` 清扫 ``DATA_DIR`` 下 ``.upload-*`` / ``.download-*`` 孤儿目录，正常数据无损。

隔离策略：每个测试用 ``tmp_path`` 作为独立 ``DATA_DIR`` 并通过 ``Settings`` + ``create_app``
构建全新应用，测试之间不共享数据库、限流器与文件系统。
"""

from __future__ import annotations

import json
import os
import re
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

import pytest
from fastapi.testclient import TestClient

# --------------------------------------------------------------------------------------
# 应用构建辅助（零 sys.modules 污染；显式清空易漂移配置，避免开发者本机 .env 干扰）
# --------------------------------------------------------------------------------------

BASE_ENV = {
    "DEPLOYMENT_MODE": "enterprise",
    "ALLOW_REGISTRATION": "true",
    "ALLOW_PRIVATE_URLS": "false",
    "RATE_LIMIT_ENABLED": "false",
    "API_TOKEN": "",
    "TRUSTED_PROXIES": "",
    "SERVE_STATIC_DIR": "",
}

SAFE_REQUEST_ID = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


@contextmanager
def phase3_client(
    tmp_path: Path,
    *,
    client_addr: tuple[str, int] | None = None,
    data_dir: Path | None = None,
    **overrides: str,
) -> Iterator[TestClient]:
    """以独立 ``DATA_DIR`` 构建全新应用实例；``client_addr`` 显式模拟直连 socket peer IP。"""
    from app.config import Settings
    from app.main import create_app

    backup = dict(os.environ)
    target = data_dir if data_dir is not None else (tmp_path / "data")
    target.mkdir(parents=True, exist_ok=True)
    env = {**BASE_ENV, "DATA_DIR": str(target)}
    env.update({key: str(value) for key, value in overrides.items()})
    os.environ.update(env)
    try:
        settings = Settings()
        app = create_app(settings=settings)
        kwargs = {"client": client_addr} if client_addr is not None else {}
        with TestClient(app, **kwargs) as client:
            yield client
    finally:
        os.environ.clear()
        os.environ.update(backup)


def _make_static_site(root: Path) -> Path:
    """构造一个最小前端产物目录：``index.html`` + ``assets/app.js``。"""
    dist = root / "dist"
    (dist / "assets").mkdir(parents=True, exist_ok=True)
    (dist / "index.html").write_text(
        "<!doctype html><html><head><title>SPA</title></head>"
        "<body><div id='root'>SPA-INDEX-MARKER</div></body></html>",
        encoding="utf-8",
    )
    (dist / "assets" / "app.js").write_text("console.log('SPA-ASSET-MARKER');\n", encoding="utf-8")
    return dist


LOGIN_PAYLOAD = {"identifier": "phase3-ghost-user", "password": "WrongPassword123"}


def _attempt_login(client: TestClient, forwarded_for: str):
    return client.post(
        "/api/auth/login",
        json=LOGIN_PAYLOAD,
        headers={"X-Forwarded-For": forwarded_for},
    )


# --------------------------------------------------------------------------------------
# 2.1 / 2.2 探针接口
# --------------------------------------------------------------------------------------


def test_health_live_is_public_and_stable(tmp_path: Path) -> None:
    """Liveness 探针免鉴权，返回 200 与固定状态词。"""
    with phase3_client(tmp_path) as client:
        resp = client.get("/api/health/live")

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "alive"
    assert isinstance(body["version"], str) and body["version"]


def test_health_ready_reports_database_and_storage(tmp_path: Path) -> None:
    """Readiness 探针校验数据库与存储可写，正常时为 200 且两项均为 ok。"""
    with phase3_client(tmp_path) as client:
        resp = client.get("/api/health/ready")

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["status"] == "ready"
    assert body["checks"]["database"] == "ok"
    assert body["checks"]["storage"] == "ok"


# --------------------------------------------------------------------------------------
# 2.3 X-Request-ID 追踪头
# --------------------------------------------------------------------------------------


def test_request_id_generated_when_client_omits_header(tmp_path: Path) -> None:
    """未传 X-Request-ID 时，服务端为每个响应（含 404）生成合法安全 ID。"""
    with phase3_client(tmp_path) as client:
        ok = client.get("/api/health/live")
        missing = client.get("/api/definitely-not-a-route")

    for resp in (ok, missing):
        generated = resp.headers.get("X-Request-ID")
        assert generated, f"响应缺少 X-Request-ID 头（status={resp.status_code}）"
        assert SAFE_REQUEST_ID.match(generated), f"生成的 ID 不安全: {generated!r}"


def test_request_id_valid_value_is_passed_through(tmp_path: Path) -> None:
    """合法 X-Request-ID 原样透传，便于跨服务全链路追踪。"""
    trace_id = "req-abc_123.4"
    with phase3_client(tmp_path) as client:
        resp = client.get("/api/health/live", headers={"X-Request-ID": trace_id})

    assert resp.status_code == 200, resp.text
    assert resp.headers.get("X-Request-ID") == trace_id


@pytest.mark.parametrize(
    "unsafe_id",
    [
        "req with spaces",
        "bad!id#chars",
        "<script>alert(1)</script>",
        "x" * 65,
        "../etc/passwd",
        "abc\ndef",
        "abc\rdef",
    ],
)
def test_request_id_unsafe_values_are_replaced(tmp_path: Path, unsafe_id: str) -> None:
    """非法或含 CR/LF 的 X-Request-ID 绝不回显（防响应头注入），改用服务端生成的 ID。"""
    with phase3_client(tmp_path) as client:
        resp = client.get("/api/health/live", headers={"X-Request-ID": unsafe_id})

    assert resp.status_code == 200, resp.text
    echoed = resp.headers.get("X-Request-ID")
    assert echoed, "非法输入时也必须返回服务端生成的 X-Request-ID"
    assert echoed != unsafe_id
    assert SAFE_REQUEST_ID.match(echoed), f"替换后的 ID 不安全: {echoed!r}"


# --------------------------------------------------------------------------------------
# 1. TRUSTED_PROXIES：X-Forwarded-For 只在可信反代后生效（防伪造绕过限流）
# --------------------------------------------------------------------------------------


def test_forwarded_for_cannot_bypass_rate_limit_without_trusted_proxies(tmp_path: Path) -> None:
    """未配置 TRUSTED_PROXIES 时直连 IP 是唯一限流主体，伪造不同 XFF 仍需触发 429。"""
    with phase3_client(
        tmp_path,
        client_addr=("198.51.100.7", 50000),
        TRUSTED_PROXIES="",
        RATE_LIMIT_ENABLED="true",
        RATE_LIMIT_AUTH_PER_MIN="2",
    ) as client:
        codes = [_attempt_login(client, f"203.0.113.{i}").status_code for i in range(10, 13)]

    assert codes[:2] == [401, 401], f"前两次无效登录应为 401，实际 {codes}"
    assert codes[2] == 429, f"伪造 XFF 绕过了登录限流，实际 {codes}"


def test_trusted_proxy_uses_forwarded_for_per_client_bucket(tmp_path: Path) -> None:
    """可信反代后按 XFF 真实客户端 IP 分桶：不同 IP 互不干扰，同一 IP 独立触发 429。"""
    with phase3_client(
        tmp_path,
        client_addr=("127.0.0.1", 50000),
        TRUSTED_PROXIES="127.0.0.1",
        RATE_LIMIT_ENABLED="true",
        RATE_LIMIT_AUTH_PER_MIN="2",
    ) as client:
        first = [_attempt_login(client, "203.0.113.10").status_code for _ in range(2)]
        second = [_attempt_login(client, "203.0.113.20").status_code for _ in range(2)]
        first_again = _attempt_login(client, "203.0.113.10").status_code
        second_again = _attempt_login(client, "203.0.113.20").status_code

    assert first == [401, 401], f"真实 IP A 的前两次请求应放行，实际 {first}"
    assert second == [401, 401], f"真实 IP B 的独立限流桶被污染，实际 {second}"
    assert first_again == 429, "真实 IP A 超过额度后应 429"
    assert second_again == 429, "真实 IP B 超过额度后应 429"


# --------------------------------------------------------------------------------------
# 1. SERVE_STATIC_DIR：单进程同源托管 + SPA 回退 + /api/* 不吞 404
# --------------------------------------------------------------------------------------


def test_static_dir_serves_index_assets_and_spa_fallback(tmp_path: Path) -> None:
    """静态目录：``/`` 与静态资源命中真实文件，未知前端路由回退 index.html。"""
    dist = _make_static_site(tmp_path)
    with phase3_client(tmp_path, SERVE_STATIC_DIR=str(dist)) as client:
        index = client.get("/")
        asset = client.get("/assets/app.js")
        share = client.get("/s/some-share-token")

    assert index.status_code == 200, index.text
    assert "SPA-INDEX-MARKER" in index.text
    assert "text/html" in index.headers.get("content-type", "")

    assert asset.status_code == 200, asset.text
    assert "SPA-ASSET-MARKER" in asset.text
    assert "javascript" in asset.headers.get("content-type", "")

    assert share.status_code == 200, share.text
    assert "SPA-INDEX-MARKER" in share.text


def test_static_dir_never_swallows_api_404(tmp_path: Path) -> None:
    """``/api/*`` 未知路由必须返回 404 JSON，绝不回退 index.html（避免前端欺骗 API 客户端）。"""
    dist = _make_static_site(tmp_path)
    with phase3_client(tmp_path, SERVE_STATIC_DIR=str(dist)) as client:
        # 先确认静态托管确实生效，避免「没挂静态目录」导致的假通过
        assert client.get("/").status_code == 200
        resp = client.get("/api/nonexistent-endpoint")

    assert resp.status_code == 404, resp.text
    assert "application/json" in resp.headers.get("content-type", "")
    body = json.loads(resp.text)
    assert "detail" in body
    assert "SPA-INDEX-MARKER" not in resp.text


@pytest.mark.parametrize(
    "traversal_path",
    [
        "/../secret.txt",
        "/%2e%2e/secret.txt",
        "/%2e%2e%2fsecret.txt",
        "/assets/../../secret.txt",
        "/assets/%2e%2e%2f%2e%2e%2fsecret.txt",
    ],
)
def test_static_dir_blocks_path_traversal(tmp_path: Path, traversal_path: str) -> None:
    """路径穿越不得泄露静态目录之外的文件。"""
    dist = _make_static_site(tmp_path)
    secret = tmp_path / "secret.txt"
    secret.write_text("OUTSIDE-STATIC-MARKER", encoding="utf-8")

    with phase3_client(tmp_path, SERVE_STATIC_DIR=str(dist)) as client:
        # 先确认静态托管确实生效，避免「没挂静态目录」导致的假通过
        assert client.get("/").status_code == 200
        resp = client.get(traversal_path)

    assert "OUTSIDE-STATIC-MARKER" not in resp.text, f"路径穿越泄露了目录外文件: {traversal_path}"


# --------------------------------------------------------------------------------------
# 2.4 启动孤儿临时目录清扫
# --------------------------------------------------------------------------------------


def test_lifespan_cleans_orphan_temp_dirs_but_keeps_data(tmp_path: Path) -> None:
    """启动时清扫上次异常中断残留的 ``.upload-*`` / ``.download-*``，正常数据毫发无损。"""
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True)
    orphans = []
    for name in (".upload-orphan-residue", ".download-orphan-residue"):
        orphan = data_dir / name
        orphan.mkdir()
        (orphan / "partial.bin").write_text("stale", encoding="utf-8")
        orphans.append(orphan)

    tasks_dir = data_dir / "tasks"
    tasks_dir.mkdir()
    keep = tasks_dir / "keep.md"
    keep.write_text("# keep me", encoding="utf-8")

    with phase3_client(tmp_path, data_dir=data_dir) as client:
        assert client.get("/api/health/live").status_code == 200
        for orphan in orphans:
            assert not orphan.exists() or not any(orphan.iterdir()), f"孤儿目录未被清扫: {orphan}"
        assert tasks_dir.is_dir(), "启动清扫误删了正常 tasks/ 目录"
        assert keep.read_text(encoding="utf-8") == "# keep me", "启动清扫误改了正常任务文件"

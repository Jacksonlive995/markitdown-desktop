#!/usr/bin/env python3
"""生产上线前一键预检（Production Preflight）。

依据 ``contracts/phase3-production-ops.md`` 第 3.4 节，上线前必须一键确认：

1. Phase 1 / Phase 2 契约与安全静态门禁（``scripts/verify_phase*_security.py``）均为绿灯；
2. 生产部署核心资产存在且结构健全（``docker-compose.yml``、``deploy/nginx.conf``、
   ``deploy/Dockerfile.frontend``、``backend/Dockerfile``、``.env.production.example``）；
3. 传入 ``--env-file`` 时校验生产配置安全基线：``DEPLOYMENT_MODE=enterprise``、
   ``JWT_SECRET`` 非空且 ≥ 32 字节且非弱口令、``SSRF_PROTECTION`` 未关闭、
   ``ALLOW_PRIVATE_URLS`` 未开启。

用法：
    python scripts/preflight_production.py
    python scripts/preflight_production.py --env-file .env.production

退出码：``0`` 全部通过（可上线）；``1`` 任一检查失败。纯标准库实现，无需虚拟环境依赖。
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

SECURITY_GATES = (
    "scripts/verify_phase1_security.py",
    "scripts/verify_phase2_security.py",
)

TRUTHY = {"1", "true", "yes", "on"}
FALSY = {"0", "false", "no", "off"}

# 常见弱口令 / 占位符：生产 JWT_SECRET 命中即视为未完成配置
WEAK_SECRET_VALUES = {
    "changeme",
    "change-me",
    "change_me",
    "secret",
    "secrets",
    "jwt_secret",
    "jwtsecret",
    "jwt-secret",
    "password",
    "passw0rd",
    "admin",
    "test",
    "dev",
    "develop",
    "development",
    "production",
    "staging",
    "example",
    "placeholder",
    "your-secret-key",
    "your_secret_key",
}
WEAK_SECRET_MARKERS = ("changeme", "change-me", "change_me", "placeholder", "your-secret", "your_secret",
                       "replace-me", "replace_me", "example-secret", "not-secure")


@dataclass
class Result:
    """单条检查结果。``detail`` 仅在失败（或需要说明）时打印。"""

    name: str
    ok: bool
    detail: str = ""


def _run_security_gates() -> list[Result]:
    results: list[Result] = []
    for relative in SECURITY_GATES:
        script = REPO_ROOT / relative
        if not script.is_file():
            results.append(Result(relative, False, "门禁脚本不存在"))
            continue
        completed = subprocess.run(
            [sys.executable, str(script)],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if completed.returncode == 0:
            results.append(Result(relative, True))
        else:
            tail = (completed.stdout or "").strip().splitlines()[-5:]
            detail = f"exit={completed.returncode} " + " | ".join(tail)
            results.append(Result(relative, False, detail.strip()))
    return results


def _validate_compose(text: str) -> str | None:
    for token in ("services:", "backend:", "web:", "volumes:"):
        if token not in text:
            return f"缺少必备片段 {token!r}"
    return None


def _validate_nginx(text: str) -> str | None:
    if text.count("{") != text.count("}"):
        return "花括号不配对：likely 语法损坏"
    for token in ("location /api/", "proxy_pass", "try_files"):
        if token not in text:
            return f"缺少必备指令 {token!r}"
    return None


def _validate_frontend_dockerfile(text: str) -> str | None:
    stages = [line for line in text.splitlines() if line.strip().upper().startswith("FROM ")]
    if len(stages) < 2:
        return "前端镜像应为多阶段构建（至少 2 个 FROM）"
    if "nginx" not in text.lower():
        return "前端运行阶段应基于 Nginx 托管静态产物"
    return None


def _validate_backend_dockerfile(text: str) -> str | None:
    instructions = [
        line.strip()
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    if not instructions or not instructions[0].upper().startswith("FROM "):
        return "Dockerfile 首条指令必须是 FROM"
    if not any(line.upper().startswith(("CMD ", "ENTRYPOINT ")) for line in instructions):
        return "Dockerfile 缺少 CMD/ENTRYPOINT 启动指令"
    return None


def _validate_env_template(text: str) -> str | None:
    values = parse_env_text(text)
    required = ("DEPLOYMENT_MODE", "REQUIRE_EXPLICIT_JWT_SECRET", "TRUSTED_PROXIES",
                "SSRF_PROTECTION", "ALLOW_PRIVATE_URLS", "LOG_FORMAT")
    missing = [key for key in required if key not in values]
    if missing:
        return "缺少配置项 " + ", ".join(missing)
    if values["DEPLOYMENT_MODE"].strip().lower() != "enterprise":
        return "DEPLOYMENT_MODE 必须为 enterprise"
    return None


DEPLOY_ASSETS = (
    ("docker-compose.yml", _validate_compose),
    ("deploy/nginx.conf", _validate_nginx),
    ("deploy/Dockerfile.frontend", _validate_frontend_dockerfile),
    ("backend/Dockerfile", _validate_backend_dockerfile),
    (".env.production.example", _validate_env_template),
)


def _check_deploy_assets() -> list[Result]:
    results: list[Result] = []
    for relative, validator in DEPLOY_ASSETS:
        path = REPO_ROOT / relative
        if not path.is_file():
            results.append(Result(relative, False, "文件不存在"))
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        if not text.strip():
            results.append(Result(relative, False, "文件为空"))
            continue
        problem = validator(text)
        results.append(Result(relative, problem is None, problem or ""))
    return results


def parse_env_text(text: str) -> dict[str, str]:
    """解析 ``.env`` 文本为 ``KEY -> VALUE``（忽略注释与空行，兼容引号与 export 前缀）。"""
    values: dict[str, str] = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export ") or line.startswith("export\t"):
            line = line[len("export "):].strip()
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if not key:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
            value = value[1:-1]
        else:
            value = value.split(" #", 1)[0].strip()
        values[key.upper()] = value
    return values


def _is_weak_secret(value: str) -> bool:
    candidate = value.strip()
    lowered = candidate.lower()
    if lowered in WEAK_SECRET_VALUES:
        return True
    if any(marker in lowered for marker in WEAK_SECRET_MARKERS):
        return True
    # 形如 "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" / "abababab..." 的无熵占位值
    return len(set(candidate)) <= 2


def _env_check(env_file: Path) -> list[Result]:
    if not env_file.is_file():
        return [Result(str(env_file), False, "指定的 --env-file 不存在")]

    values = parse_env_text(env_file.read_text(encoding="utf-8", errors="replace"))
    label = str(env_file)
    results: list[Result] = []

    mode = values.get("DEPLOYMENT_MODE", "").strip().lower()
    if not mode:
        results.append(Result(f"{label}: DEPLOYMENT_MODE=enterprise", False, "缺少 DEPLOYMENT_MODE"))
    elif mode != "enterprise":
        results.append(Result(f"{label}: DEPLOYMENT_MODE=enterprise", False, f"实际为 {mode}"))
    else:
        results.append(Result(f"{label}: DEPLOYMENT_MODE=enterprise", True))

    secret = values.get("JWT_SECRET", "")
    if not secret.strip():
        results.append(Result(f"{label}: JWT_SECRET 强随机（≥32 字节）", False, "JWT_SECRET 为空"))
    elif len(secret.encode("utf-8")) < 32:
        results.append(Result(f"{label}: JWT_SECRET 强随机（≥32 字节）", False,
                              f"仅 {len(secret.encode('utf-8'))} 字节"))
    elif _is_weak_secret(secret):
        results.append(Result(f"{label}: JWT_SECRET 强随机（≥32 字节）", False, "命中断言为弱口令/占位符"))
    else:
        results.append(Result(f"{label}: JWT_SECRET 强随机（≥32 字节）", True))

    ssrf = values.get("SSRF_PROTECTION", "").strip().lower()
    if ssrf in FALSY:
        results.append(Result(f"{label}: SSRF_PROTECTION 未关闭", False, f"SSRF_PROTECTION={ssrf}"))
    else:
        results.append(Result(f"{label}: SSRF_PROTECTION 未关闭", True,
                              "未显式设置（enterprise 模式默认开启）" if not ssrf else ""))

    private = values.get("ALLOW_PRIVATE_URLS", "").strip().lower()
    if private in TRUTHY:
        results.append(Result(f"{label}: ALLOW_PRIVATE_URLS 未开启", False, f"ALLOW_PRIVATE_URLS={private}"))
    else:
        results.append(Result(f"{label}: ALLOW_PRIVATE_URLS 未开启", True))
    return results


def run_preflight(env_file: Path | None) -> list[Result]:
    sections: list[tuple[str, list[Result]]] = [
        ("[1/3] Phase 1/2 安全门禁", _run_security_gates()),
        ("[2/3] 生产部署资产", _check_deploy_assets()),
    ]
    if env_file is not None:
        sections.append(("[3/3] 生产环境配置基线", _env_check(env_file)))
    else:
        sections.append(("[3/3] 生产环境配置基线", [
            Result("--env-file 未提供", True, "跳过配置基线（上线前请用真实 .env.production 复跑）"),
        ]))

    results: list[Result] = []
    for title, section_results in sections:
        print(title)
        for result in section_results:
            status = "PASS" if result.ok else "FAIL"
            print(f"  [{status}] {result.name}")
            if result.detail:
                print(f"         {result.detail}")
        results.extend(section_results)
        print()
    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="MarkItDown Enterprise Studio 生产上线前预检")
    parser.add_argument("--env-file", type=Path, default=None,
                        help="生产 .env 文件路径（如 .env.production），用于校验配置安全基线")
    args = parser.parse_args(argv)

    if hasattr(sys.stdout, "reconfigure"):
        # Windows 控制台默认 GBK，中文明细需强制 UTF-8 输出
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    print("=" * 68)
    print(" MarkItDown Enterprise Studio — Production Preflight")
    print("=" * 68)
    print()

    results = run_preflight(args.env_file)
    failed = [result for result in results if not result.ok]

    print("-" * 68)
    if failed:
        print(f"RESULT: FAIL — {len(failed)}/{len(results)} 项未通过，禁止上线。")
        for result in failed:
            print(f"  - {result.name}" + (f": {result.detail}" if result.detail else ""))
        print("-" * 68)
        return 1
    print(f"RESULT: PASS — {len(results)}/{len(results)} 项通过，可以上线。")
    print("-" * 68)
    return 0


if __name__ == "__main__":
    sys.exit(main())

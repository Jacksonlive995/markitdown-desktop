#!/usr/bin/env python3
"""Phase 1 契约与安全静态门禁（Quality Gate）。

依据 ``contracts/phase1-enterprise-auth-isolation.md`` 对仓库做只读静态检查：

1. 禁止硬编码真实密钥，禁止明显弱默认 / 字面量 ``JWT_SECRET``；
2. 禁止前端引入外部不可控 ``<script src="http...">`` 或公共 CDN；
3. 禁止前端把长效 ``accessToken`` 拼进 URL 查询参数（企业模式只允许短时效 ticket）；
4. 校验 Phase 1 关键契约文件与模块存在性。

用法：``python scripts/verify_phase1_security.py``

退出码：``0`` 通过；``1`` 存在违规（逐条打印 ``路径:行号: [规则] 说明``）。
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

BACKEND_APP_DIR = REPO_ROOT / "backend" / "app"
FRONTEND_SRC_DIR = REPO_ROOT / "frontend" / "src"
FRONTEND_INDEX = REPO_ROOT / "frontend" / "index.html"

BACKEND_SUFFIXES = {".py"}
FRONTEND_SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".html", ".css"}

REQUIRED_FILES = (
    "contracts/phase1-enterprise-auth-isolation.md",
    "backend/app/config.py",
    "backend/app/db.py",
    "backend/app/security.py",
    "backend/app/main.py",
    "frontend/src/api.ts",
    "frontend/src/stores/auth-store.ts",
    "frontend/src/components/AuthScreen.tsx",
    "frontend/src/components/AccountModal.tsx",
)

# 真实密钥指纹（命中即硬编码泄露）
SECRET_FORMAT_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bsk-[A-Za-z0-9_\-]{20,}\b"), "疑似硬编码 OpenAI 风格 API Key"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "疑似硬编码 AWS Access Key"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"), "疑似硬编码 GitHub Token"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9\-]{10,}\b"), "疑似硬编码 Slack Token"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"), "疑似硬编码私钥"),
    (
        re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b"),
        "疑似硬编码 JWT",
    ),
)

# 密钥类字段名 -> 禁止出现字面量默认值
SECRET_FIELD_ASSIGN = re.compile(
    r"(?i)\b(jwt_secret|secret_key|signing_key|admin_bootstrap_password|bootstrap_password|"
    r"vlm_api_key|api_key|access_key)\b\s*[:=]\s*(?P<value>.+)$"
)

ENV_LOOKUP_HINTS = (
    "getenv",
    "environ",
    "settings.",
    "config.",
    "os.getenv",
    "${",
    "process.env",
    "Field(",
    "field(",
    ".get(",
    "None",
    "null",
)

WEAK_SECRET_LITERALS = {
    "secret",
    "secretkey",
    "secret-key",
    "changeme",
    "change-me",
    "change_me",
    "dev-secret",
    "dev_secret",
    "devsecret",
    "supersecret",
    "super-secret",
    "your-secret-key",
    "your_secret_key",
    "your-jwt-secret",
    "jwt-secret",
    "jwt_secret",
    "password123",
    "password",
    "admin123",
    "test-secret",
    "test_secret",
    "local-dev-secret",
}

WEAK_SECRET_ASSIGN = re.compile(
    r"(?i)\b\w*(?:secret|password|token|api_key)\w*\s*[:=]\s*[\"'](?P<value>[^\"']{1,64})[\"']"
)

# 前端外部不可控资源
EXTERNAL_SCRIPT_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"<script[^>]*\bsrc\s*=\s*[\"']https?://", re.IGNORECASE),
        "禁止引入外部 <script src=\"http(s)://...\">（CDN 供应链风险）",
    ),
    (
        re.compile(r"\bfrom\s+[\"']https?://", re.IGNORECASE),
        "禁止从外部 http(s) URL 直接 import 前端模块",
    ),
    (
        re.compile(
            r"cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com|esm\.sh|"
            r"cdn\.tailwindcss\.com|ajax\.googleapis\.com|fonts\.googleapis\.com|code\.jquery\.com",
            re.IGNORECASE,
        ),
        "禁止引用公共 CDN 资源",
    ),
)

# 长效 access_token 进入 URL（只允许短时效 ticket）
TOKEN_IN_URL_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(
            r"[?&](?:token|access_token|auth)=\$\{[^}\n]*accessToken|"
            r"accessToken[^;\n]{0,80}[?&](?:token|access_token)="
        ),
        "accessToken 被拼进 URL 查询参数（企业模式只允许短时效 ticket）",
    ),
    (
        re.compile(
            r"searchParams\.(?:set|append)\(\s*[\"'](?:token|access_token)[\"'][^)\n]*accessToken|"
            r"URLSearchParams[^\n]{0,120}accessToken[^\n]{0,120}[\"'](?:token|access_token)[\"']"
        ),
        "accessToken 被写入 URLSearchParams（企业模式只允许短时效 ticket）",
    ),
    (
        re.compile(r"(?:location\.href|window\.open|\.src\s*=)[^;\n]{0,160}accessToken"),
        "accessToken 被用于导航/资源 URL",
    ),
)


@dataclass(frozen=True)
class Violation:
    path: Path
    line: int
    rule: str
    message: str

    def render(self) -> str:
        try:
            rel = self.path.relative_to(REPO_ROOT)
        except ValueError:
            rel = self.path
        return f"{rel}:{self.line}: [{self.rule}] {self.message}"


def _iter_files(root: Path, suffixes: set[str]) -> list[Path]:
    if not root.is_dir():
        return []
    return sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in suffixes)


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="replace")


def _line_of(text: str, offset: int) -> int:
    return text.count("\n", 0, offset) + 1


def _scan_regexes(
    paths: list[Path],
    rules: tuple[tuple[re.Pattern[str], str], ...],
    rule_tag: str,
) -> list[Violation]:
    found: list[Violation] = []
    for path in paths:
        text = _read(path)
        for pattern, message in rules:
            for match in pattern.finditer(text):
                found.append(Violation(path, _line_of(text, match.start()), rule_tag, message))
    return found


def check_required_files() -> list[Violation]:
    return [
        Violation(REPO_ROOT / rel, 1, "missing-file", "Phase 1 契约要求的关键文件不存在")
        for rel in REQUIRED_FILES
        if not (REPO_ROOT / rel).is_file()
    ]


def scan_backend_secrets() -> list[Violation]:
    found: list[Violation] = []
    for path in _iter_files(BACKEND_APP_DIR, BACKEND_SUFFIXES):
        for line_no, line in enumerate(_read(path).splitlines(), start=1):
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue

            for pattern, message in SECRET_FORMAT_RULES:
                if pattern.search(line):
                    found.append(Violation(path, line_no, "hardcoded-secret", message))

            assign = SECRET_FIELD_ASSIGN.search(line)
            if assign:
                value = assign.group("value").strip()
                lowered = value.lower()
                skip = any(hint.lower() in lowered for hint in ENV_LOOKUP_HINTS)
                literals = [lit for lit in re.findall(r"[\"']([^\"']*)[\"']", value) if lit]
                if literals and not skip:
                    found.append(
                        Violation(
                            path,
                            line_no,
                            "literal-secret-default",
                            f"字段 {assign.group(1)} 使用了字面量默认值，必须从环境变量/配置文件读取",
                        )
                    )

            weak = WEAK_SECRET_ASSIGN.search(line)
            if weak and weak.group("value").strip().lower().replace("_", "-") in WEAK_SECRET_LITERALS:
                found.append(
                    Violation(
                        path,
                        line_no,
                        "weak-secret-default",
                        f"疑似弱默认密钥字面量 {weak.group('value')!r}",
                    )
                )
    return found


def scan_frontend_external_assets() -> list[Violation]:
    paths = _iter_files(FRONTEND_SRC_DIR, FRONTEND_SUFFIXES)
    if FRONTEND_INDEX.is_file():
        paths.append(FRONTEND_INDEX)
    return _scan_regexes(paths, EXTERNAL_SCRIPT_RULES, "external-cdn")


def scan_frontend_token_in_url() -> list[Violation]:
    paths = _iter_files(FRONTEND_SRC_DIR, FRONTEND_SUFFIXES)
    return _scan_regexes(paths, TOKEN_IN_URL_RULES, "token-in-url")


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        # Windows 控制台默认 GBK，中文违规说明需强制 UTF-8 输出
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    scanned = (
        len(_iter_files(BACKEND_APP_DIR, BACKEND_SUFFIXES))
        + len(_iter_files(FRONTEND_SRC_DIR, FRONTEND_SUFFIXES))
        + (1 if FRONTEND_INDEX.is_file() else 0)
    )

    violations: list[Violation] = []
    violations += check_required_files()
    violations += scan_backend_secrets()
    violations += scan_frontend_external_assets()
    violations += scan_frontend_token_in_url()

    for violation in sorted(violations, key=lambda item: (str(item.path), item.line, item.rule)):
        print(violation.render())

    if violations:
        print(f"\nFAIL: Phase 1 安全门禁未通过，共 {len(violations)} 项违规（已扫描 {scanned} 个文件）。")
        return 1

    print(f"PASS: Phase 1 安全门禁通过（已扫描 {scanned} 个文件）。")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Phase 2 契约与安全静态门禁（Quality Gate）。

依据 ``contracts/phase2-admin-apikeys-sharing.md``（LOCKED v4.0-phase2）做只读静态检查，
与 ``scripts/verify_phase1_security.py`` 互补（Phase 1 门禁继续保持绿灯）：

1. Phase 2 契约要求的后端/前端关键文件必须存在；
2. 禁止硬编码 Fernet 密钥（托管 VLM 密钥必须由 ``signing_key`` 派生加密，不得落字面量）；
3. 禁止硬编码真实密钥（复用 Phase 1 的密钥指纹规则），禁止仓库内出现完整 ``mkd_live_`` 明文 Key；
4. 禁止前端使用不安全 ``dangerouslySetInnerHTML`` / ``innerHTML`` 赋值渲染未清洗 HTML。

用法：``python scripts/verify_phase2_security.py``

退出码：``0`` 通过；``1`` 存在违规（逐条打印 ``路径:行号: [规则] 说明``）。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import verify_phase1_security as phase1  # noqa: E402  (同目录脚本，复用扫描原语与密钥指纹)

REPO_ROOT = phase1.REPO_ROOT
BACKEND_APP_DIR = phase1.BACKEND_APP_DIR
FRONTEND_SRC_DIR = phase1.FRONTEND_SRC_DIR
FRONTEND_INDEX = phase1.FRONTEND_INDEX

FRONTEND_SUFFIXES = phase1.FRONTEND_SUFFIXES
BACKEND_SUFFIXES = phase1.BACKEND_SUFFIXES

# Phase 2 契约（§1 数据模型、§6 前端交付）要求的关键产物
PHASE2_REQUIRED_FILES = (
    "contracts/phase2-admin-apikeys-sharing.md",
    "backend/app/db.py",
    "backend/app/auth.py",
    "backend/app/main.py",
    "frontend/src/api.ts",
    "frontend/src/components/AccountModal.tsx",
    "frontend/src/components/PublicShareView.tsx",
    "frontend/src/components/ShareModal.tsx",
    "frontend/src/components/AdminConsoleModal.tsx",
)

# 仓库级扫描（完整 API Key 明文不得出现在测试与门禁脚本之外的任何位置）
FULL_API_KEY_RULE = re.compile(r"\bmkd_live_[A-Za-z0-9_\-]{24,}\b")

REPO_SCAN_SUFFIXES = {".py", ".ts", ".tsx", ".js", ".jsx", ".json", ".html", ".css", ".md", ".env", ".yml", ".yaml", ".toml"}
REPO_SCAN_EXCLUDED_DIRS = {
    ".git", "node_modules", ".venv", "venv", "dist", "build", "target", "__pycache__",
    ".pytest_cache", ".mypy_cache", ".ruff_cache", "data", "coverage",
}
# 允许出现完整 mkd_live_ 明文的位置：测试夹具与本门禁脚本自身
REPO_SCAN_ALLOWED_PREFIXES = ("backend/tests/", "scripts/")

# 硬编码 Fernet 密钥（必须由 signing_key 派生，见契约 §1.3）
FERNET_LITERAL_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (
        re.compile(r"Fernet\(\s*[br]?[\"'][A-Za-z0-9_\-+/=]{16,}[\"']"),
        "硬编码 Fernet 密钥：必须由 signing_key 派生，禁止字面量",
    ),
    (
        re.compile(
            r"(?i)\b(fernet_key|fernet_secret|encryption_key|vlm_api_key_encrypted)\b\s*[:=]\s*[\"'][^\"']{8,}[\"']"
        ),
        "硬编码加密密钥：必须由 signing_key 派生或从环境变量读取，禁止字面量",
    ),
)

# 前端不安全 HTML 注入
UNSAFE_HTML_PATTERN = re.compile(r"dangerouslySetInnerHTML|\.innerHTML\s*=")
SAFE_RENDER_HINT = re.compile(r"(?i)sanitiz|DOMPurify|renderSafe|safeHtml|escapeHtml|textContent")
UNSAFE_HTML_CONTEXT_LINES = 6


def check_required_files() -> list[phase1.Violation]:
    return [
        phase1.Violation(REPO_ROOT / rel, 1, "missing-file", "Phase 2 契约要求的关键文件不存在")
        for rel in PHASE2_REQUIRED_FILES
        if not (REPO_ROOT / rel).is_file()
    ]


def _frontend_paths() -> list[Path]:
    paths = phase1._iter_files(FRONTEND_SRC_DIR, FRONTEND_SUFFIXES)
    if FRONTEND_INDEX.is_file():
        paths.append(FRONTEND_INDEX)
    return paths


def scan_backend_secrets() -> list[phase1.Violation]:
    found = phase1._scan_regexes(
        phase1._iter_files(BACKEND_APP_DIR, BACKEND_SUFFIXES), phase1.SECRET_FORMAT_RULES, "hardcoded-secret"
    )
    found += phase1._scan_regexes(
        _frontend_paths(), phase1.SECRET_FORMAT_RULES, "hardcoded-secret"
    )
    found += phase1._scan_regexes(
        phase1._iter_files(BACKEND_APP_DIR, BACKEND_SUFFIXES), FERNET_LITERAL_RULES, "hardcoded-fernet-key"
    )
    return found


def _iter_repo_sources() -> list[Path]:
    found: list[Path] = []
    for path in REPO_ROOT.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in REPO_SCAN_SUFFIXES:
            continue
        rel_parts = path.relative_to(REPO_ROOT).parts
        if any(part in REPO_SCAN_EXCLUDED_DIRS for part in rel_parts[:-1]):
            continue
        rel = path.relative_to(REPO_ROOT).as_posix()
        if rel.startswith(REPO_SCAN_ALLOWED_PREFIXES):
            continue
        found.append(path)
    return sorted(found)


def scan_full_api_key_leaks() -> list[phase1.Violation]:
    found: list[phase1.Violation] = []
    for path in _iter_repo_sources():
        text = phase1._read(path)
        for match in FULL_API_KEY_RULE.finditer(text):
            found.append(
                phase1.Violation(
                    path,
                    phase1._line_of(text, match.start()),
                    "plaintext-api-key",
                    "仓库中出现完整 mkd_live_ 明文 API Key（仅允许出现在测试夹具与门禁脚本）",
                )
            )
    return found


def scan_unsafe_html_rendering() -> list[phase1.Violation]:
    found: list[phase1.Violation] = []
    for path in _frontend_paths():
        lines = phase1._read(path).splitlines()
        for index, line in enumerate(lines):
            if line.lstrip().startswith(("//", "*", "/*")):
                continue
            if not UNSAFE_HTML_PATTERN.search(line):
                continue
            window = "\n".join(
                lines[max(0, index - UNSAFE_HTML_CONTEXT_LINES): index + UNSAFE_HTML_CONTEXT_LINES + 1]
            )
            if SAFE_RENDER_HINT.search(window):
                continue
            found.append(
                phase1.Violation(
                    path,
                    index + 1,
                    "unsafe-html",
                    "使用 dangerouslySetInnerHTML/innerHTML 渲染未经清洗的 HTML（XSS 风险）",
                )
            )
    return found


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        # Windows 控制台默认 GBK，中文违规说明需强制 UTF-8 输出
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    scanned = (
        len(phase1._iter_files(BACKEND_APP_DIR, BACKEND_SUFFIXES))
        + len(_frontend_paths())
        + len(_iter_repo_sources())
    )

    violations: list[phase1.Violation] = []
    violations += check_required_files()
    violations += scan_backend_secrets()
    violations += scan_full_api_key_leaks()
    violations += scan_unsafe_html_rendering()

    for violation in sorted(violations, key=lambda item: (str(item.path), item.line, item.rule)):
        print(violation.render())

    if violations:
        print(f"\nFAIL: Phase 2 安全门禁未通过，共 {len(violations)} 项违规（已扫描 {scanned} 个文件）。")
        return 1

    print(f"PASS: Phase 2 安全门禁通过（已扫描 {scanned} 个文件）。")
    return 0


if __name__ == "__main__":
    sys.exit(main())

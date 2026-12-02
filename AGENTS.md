# AGENTS.md — MarkItDown Enterprise Studio 多提供商协同研发总规程

本文件是本仓库的唯一权威协作规范，适用于 Antigravity、Claude、Codex、Pi、OpenCode 及所有子 Agent。

## 1. 技术栈与一键命令
- **架构演进路线**：方案 A — 平滑演进单体企业版（见 `docs/DECISIONS.md` ADR-001）
  - **后端**：Python 3.12 + FastAPI + SQLite WAL（通过 `DATABASE_URL` 兼容 PostgreSQL 演进）+ PyJWT + `cryptography` + MarkItDown & Docling 双引擎 + OpenAI 兼容 VLM
  - **前端 / 桌面端**：React 19 + TypeScript + Vite + Tailwind CSS v4 + shadcn/ui (Radix) + Zustand + CodeMirror 6 + Tauri 2（Web 为主，兼容桌面端连接企业服务端与本机 `local` 模式）
- **后端启动（企业多用户模式）**：`cd backend; .\.venv\Scripts\uvicorn.exe app.main:app --host 127.0.0.1 --port 8000`
- **前端启动**：`cd frontend; npm run dev`
- **后端测试**：`cd backend; .\.venv\Scripts\python.exe -m pytest -v`
- **前端构建与类型校验**：`cd frontend; npm run build`
- **Rust 校验**：`cd frontend\src-tauri; cargo check`

## 2. 团队角色与目录所有权
完整机器可读配置见 `.agents/team-roster.json`（由实时 `orchestrator_capabilities` 生成）。

| 团队角色 | Provider | 隔离策略 | 目录所有权 |
| :--- | :--- | :--- | :--- |
| 总控架构师 | `antigravity` | 主工作区 | `docs/`, `contracts/`, `AGENTS.md`, `CLAUDE.md`, `.agents/`, `.gitignore`, `README.md`, `frontend/src-tauri/` |
| 后端/数据库/安全工程师 | `codex` | 写:`worktree` 审:`shared` | `backend/app/`, `backend/.env.example`, `backend/requirements.txt`, `backend/Dockerfile` |
| 前端多用户 UI/交互工程师 | `claudeAgent` | 写:`worktree` 审:`shared` | `frontend/src/`, `frontend/index.html`, `frontend/vite.config.ts`, `frontend/package.json` |
| 质量保障与安全验证工程师 | `pi` | 写:`worktree` 审:`shared` | `backend/tests/`, `scripts/` |

## 3. 四阶段流水线
1. **Stage 1（主控）**：定义并锁定 `contracts/`（显式约定请求/响应外层字段、错误码、权限矩阵与数据模型），提交至 `main`。
2. **Stage 2（并行）**：按目录所有权并发 `delegate_task(..., mode:"async", isolation:"worktree")`，不轮询。
3. **Stage 3（合并与异构交叉审查）**：核对各分支无越界改动后 `git merge --no-ff`，再派不同提供商只读审查（`role:"review", isolation:"shared"`），严查字段对齐、多租户越权、SSRF、XSS、硬编码密钥；小问题主控直修。
4. **Stage 4（真实验收）**：跑全量测试、前端构建与契约验收脚本，独立 Commit，用大白话交付。

## 4. 企业级工程与安全红线
- **严禁越界修改非己方所有权目录**；发现契约遗漏或冲突时在交付报告中提出，由主控统一修订。
- **严禁硬编码或落盘密钥/Token**：禁止默认弱 `JWT_SECRET`、禁止将真实 API Key 写入仓库或测试快照；优先环境变量引用，`.env` 已在 `.gitignore` 中忽略。
- **多租户隔离零容忍**：所有业务资源（任务、原件、插图、SSE 事件流、导出、分享、API Key）必须严格校验归属权；跨租户探测统一返回 `404`（不泄露资源存在性）。
- **SSRF / 任意路径写入 / XSS 防护**：
  - `enterprise` 模式下禁止 `export-to-vault` 写服务器本地任意路径（返回 `403`）。
  - 远程 URL 抓取与 VLM 请求必须做 DNS 解析后私网/回环/云元数据 IP 拦截（含重定向逐跳校验）。
  - 前端渲染 Markdown 与分享页严禁不安全 `innerHTML` 或执行用户 HTML 脚本，严禁引入外部不可控 CDN。

## 5. 跨窗口交接规程
- 新窗口开工只读 `docs/HANDOFF.md`、`AGENTS.md` 与白名单文件（≤ 5 个），严禁扫全库。
- 收工前禁止遗留未合并 Worktree；必须跑通测试、覆写 `docs/HANDOFF.md`（≤ 120 行）并提交 `chore(handoff): ...`。

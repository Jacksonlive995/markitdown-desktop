# MarkItDown Enterprise Studio 跨窗口交接快照 (HANDOFF)

> 新窗口唯一必读入口：先读本文件与 `AGENTS.md`，仅按第 3 节「必读白名单」读文件，严禁扫全库。

## 1. 当前基线（Baseline）
- **状态**：v4.0 企业级多用户改造（Phase 1 → Phase 3）全部完成并通过终验收
- **后端全量测试**：`cd backend; .\.venv\Scripts\python.exe -m pytest -v` — **80/80 passed**（12 单机回归 + 27 Phase 1 + 20 Phase 2 + 21 Phase 3）
- **生产上线预检**：`backend\.venv\Scripts\python.exe scripts\preflight_production.py` — **8/8 PASS**（含 Phase 1 & 2 静态门禁）
- **前端构建**：`cd frontend; npm run build` — **0 错误 0 警告**
- **桌面端校验**：`cd frontend\src-tauri; cargo check` — **0 错误 0 警告**
- **一键同源启动**：`cd backend; $env:SERVE_STATIC_DIR="..\frontend\dist"; .\.venv\Scripts\uvicorn.exe app.main:app --host 127.0.0.1 --port 8000 --no-proxy-headers` → 打开 `http://127.0.0.1:8000`
- **生产容器部署**：填好 `.env.production`（含 ≥32 字节 `JWT_SECRET`）后执行 `docker compose up -d --build`

## 2. 阶段总览（Phase Matrix）
- [x] **Phase 1**：多用户 JWT/Refresh/Stream-Ticket 认证、SQLite WAL 持久化、全接口与 SSE 多租户隔离、SSRF/流式上传/限流/禁用公网本地写入、前端登录与账户安全（归档：`docs/phases/phase-1.md`）
- [x] **Phase 2**：管理员 RBAC 控制台（总览/用户配额/防自锁/审计日志/全局 VLM Fernet 加密托管）、个人 API Key（权限边界 403）、脱敏只读外部分享页（归档：`docs/phases/phase-2.md`）
- [x] **Phase 3**：`/api/health/live` & `/api/health/ready` 探针、`X-Request-ID`、JSON 日志、`TRUSTED_PROXIES` 反代真实 IP、`SERVE_STATIC_DIR` 同源托管、Nginx/Docker Compose 生产部署包与 `preflight_production.py`（归档：`docs/phases/phase-3.md`）

## 3. 下一阶段精确续接点（Next Entry / 可选演进）
- **目标**：已具备单机/单节点 VPS 企业级上线条件；若后续需横向多节点扩容或团队协同，可开启 Phase 4（PostgreSQL + Redis + 团队工作空间）。
- **必读文件白名单（≤ 5 个）**：
  1. `docs/DECISIONS.md`
  2. `contracts/phase2-admin-apikeys-sharing.md`
  3. `contracts/phase3-production-ops.md`
  4. `backend/app/config.py`
  5. `scripts/preflight_production.py`
- **多提供商实测状态（2026-12-03）**：
  - `antigravity` (`gemini-4-neon`)：稳定可用（总控 + 前端接管）
  - `codex` (`agentrouter/gpt-6.2-sol`)：稳定可用（后端主力 + 前端交叉审查）
  - `pi` (`magpie/agentrouter/deepseek-v4.1-flash`)：稳定可用（QA 测试主力 + 后端交叉审查；注：`gpt-6.2-sol` 渠道曾报 SSE JSON 错误）
  - `claudeAgent`：当日触发 `Claude API rate limit`，已如实记录于 `.agents/team-roster.json`，配额恢复后可切回前端。

## 4. 不可破坏约束 & 踩坑备忘
- 默认 `DEPLOYMENT_MODE=enterprise`（安全优先）；Tauri 本机拉起固定传 `DEPLOYMENT_MODE=local` 与 `--no-proxy-headers`。
- SQLite WAL + 进程内限流与任务队列需保持单后端 Worker 部署；如改多 Worker/多副本须先迁 PostgreSQL + Redis。
- 严禁将长效 `access_token` 拼进 URL；严禁企业模式放开 `export-to-vault`；跨租户访问统一返回 404。
- FastAPI 0.165 / Starlette 1.10 中 `include_router` 包装为 `_IncludedRouter`，测试隔离一律使用 `Settings` + `create_app(settings)`，严禁 import 期清理 `sys.modules`。

## 5. 灵感停车位（Backlog，不插队当前阶段）
- [ ] PostgreSQL + Redis 分布式队列与共享限流（支撑多副本高可用集群）
- [ ] 团队工作空间（组织/项目协作编辑与细粒度成员权限）
- [ ] 企业 SSO（OIDC / SAML / 飞书 / 企微登录）与对象存储（S3/MinIO）
- [ ] 在已安装 Docker 的机器上执行 `docker compose up --build` 容器实机冒烟

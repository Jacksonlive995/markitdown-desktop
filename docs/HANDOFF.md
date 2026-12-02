# MarkItDown Enterprise Studio 跨窗口交接快照 (HANDOFF)

> 新窗口唯一必读入口：先读本文件与 `AGENTS.md`，仅按第 3 节「必读白名单」读文件，严禁扫全库。

## 1. 当前基线（Baseline）
- 分支与提交：`main` @ 初始化阶段（v3.0 基线 `82590db` → 正在推进 v4.0 企业多用户版）
- 验收状态：即将启动 Phase 1 并行研发
- 启动方式：
  - 后端：`cd backend; .\.venv\Scripts\uvicorn.exe app.main:app --host 127.0.0.1 --port 8000`
  - 前端：`cd frontend; npm run dev`
- 工作区状态：干净

## 2. 阶段总览（Phase Matrix）
- [ ] Phase 1（IN PROGRESS）：多用户账号认证（JWT/Refresh/Ticket）、SQLite WAL 持久化、全链路多租户隔离（含 SSE）、企业级安全加固（SSRF/流式上传/限流/禁用公网本地写入）、前端登录与个人账户体验
- [ ] Phase 2：管理员后台（用户/角色/配额/系统统计/审计日志/全局 VLM 加密托管）、个人 API Key 管理、只读外部分享链接（含匿名安全阅读页）
- [ ] Phase 3：生产部署闭环（结构化日志、`/api/health/live` & `/api/health/ready`、前端生产静态托管与 Nginx/Docker Compose 一体化部署、全量安全与 E2E 验收）

## 3. 下一阶段精确续接点（Next Entry）
- **目标**：完成 Phase 1 并行开发、零冲突合并、异构交叉审查与真实全量测试通过。
- **必读文件白名单（≤ 5 个）**：
  1. `contracts/phase1-enterprise-auth-isolation.md`
  2. `docs/DECISIONS.md`
  3. `backend/app/main.py`
  4. `frontend/src/api.ts`
- **建议多提供商分工**：
  - Antigravity：契约锁定、合并与终验收
  - Codex：`backend/app/` 多用户认证、SQLite WAL、租户隔离与安全加固
  - Claude：`frontend/src/` 登录/注册页、JWT 刷新、Ticket SSE/图片、账户菜单与配额展示
  - Pi：`backend/tests/` 与 `scripts/` 多租户安全/认证/SSRF/限流自动化测试与契约门禁

## 4. 不可破坏约束 & 踩坑备忘
- 默认 `DEPLOYMENT_MODE=enterprise`；Tauri 本机自动拉起传 `DEPLOYMENT_MODE=local`。
- 企业模式下禁止 `export-to-vault`（返回 403）；禁止跨租户泄露任务存在性（统一 404）；禁止把长效 JWT 放进 URL 查询参数。
- 旧版 `.doc` 不受 MarkItDown 支持，需提示转存为 `.docx`。

## 5. 灵感停车位（Backlog，不插队当前阶段）
- [ ] 可选团队工作空间（组织/成员协作编辑）
- [ ] SSO / OIDC 企业单点登录对接
- [ ] 对象存储（S3/MinIO）适配替换本地磁盘大文件存储

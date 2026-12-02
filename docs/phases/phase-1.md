# Phase 1 归档报告 — 企业级多用户认证、数据隔离与安全加固

- **完成日期**：2026-12-03
- **验收基线**：
  - 后端全量测试：`pytest -v` **39/39 passed**（12 项 local 单机回归 + 27 项 enterprise 安全与隔离测试）
  - 前端构建：`npm run build`（`tsc && vite build`）0 错误 0 警告
  - 静态安全门禁：`scripts/verify_phase1_security.py` PASS（36 文件 0 违规）

## 核心交付
1. **后端（Codex `agentrouter/gpt-6.2-sol`）**：`config.py`, `db.py` (SQLite WAL), `auth.py` (scrypt + PyJWT + Refresh Rotation + Stream Ticket), `security.py` (SSRF pinned-IP + 重定向逐跳校验 + 滑动窗口限流 + 安全响应头), `tasks.py` & `main.py` 全接口 `owner_id` 租户隔离（跨租户统一 404）、SSE 按 `owner_id` 定向推送、流式上传防 OOM、企业模式禁用 `export-to-vault`。
2. **前端（Antigravity `gemini-4-neon`，因 `claudeAgent` 当时触发 API 限流接管）**：`auth-store.ts`, `AuthScreen.tsx`, `AccountModal.tsx`, `api.ts` 单飞锁刷新与短时效 `?ticket=` 机制，移除遗留外部 CDN 链接。
3. **测试与门禁（Pi `magpie/agentrouter/deepseek-v4.1-flash`）**：`test_enterprise_phase1.py` (27 项) 与 `scripts/verify_phase1_security.py`。

## 异构交叉审查抓出并修复的关键缺陷
- **Codex 审前端**：修复切换服务器节点旧工作区残留、Refresh/Logout 并发竞态（引入 `sessionVersion`）、`SourceViewer` PDF/Office 预览同源 XSS 路径（强制 MIME 校验 + `<iframe sandbox="" srcDoc>`）、富文本复制/HTML 导出剥离 `?ticket=`/`?token=`、Lightbox 票据刷新失效。
- **Pi 审后端**：修复 Starlette 1.10 `_IncludedRouter` 导致测试静默跳过及模块污染、静态门禁对字典 `.get()` 误报、补充非上传接口 12MB 请求体保护、`PUT /markdown` 配额绕过拦截、VLM/Ticket 路由限流与 Windows `os.link` 兜底。

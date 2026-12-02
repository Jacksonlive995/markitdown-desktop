# MarkItDown Enterprise Studio 架构决策日志 (ADR)

本文件只追加不删改旧结论，防止新窗口推翻已拍板决策。

## ADR-001：企业级演进架构选型（方案 A：平滑演进单体企业版）
- **状态**：已生效（2026-12-03）
- **决策**：在现有 FastAPI + React 19/TypeScript + Tauri 2 + MarkItDown/Docling 双引擎基础上平滑演进为企业级多用户平台，采用 **SQLite WAL 模式起步 + 配置化 `DATABASE_URL` 数据层抽象**，配合生产 Docker Compose 一体化部署包，不引入重型微服务/Redis/Celery 集群依赖。
- **原因**：完整保留已验证的高质量双引擎与编辑器资产，本机零额外中间件即可全量运行与测试，同时为后续扩容至 PostgreSQL 保留清晰抽象边界。
- **影响范围**：全仓库

## ADR-002：双模式运行（Web 企业多用户为主 + 兼容桌面客户端）
- **状态**：已生效（2026-12-03）
- **决策**：引入 `DEPLOYMENT_MODE` 环境变量，默认 `enterprise`（Secure-by-default：强制 JWT/API Key 多用户认证、严格租户隔离、禁用服务端本地 `export-to-vault`、开启 SSRF 与限流保护）。Tauri 桌面端自动拉起本机后端时显式设置 `DEPLOYMENT_MODE=local`，无缝保留单机个人体验；桌面端连接远程企业服务端时自动识别 `deployment_mode: "enterprise"` 并进入账号登录流。
- **原因**：兼顾公网多用户默认安全与桌面客户端统一连接同一套企业服务端的产品定位。
- **影响范围**：`backend/app/`、`frontend/src/`、`frontend/src-tauri/`

## ADR-003：多用户权限模型与零外部依赖安全底座
- **状态**：已生效（2026-12-03）
- **决策**：
  1. 权限模型采用「个人私有空间 + 管理员后台（RBAC: `admin` / `member`）+ 可控只读外部分享链接 + 个人 API Key」。
  2. 复用现有 Python 环境内置 `PyJWT`、`cryptography` 与标准库 `hashlib.scrypt`、`sqlite3`，不新增易冲突的外部认证重依赖。
  3. SSE 实时流与受保护插图资源在企业模式下通过 `/api/auth/stream-ticket` 换取短时效 Ticket（≤ 5 分钟），严禁在 URL 中传输长效 Access Token。
  4. 跨租户资源访问一律返回 `404`，防止 IDOR 探测资源存在性。
- **原因**：最大化安全性、稳定性与跨环境零折腾部署体验。
- **影响范围**：`contracts/`、`backend/app/`、`frontend/src/`、`backend/tests/`

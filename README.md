# MarkItDown Enterprise Studio (v4.0)

面向多用户上线的企业级文档转 Markdown 平台（Web 为主，同时保留 Windows / macOS / iOS Tauri 2 桌面端连接企业服务端与本机单人模式）。

## 核心能力
- **双引擎文档转换与 AI 视觉**：`MarkItDown`（Word/Excel/PPT/HTML/CSV/JSON/URL/剪贴板）+ `Docling`（PDF/扫描件/学术公式与复杂表格 OCR）+ OpenAI 兼容多模态 VLM 插图解读。
- **多用户认证与严格租户隔离**：`scrypt` 密码哈希 + PyJWT + Refresh Token 轮换与吊销 + 短时效 `stream-ticket`（绝不在 URL 暴露长效 JWT）+ SQLite WAL 持久化（兼容 `DATABASE_URL` 演进 PostgreSQL）+ 全接口与 SSE 实时事件流按 `owner_id` 严格隔离（跨租户统一 404）。
- **个人 API Key 与只读外部分享**：支持签发一次性明文 `mkd_live_*` API Key（禁止调用管理端与改密接口）；支持生成可控有效期、可开关下载权限的脱敏只读分享链接（`/#/s/<token>` 或 `/s/<token>`）。
- **企业管理员控制台（RBAC）**：系统总览、用户与配额管理（含防自锁保护、停用账号即时吊销 Refresh Token / API Key / 外部分享）、全局系统与 VLM 密钥 Fernet 加密托管、全站安全审计日志。
- **企业级安全与运维**：DNS 解析后私网/云元数据 IP 与重定向逐跳 SSRF 拦截、流式上传防 OOM、滑动窗口限流、`TRUSTED_PROXIES` 反代真实 IP 校验、`/api/health/live` & `/api/health/ready` 探针、`X-Request-ID` 与 JSON 结构化日志。

---

## 方式一：本地开发一键启动（前后端分离）

### 1. 启动企业多用户后端（默认 `DEPLOYMENT_MODE=enterprise`）
```powershell
cd backend
.\.venv\Scripts\uvicorn.exe app.main:app --host 127.0.0.1 --port 8000 --no-proxy-headers
```
> 若只需单机免登录模式，启动前设 `$env:DEPLOYMENT_MODE = "local"`。

### 2. 启动前端开发服务器
```powershell
cd frontend
npm install
npm run dev
```
打开浏览器访问控制台显示的地址（如 `http://localhost:1420`），首次使用注册的第一个账号将自动成为**系统管理员**。

---

## 方式二：单进程同源一体化启动（无需 Nginx / Docker）

```powershell
# 1. 构建前端静态资源
cd frontend
npm run build

# 2. 启动后端直接托管前端静态页（同源，零跨域）
cd ..\backend
$env:DEPLOYMENT_MODE = "enterprise"
$env:SERVE_STATIC_DIR = "..\frontend\dist"
.\.venv\Scripts\uvicorn.exe app.main:app --host 0.0.0.0 --port 8000 --no-proxy-headers
```
浏览器直接访问 `http://127.0.0.1:8000` 即可同时使用 Web 应用、API 与公开分享页。

---

## 方式三：生产服务器 Docker Compose 一键上线

1. 复制并填写生产环境变量（`.env.production` 已在 `.gitignore` 中忽略）：
```bash
cp .env.production.example .env.production
# 生成强随机 32+ 字节 JWT_SECRET 填入 .env.production
python3 -c "import secrets; print(secrets.token_urlsafe(48))"
```
2. 运行上线前安全与配置预检：
```bash
python3 scripts/preflight_production.py --env-file .env.production
```
3. 启动生产栈（Nginx 反代前端 + SSE 透传 + 非 root 后端容器 + 数据卷持久化）：
```bash
docker compose up -d --build
```
默认监听 `WEB_PORT=8080`（建议前置 HTTPS 负载均衡/Caddy/Nginx 终止 TLS）。

> **运维注意**：SQLite WAL 与进程内任务队列/限流设计适配**单后端 Worker 实例**（`backend/Dockerfile` 已固定单 worker 并带 `--no-proxy-headers`）。

---

## 验证与测试命令

```powershell
# 全量后端集成与安全测试（80 项：单机回归 + Phase 1/2/3 企业套件）
cd backend
.\.venv\Scripts\python.exe -m pytest -v

# 生产上线前综合预检（含 Phase 1 & Phase 2 静态安全门禁）
cd ..
backend\.venv\Scripts\python.exe scripts\preflight_production.py

# 前端类型校验与构建
cd frontend
npm run build

# 桌面端 Tauri Rust 校验
cd src-tauri
cargo check
```

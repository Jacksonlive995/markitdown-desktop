# Phase 1 Contract — 企业级多用户认证、数据隔离与安全加固

> 状态：**LOCKED (v4.0-phase1)**  
> 适用成员：Codex（`backend/app/`）、Claude（`frontend/src/`）、Pi（`backend/tests/`, `scripts/`）。  
> **铁律**：所有接口路径、请求体字段、响应体外层字段名、HTTP 状态码必须与本契约 100% 一致。

---

## 1. 运行模式与环境变量（Settings）

新增后端配置模块 `backend/app/config.py`，统一读取环境变量（支持 `.env`）：

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DEPLOYMENT_MODE` | `enterprise` | `enterprise`（默认，公网多用户安全模式）或 `local`（单机桌面兼容模式） |
| `DATA_DIR` | `backend/data` | 文件与默认 SQLite 数据库目录 |
| `DATABASE_URL` | `sqlite:///<DATA_DIR>/app.db` | 数据库连接字符串（Phase 1 实现 SQLite WAL，保留抽象层便于后续切 PostgreSQL） |
| `JWT_SECRET` | 自动持久化生成至 `<DATA_DIR>/.jwt_secret` | HS256 签名密钥（≥32 字节）；若 `REQUIRE_EXPLICIT_JWT_SECRET=true` 且未配置则启动报错 |
| `ACCESS_TOKEN_EXPIRE_MINUTES` | `60` | Access Token 有效期（分钟） |
| `REFRESH_TOKEN_EXPIRE_DAYS` | `14` | Refresh Token 有效期（天） |
| `STREAM_TICKET_EXPIRE_SECONDS` | `300` | SSE / 资产短时效 Ticket 有效期（秒） |
| `ALLOW_REGISTRATION` | `true` | 是否允许公开注册（当用户数为 0 时始终允许注册首个管理员） |
| `DEFAULT_USER_STORAGE_QUOTA_MB` | `1024` | 新用户默认存储配额（MB） |
| `DEFAULT_USER_DAILY_TASK_LIMIT` | `200` | 新用户默认每日转换任务数上限 |
| `SSRF_PROTECTION` | `enterprise` 下 `true`，`local` 下 `false` | 开启后拦截私网/回环/链路本地/元数据地址及重定向绕过 |
| `ALLOW_PRIVATE_URLS` | `false` | 显式为 `true` 时放行私网 URL（仅用于测试或内网部署） |
| `RATE_LIMIT_ENABLED` | `true` | 是否启用接口限流 |
| `RATE_LIMIT_AUTH_PER_MIN` | `20` | 认证接口每 IP 每分钟请求上限 |
| `RATE_LIMIT_CONVERT_PER_MIN` | `30` | 转换接口每用户/IP 每分钟请求上限 |
| `CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173,tauri://localhost,http://tauri.localhost`（可用 `*` 覆盖） | 生产可配置的跨域白名单 |
| `API_TOKEN` | `""` | 仅用于 `local` 模式向下兼容静态 Bearer Token |
| `ADMIN_BOOTSTRAP_USERNAME` / `ADMIN_BOOTSTRAP_EMAIL` / `ADMIN_BOOTSTRAP_PASSWORD` | `""` | 可选：三者均非空且当前无用户时，启动自动创建初始管理员 |

---

## 2. 数据库模型（SQLite WAL，`backend/app/db.py`）

启用 `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`。

### 2.1 `users` 表
- `id` TEXT PRIMARY KEY（如 `usr_<12hex>`，本地模式内置 `local-user`）
- `username` TEXT NOT NULL UNIQUE (COLLATE NOCASE)
- `email` TEXT NOT NULL UNIQUE (COLLATE NOCASE)
- `display_name` TEXT NOT NULL
- `password_hash` TEXT NOT NULL（格式：`scrypt$<salt_hex>$<dk_hex>`）
- `role` TEXT NOT NULL CHECK (`role IN ('admin', 'member')`)
- `is_active` INTEGER NOT NULL DEFAULT 1
- `storage_quota_mb` INTEGER NOT NULL DEFAULT 1024
- `daily_task_limit` INTEGER NOT NULL DEFAULT 200
- `created_at` TEXT NOT NULL
- `updated_at` TEXT NOT NULL
- `last_login_at` TEXT

### 2.2 `refresh_tokens` 表
- `id` TEXT PRIMARY KEY
- `user_id` TEXT NOT NULL REFERENCES `users(id)` ON DELETE CASCADE
- `token_hash` TEXT NOT NULL UNIQUE（SHA-256 hex）
- `expires_at` TEXT NOT NULL
- `revoked_at` TEXT
- `created_at` TEXT NOT NULL
- `user_agent` TEXT
- `ip_address` TEXT

### 2.3 `tasks` 表
- `task_id` TEXT PRIMARY KEY
- `owner_id` TEXT NOT NULL（建索引 `idx_tasks_owner_created(owner_id, created_at DESC)`）
- `filename` TEXT NOT NULL
- `file_size` INTEGER NOT NULL DEFAULT 0
- `engine_requested` TEXT NOT NULL
- `engine_used` TEXT
- `status` TEXT NOT NULL
- `progress_pct` INTEGER NOT NULL DEFAULT 0
- `progress_stage` TEXT
- `created_at` TEXT NOT NULL
- `finished_at` TEXT
- `duration_ms` INTEGER
- `error` TEXT
- `markdown_length` INTEGER NOT NULL DEFAULT 0
- `pinned` INTEGER NOT NULL DEFAULT 0
- `edited` INTEGER NOT NULL DEFAULT 0
- `assets_json` TEXT NOT NULL DEFAULT '[]'
- `engine_snapshots_json` TEXT NOT NULL DEFAULT '[]'
- `options_json` TEXT NOT NULL DEFAULT '{}'
- `source_url` TEXT

### 2.4 `audit_logs` 表
- `id` TEXT PRIMARY KEY
- `user_id` TEXT
- `action` TEXT NOT NULL（如 `auth.register`, `auth.login`, `auth.login_failed`, `auth.logout`, `auth.change_password`, `task.create`, `task.delete`, `task.batch_delete`）
- `resource_type` TEXT
- `resource_id` TEXT
- `ip_address` TEXT
- `status_code` INTEGER NOT NULL
- `detail` TEXT
- `created_at` TEXT NOT NULL

---

## 3. 健康检查契约（公开免鉴权）

### `GET /api/health` → `200 OK`
```json
{
  "status": "ok",
  "version": "4.0.0",
  "deployment_mode": "enterprise",
  "auth_mode": "jwt",
  "auth_required": true,
  "allow_registration": true,
  "bootstrap_admin_needed": true,
  "engines": {
    "markitdown": true,
    "docling": true
  },
  "max_upload_mb": 200,
  "allowed_extensions": [".pdf", ".docx"],
  "vlm_configured": false,
  "features": [
    "assets",
    "vlm",
    "url",
    "sse",
    "office_preview",
    "cancel",
    "auth",
    "multi_tenant",
    "rate_limit",
    "ssrf_guard"
  ]
}
```
- `deployment_mode`: `"enterprise" | "local"`
- `auth_mode`: `"jwt"`（enterprise 模式）| `"token"`（local 且设了 `API_TOKEN`）| `"none"`（local 且未设 `API_TOKEN`）
- `auth_required`: `true`（enterprise 或 local+API_TOKEN）| `false`（local 无 token）
- `bootstrap_admin_needed`: `true` 当且仅当 `deployment_mode == "enterprise"` 且数据库中活跃用户数为 0
- `features`: 仅在 `local` 模式下包含 `"vault_export"`

---

## 4. 认证与用户账户接口（`/api/auth/*`）

### 共享类型：`UserPublic`
```json
{
  "id": "usr_a1b2c3d4e5f6",
  "username": "alice",
  "email": "alice@example.com",
  "display_name": "Alice",
  "role": "admin",
  "is_active": true,
  "storage_quota_mb": 1024,
  "storage_used_bytes": 123456,
  "daily_task_limit": 200,
  "today_task_count": 3,
  "created_at": "2026-12-03T00:00:00+00:00",
  "last_login_at": "2026-12-03T00:10:00+00:00"
}
```

### 共享类型：`AuthTokenResponse`
```json
{
  "access_token": "<jwt>",
  "refresh_token": "<opaque_token>",
  "token_type": "bearer",
  "expires_in": 3600,
  "user": { "...UserPublic..." }
}
```

### 4.1 `POST /api/auth/register` → `201 Created`
- 请求体：
  ```json
  {
    "username": "alice",
    "email": "alice@example.com",
    "password": "Password123",
    "display_name": "Alice"
  }
  ```
- 校验规则：
  - `username`：`^[a-zA-Z0-9_-]{3,32}$`
  - `email`：包含 `@` 与域名的有效邮箱格式，≤ 254 字符
  - `password`：长度 8~128，必须同时包含至少 1 个字母和 1 个数字
  - `display_name`：可选，默认 `username`，≤ 64 字符
- 业务规则：
  - 当系统尚无任何真实用户（排除 `local-user`）时，即使 `ALLOW_REGISTRATION=false` 也允许注册，且该首个用户自动成为 `role: "admin"`。
  - 当已有用户且 `ALLOW_REGISTRATION=false` 时，返回 `403` `{"detail": "管理员已关闭公开注册"}`。
  - 用户名或邮箱重复返回 `409` `{"detail": "用户名或邮箱已被注册"}`。
- 响应：`201 Created`，body 为 `AuthTokenResponse`。

### 4.2 `POST /api/auth/login` → `200 OK`
- 请求体：
  ```json
  {
    "identifier": "alice",
    "password": "Password123"
  }
  ```
  （`identifier` 支持用户名或邮箱，大小写不敏感）
- 响应：`200 OK`，body 为 `AuthTokenResponse`。
- 错误：
  - 凭证错误：`401` `{"detail": "用户名或密码错误"}`
  - 账号已停用：`403` `{"detail": "账号已被停用，请联系管理员"}`

### 4.3 `POST /api/auth/refresh` → `200 OK`
- 请求体：`{"refresh_token": "<opaque_token>"}`
- 行为：校验未过期且未吊销、用户处于活跃状态；**吊销旧 refresh_token 并签发全新 access_token + refresh_token（Token Rotation）**。
- 响应：`200 OK`，body 为 `AuthTokenResponse`。
- 失败：`401` `{"detail": "登录状态已失效，请重新登录"}`

### 4.4 `POST /api/auth/logout` → `200 OK`
- 请求体（可选）：`{"refresh_token": "<opaque_token>"}`
- 鉴权：可选带 `Authorization: Bearer`；若传了 `refresh_token` 则吊销该 token。
- 响应：`200 OK` `{"ok": true}`

### 4.5 `GET /api/auth/me` → `200 OK`
- 鉴权：需要登录（`enterprise` 需 Bearer JWT；`local` 无 token 时返回 `local-user`）。
- 响应：`200 OK` `{"user": { ...UserPublic... }}`

### 4.6 `PATCH /api/auth/me` → `200 OK`
- 请求体：`{"display_name": "Alice Wang"}`（1~64 字符）
- 响应：`200 OK` `{"user": { ...UserPublic... }}`

### 4.7 `POST /api/auth/change-password` → `200 OK`
- 请求体：`{"current_password": "Password123", "new_password": "NewPassword456"}`
- 校验：核验原密码，新密码符合 8~128 位含字母与数字；修改成功后吊销该用户所有旧 `refresh_tokens`。
- 错误：原密码错误返回 `400` `{"detail": "当前密码不正确"}`。
- 响应：`200 OK` `{"ok": true}`

### 4.8 `POST /api/auth/stream-ticket` → `200 OK`
- 鉴权：需要登录（Bearer JWT 或 local 模式）。
- 响应：`200 OK` `{"ticket": "<short_lived_jwt>", "expires_in": 300}`
- JWT claims：`{"sub": user.id, "purpose": "stream", "exp": ...}`。
- 用途：`GET /api/tasks/events?ticket=...` 与 `GET /api/tasks/{id}/assets/{filename}?ticket=...`、`GET /api/tasks/{id}/source?ticket=...`。
- **安全约束**：普通接口不接受 `purpose="stream"` 的 ticket，防止 ticket 被越权用于 API 调用；前端在 `enterprise` 模式下绝不把长效 `access_token` 拼进 URL 查询参数！

---

## 5. 任务接口多租户改造与安全约束

### 5.1 租户隔离（所有 `/api/tasks*`、`/api/convert*` 接口）
- 所有任务创建接口（`POST /api/convert`、`POST /api/convert-text`、`POST /api/convert-url`）自动绑定 `owner_id = current_user.id`。
- 响应中的 `ConversionTask` 对象保留所有 v3.0 字段，并新增 `"owner_id": "<user_id>"`。
- 所有单任务读写删接口：
  - `GET /api/tasks/{task_id}`
  - `PUT /api/tasks/{task_id}/markdown`
  - `PATCH /api/tasks/{task_id}`
  - `DELETE /api/tasks/{task_id}`
  - `POST /api/tasks/{task_id}/retry`
  - `POST /api/tasks/{task_id}/cancel`
  - `GET /api/tasks/{task_id}/download`
  - `GET /api/tasks/{task_id}/source`
  - `GET /api/tasks/{task_id}/source-preview`
  - `GET /api/tasks/{task_id}/assets/{filename}`
  - `POST /api/tasks/{task_id}/assets/{filename}/analyze`
  均必须校验 `task.owner_id == current_user.id`；若任务不存在或不属于当前用户，**统一返回 `404` `{"detail": "Task not found"}`**（不返回 403）。
- `GET /api/tasks?q=&status=&limit=100&offset=0`：
  - 仅查询 `owner_id == current_user.id` 的任务。
  - 响应体：`{"tasks": [...], "total": <int>}`（保持外层 `tasks` 字段 100% 兼容）。
- `POST /api/tasks/batch-delete`：仅删除 `owner_id == current_user.id` 的任务，忽略非本人的 ID，返回 `{"deleted": [...]}`。
- `GET /api/tasks/export-zip`：仅打包 `owner_id == current_user.id` 的已完成任务。
- `GET /api/tasks/events`（SSE）：
  - 订阅时传入 `owner_id = current_user.id`；广播事件仅发送给 `subscriber.owner_id == task.owner_id` 的连接！

### 5.2 配额校验（`enterprise` 模式生效）
- 创建任务前检查：
  1. `storage_used_bytes + incoming_size > user.storage_quota_mb * 1024 * 1024` → `413` `{"detail": "已超过个人存储配额，请清理历史文档或联系管理员扩容"}`
  2. 今日（UTC 当天）已创建任务数 `>= user.daily_task_limit` → `429` `{"detail": "已达到今日转换次数上限，请明天再试或联系管理员提额"}`

### 5.3 安全防护（P0 门禁）
1. **SSRF 防护 (`backend/app/security.py`)**：
   - 当 `SSRF_PROTECTION=true` 且 `ALLOW_PRIVATE_URLS=false` 时：
     - `POST /api/convert-url` 与 `POST /api/vlm/test` / VLM 调用前校验目标 URL：
     - 仅允许 `http` / `https`；禁止凭据内嵌或空主机。
     - 通过 `socket.getaddrinfo` 解析目标主机全部 IP（IPv4/IPv6），若任一 IP 属于 `is_private | is_loopback | is_link_local | is_multicast | is_reserved | is_unspecified`，立即拒绝并返回 `400` `{"detail": "禁止访问内网或受限网络地址"}`。
     - `POST /api/convert-url` 禁止自动不检重定向，改为手动追踪最多 5 次 3xx 重定向，每一跳都重新执行上述 URL + DNS IP 校验！
2. **流式上传落盘（防 OOM）**：
   - `POST /api/convert` 与 `POST /api/convert-url` 必须边读分块边写入临时文件（不构造内存 `b"".join(chunks)`），超过 `MAX_UPLOAD_MB` 立即关闭并删除临时文件，返回 `413`。
3. **禁止公网本地路径写入**：
   - `POST /api/tasks/{task_id}/export-to-vault`：在 `DEPLOYMENT_MODE == "enterprise"` 时直接返回 `403` `{"detail": "多用户企业模式已禁用服务器本地路径写入，请使用导出 ZIP 或 Markdown"}`。
4. **限流器**：
   - `POST /api/auth/login`、`POST /api/auth/register`：超限返回 `429` + `Retry-After` 头。
   - `POST /api/convert`、`POST /api/convert-url`、`POST /api/convert-text`：超限返回 `429` + `Retry-After` 头。
5. **安全响应头**：
   - 所有响应添加：`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin-when-cross-origin`、`X-Frame-Options: SAMEORIGIN`。

---

## 6. 前端改造契约（`frontend/src/`）

1. **认证状态管理 (`frontend/src/stores/auth-store.ts`)**：
   - 持久化保存 `accessToken`, `refreshToken`, `user`（按服务器 `baseUrl` 隔离或切换服务器时重置会话）。
   - 提供 `setSession`, `clearSession`, `setUser`。
2. **启动引导与登录注册页 (`frontend/src/components/AuthScreen.tsx`)**：
   - 应用加载时先请求 `GET /api/health`：
     - 若 `health.deployment_mode === "enterprise"` 且未登录（或 `/api/auth/me` 校验失败且 refresh 失败），显示优雅的 `AuthScreen`（支持「登录 / 注册」切换）。
     - 若 `health.bootstrap_admin_needed === true`，默认高亮注册 tab 并提示「首次部署：注册首个账号将自动成为系统管理员」。
     - 若 `health.allow_registration === false && !health.bootstrap_admin_needed`，隐藏注册 tab 并提示「当前服务器仅支持管理员开通账号」。
     - 底部保留「服务器连接设置」入口，允许桌面端用户切换回 `本机服务 (127.0.0.1:8000)` 或填写其他企业服务器 URL。
3. **API 客户端升级 (`frontend/src/api.ts`)**：
   - 企业模式下使用 `accessToken` 作为 `Authorization: Bearer <accessToken>`；收到 `401` 时自动使用 `refreshToken` 调用一次 `POST /api/auth/refresh` 并重放原请求（单飞锁防并发多次刷新）。
   - 新增：`registerAccount`, `loginAccount`, `refreshSession`, `logoutAccount`, `fetchCurrentUser`, `updateCurrentUser`, `changePassword`, `fetchStreamTicket`。
   - `getAssetUrl`、`subscribeTaskEvents`、原件预览支持传入短时效 `streamTicket`（`?ticket=...`），企业模式下绝不把长效 `accessToken` 写入 URL！
4. **顶栏用户菜单与账户安全弹窗 (`frontend/src/components/AccountModal.tsx`)**：
   - 企业模式下在顶栏右上角展示当前用户头像/姓名下拉菜单：角色标签（管理员/成员）、存储配额已用进度条（`storage_used_bytes / storage_quota_mb`）、今日任务额度（`today_task_count / daily_task_limit`）、编辑昵称与修改密码弹窗、退出登录按钮。
   - 企业模式下根据 `health.features?.includes("vault_export")` 动态隐藏「存入知识库 (Obsidian)」按钮及设置中的本地 Vault 写入操作。
5. **移动端与桌面端兼容**：
   - 保持现有浅色/深色主题、移动端底部导航、所有 v3.0 阅读/编辑/校对/VLM/导出功能完整无回退。

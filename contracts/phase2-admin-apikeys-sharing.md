# Phase 2 Contract — 管理员后台、个人 API Key、只读外部分享与全局 VLM 加密托管

> 状态：**LOCKED (v4.0-phase2)**  
> 适用成员：Codex（`backend/app/`）、Antigravity 前端 Worktree（`frontend/src/`）、Pi（`backend/tests/`, `scripts/`）。  
> **铁律**：保持 Phase 1 全部契约 100% 向后兼容；所有新增路径、请求体、响应体外层字段名、状态码与权限规则必须严格一致。

---

## 1. 新增数据库表（`backend/app/db.py` 幂等迁移）

### 1.1 `api_keys`
- `id` TEXT PRIMARY KEY（`key_<12hex>`）
- `user_id` TEXT NOT NULL REFERENCES `users(id)` ON DELETE CASCADE
- `name` TEXT NOT NULL
- `key_prefix` TEXT NOT NULL（前 16 字符展示用，如 `mkd_live_a1b2c3d`）
- `key_hash` TEXT NOT NULL UNIQUE（SHA-256 hex，严禁存明文）
- `last_used_at` TEXT
- `expires_at` TEXT
- `revoked_at` TEXT
- `created_at` TEXT NOT NULL
- 索引：`idx_api_keys_user(user_id, created_at DESC)`

### 1.2 `share_links`
- `id` TEXT PRIMARY KEY（`shr_<12hex>`）
- `task_id` TEXT NOT NULL REFERENCES `tasks(task_id)` ON DELETE CASCADE
- `owner_id` TEXT NOT NULL REFERENCES `users(id)` ON DELETE CASCADE
- `token` TEXT NOT NULL UNIQUE（`secrets.token_urlsafe(32)`）
- `title` TEXT NOT NULL
- `allow_download` INTEGER NOT NULL DEFAULT 1
- `expires_at` TEXT
- `revoked_at` TEXT
- `view_count` INTEGER NOT NULL DEFAULT 0
- `created_at` TEXT NOT NULL
- 索引：`idx_share_links_task(task_id)`、`idx_share_links_owner(owner_id, created_at DESC)`

### 1.3 `system_settings`
- `key` TEXT PRIMARY KEY
- `value_encrypted` TEXT NOT NULL（使用 `cryptography.fernet.Fernet`，Fernet key 由 `base64.urlsafe_b64encode(hashlib.sha256(signing_key).digest())` 派生）
- `updated_by` TEXT
- `updated_at` TEXT NOT NULL

---

## 2. Health 扩展（`GET /api/health`）

在 Phase 1 基础上：
- `features` 在 `enterprise` 模式下追加：`"api_keys"`, `"shares"`, `"admin"`。
- `allow_registration` 优先取 `system_settings` 中管理员动态保存的值（若未设置则回退环境变量 `settings.allow_registration`）。
- `vlm_configured` 在管理员配置了服务端托管 VLM（`vlm_enabled=true` 且有 `vlm_base_url` 与 `vlm_model`）或环境变量配置了 VLM 时为 `true`。

---

## 3. 个人 API Key 鉴权与管理（`/api/auth/api-keys`）

### 3.1 API Key 鉴权机制
- 个人 API Key 明文格式：`mkd_live_<40_hex_or_urlsafe>`。
- 请求可通过 `Authorization: Bearer mkd_live_...` 或 `X-API-Key: mkd_live_...` 认证。
- 校验：`key_hash` 存在、`revoked_at IS NULL`、（`expires_at IS NULL OR expires_at > now`）、所属用户 `is_active = 1`。命中后更新 `last_used_at` 并注入与该用户一致的 `owner_id`、配额与限流。
- **权限边界（P0 安全约束）**：
  - API Key **仅限普通业务 API**（转换、任务 CRUD、下载、导出、分享、VLM 解读、`GET /api/auth/me`、`POST /api/auth/stream-ticket`）。
  - API Key **严禁**访问 `POST /api/auth/change-password`、`/api/auth/api-keys*`、以及全部 `/api/admin/*`（统一返回 `403` `{"detail": "此操作仅允许交互式登录会话，不支持 API Key"}`）。

### 3.2 `ApiKeyPublic`
```json
{
  "id": "key_a1b2c3d4e5f6",
  "name": "CI 自动化脚本",
  "key_prefix": "mkd_live_9f8e7d6c",
  "last_used_at": null,
  "expires_at": "2027-03-03T00:00:00+00:00",
  "revoked_at": null,
  "is_active": true,
  "created_at": "2026-12-03T00:00:00+00:00"
}
```

### 3.3 路由契约（仅限 JWT 交互式会话，不可用 API Key 调用）
- `GET /api/auth/api-keys` → `200 OK`
  - 响应：`{"api_keys": [ApiKeyPublic, ...]}`（按 `created_at DESC` 排序）
- `POST /api/auth/api-keys` → `201 Created`
  - 请求体：`{"name": "CI 脚本", "expires_in_days": 90}`（`name` 1~64 字符；`expires_in_days` 可选 `int` `1..365` 或 `null`；每用户最多 20 个未吊销 Key，超限返回 `400`）
  - 响应：`{"api_key": ApiKeyPublic, "secret": "mkd_live_..."}`（`secret` 仅创建时返回一次）
- `DELETE /api/auth/api-keys/{key_id}` → `200 OK`
  - 仅本人可吊销；不存在或非本人返回 `404` `{"detail": "API Key not found"}`。
  - 响应：`{"revoked": "<key_id>"}`

---

## 4. 只读外部分享链接（`/api/tasks/{task_id}/shares` 与 `/api/shares/*`）

### 4.1 `ShareLinkPublic`
```json
{
  "id": "shr_a1b2c3d4e5f6",
  "task_id": "abcd1234ef56",
  "token": "random_url_safe_token",
  "title": "季度技术报告",
  "filename": "report.pdf",
  "allow_download": true,
  "expires_at": null,
  "revoked_at": null,
  "view_count": 3,
  "is_active": true,
  "created_at": "2026-12-03T00:00:00+00:00"
}
```

### 4.2 需登录管理路由
- `POST /api/tasks/{task_id}/shares` → `201 Created`
  - 校验任务属于 `current_user.id`（非本人统一 `404`）；任务状态必须为 `completed`（否则 `400` `{"detail": "仅已完成的文档支持创建分享链接"}`）。
  - 请求体：`{"title": "可选标题", "expires_in_hours": 168, "allow_download": true}`（`title` 默认取任务 `filename`，≤ 120 字符；`expires_in_hours` 可选 `1..8760` 或 `null`）。
  - 响应：`{"share": ShareLinkPublic}`
- `GET /api/tasks/{task_id}/shares` → `200 OK`
  - 非本人任务统一 `404`。
  - 响应：`{"shares": [ShareLinkPublic, ...]}`
- `GET /api/shares` → `200 OK`
  - 列出当前登录用户创建的全部外部分享。
  - 响应：`{"shares": [ShareLinkPublic, ...]}`
- `DELETE /api/shares/{share_id}` → `200 OK`
  - 所有者或管理员可撤销；非本人（且非管理员）返回 `404`。
  - 响应：`{"revoked": "<share_id>"}`

### 4.3 公开只读访问路由（免登录，按 IP 限流）
- `GET /api/shares/{token}` → `200 OK`
  - 若 token 不存在、已撤销（`revoked_at IS NOT NULL`）、已过期、或关联任务不存在/未完成，统一返回 `404` `{"detail": "分享链接不存在或已失效"}`。
  - 访问成功自增 `view_count`，响应：
    ```json
    {
      "share": {
        "id": "shr_xxx",
        "title": "季度技术报告",
        "filename": "report.pdf",
        "engine_used": "docling",
        "allow_download": true,
        "view_count": 4,
        "created_at": "...",
        "expires_at": null,
        "owner_display_name": "Alice",
        "assets": ["fig_01.png"]
      },
      "markdown": "# ..."
    }
    ```
  - **P0 脱敏**：严禁返回 `owner_id`、`email`、`source_url`、`options` 等内部隐私字段。
- `GET /api/shares/{token}/assets/{filename}` → `200 OK`
  - 仅在分享有效时返回对应任务的提取插图；严格路径穿越校验 + HTML/SVG 加 `Content-Security-Policy: sandbox; default-src 'none'`。
- `GET /api/shares/{token}/download` → `200 OK`
  - 分享无效返回 `404`；`allow_download == false` 返回 `403` `{"detail": "该分享链接未开启下载权限"}`；否则返回 `text/markdown; charset=utf-8` 附件。

---

## 5. 管理员后台接口（`/api/admin/*`，严格 RBAC：`role == "admin"` + JWT 交互式会话）

- 未登录 → `401`；普通 `member` 或使用 API Key → `403` `{"detail": "需要管理员权限"}`（API Key 提示不支持 API Key）。

### 5.1 `GET /api/admin/overview` → `200 OK`
```json
{
  "users": { "total": 12, "active": 11, "admins": 2 },
  "tasks": { "total": 240, "completed": 225, "failed": 10, "active": 5, "today": 18 },
  "storage": { "used_bytes": 52428800, "quota_bytes": 12884901888 },
  "shares": { "active": 8 },
  "api_keys": { "active": 5 },
  "system": {
    "version": "4.0.0",
    "deployment_mode": "enterprise",
    "engines": { "markitdown": true, "docling": true }
  }
}
```

### 5.2 `GET /api/admin/users?q=&role=&is_active=&limit=50&offset=0` → `200 OK`
- 排除 `local-user`（或仅统计真实企业用户）。
- 响应：`{"users": [UserPublic, ...], "total": <int>}`

### 5.3 `POST /api/admin/users` → `201 Created`
- 请求体：`{"username": "...", "email": "...", "password": "...", "display_name": "...", "role": "member", "storage_quota_mb": 1024, "daily_task_limit": 200}`（校验同注册规则，重复返回 `409`）。
- 响应：`{"user": UserPublic}`

### 5.4 `PATCH /api/admin/users/{user_id}` → `200 OK`
- 请求体（全可选）：`{"display_name": "...", "role": "admin"|"member", "is_active": true|false, "storage_quota_mb": 2048, "daily_task_limit": 500}`（配额需 `>= 1` 且合理上限）。
- **防自锁红线（P0）**：
  - 不可将当前管理员自己设为 `is_active: false`；
  - 不可将系统中最后一个活跃 `admin` 降级为 `member` 或停用 → 返回 `400` `{"detail": "不能停用当前账号或降级系统最后一个管理员"}`。
- 停用某用户时，**立即吊销该用户所有未吊销 `refresh_tokens` 与 `api_keys`**！
- 响应：`{"user": UserPublic}`

### 5.5 `POST /api/admin/users/{user_id}/reset-password` → `200 OK`
- 请求体：`{"new_password": "NewPassword123"}`（需满足 8~128 位含字母和数字；同时吊销该用户全部 `refresh_tokens`）。
- 响应：`{"ok": true}`

### 5.6 `GET /api/admin/audit-logs?action=&user_id=&limit=50&offset=0` → `200 OK`
- 响应：
  ```json
  {
    "logs": [
      {
        "id": "...",
        "user_id": "usr_xxx",
        "username": "alice",
        "action": "admin.user_update",
        "resource_type": "user",
        "resource_id": "usr_yyy",
        "ip_address": "127.0.0.1",
        "status_code": 200,
        "detail": "...",
        "created_at": "..."
      }
    ],
    "total": 120
  }
  ```

### 5.7 `GET /api/admin/settings` & `PUT /api/admin/settings` → `200 OK`
- 响应（`GET` 与 `PUT` 一致）：
  ```json
  {
    "settings": {
      "allow_registration": true,
      "default_user_storage_quota_mb": 1024,
      "default_user_daily_task_limit": 200,
      "vlm_enabled": false,
      "vlm_base_url": "",
      "vlm_model": "",
      "vlm_prompt": "",
      "vlm_api_key_configured": false,
      "vlm_api_key_hint": ""
    }
  }
  ```
- `PUT` 请求体（全可选）：上述字段 + `"vlm_api_key": "..."`：
  - 未传或 `""`：保留当前加密存储的密钥不变；
  - 传入 `"__CLEAR__"`：清除加密存储的密钥；
  - 传入非空新值：经 Fernet 加密写入 `system_settings`，绝不在响应或审计日志中回显明文；`vlm_api_key_hint` 仅返回末 4 位如 `****abcd`。
  - 若 `vlm_base_url` 非空且开启 SSRF 防护，须通过 SSRF 校验（否则返回 `400`）。
- 当系统设置了托管 VLM 且用户请求未自定义 `base_url` / `api_key` 时，VLM 解析自动使用管理员加密托管的全局配置（同样严格防跨 `base_url` 偷取服务端 Key）。

---

## 6. 前端 Phase 2 交付契约（`frontend/src/`）

1. **公开只读分享页 (`frontend/src/components/PublicShareView.tsx`)**：
   - 应用入口检测 `window.location.pathname` 匹配 `/^\/s\/([A-Za-z0-9_-]+)$/` 或 `window.location.hash` 匹配 `/^#\/s\/([A-Za-z0-9_-]+)$/` 时，跳过登录直接渲染 `PublicShareView`；
   - 展示标题、作者昵称、浏览次数、过期提示、目录大纲、Markdown/KaTeX/代码块安全渲染（插图指向 `/api/shares/{token}/assets/{filename}`）、主题切换、`allow_download` 为 true 时显示下载 `.md` 按钮；无效/失效链接展示友好空态页。
2. **文档分享弹窗 (`frontend/src/components/ShareModal.tsx`)**：
   - 在文档工作区顶栏提供「分享」按钮（仅企业模式且 `selectedTask.status === "completed"` 时展示）；
   - 创建分享（标题、有效期 24h/7天/30天/永久、允许下载开关）、复制分享链接（生成 `${window.location.origin}/#/s/${share.token}` 确保无论静态托管或开发服务器都能直接打开）、查看访问次数与撤销链接。
3. **账户弹窗升级 (`frontend/src/components/AccountModal.tsx`)**：
   - 升级为标签页结构：「个人资料与安全」+「API Key 管理」+「我的分享」；
   - API Key 标签页支持创建、一次性明文展示与复制（附 `curl` 示例）、列表查看前缀/最近使用/过期时间与一键吊销；我的分享标签页支持集中查看和撤销已创建的外部分享。
4. **管理员控制台 (`frontend/src/components/AdminConsoleModal.tsx`)**：
   - 仅当 `isEnterpriseServer && user?.role === "admin"` 时在顶栏显示「管理后台」入口；
   - 包含 4 个标签页：
     1. **系统总览**（KPI 卡片 + 存储占比进度条 + 双引擎状态）
     2. **用户与配额**（搜索、管理员新建用户表单、角色切换、启停开关、配额修改、重置密码）
     3. **系统与全局 VLM**（公开注册开关、默认新用户存储/日任务配额、服务端加密托管 VLM 配置与密钥清除）
     4. **审计日志**（按操作类型筛选与翻页浏览）
   - 全流程零外部 CDN、零不安全 `innerHTML`、零 TypeScript 报错。

# Phase 3 Contract — 生产级运维可观测、反代安全、一体化部署与上线预检

> 状态：**LOCKED (v4.0-phase3)**  
> 目标：补齐从「功能完备」到「可直接上线稳定运行」的最后一公里工程能力，保持简洁实用、零过度设计。

---

## 1. 新增配置项（`backend/app/config.py`）

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TRUSTED_PROXIES` | `""` | 逗号分隔的可信反代 IP 或 CIDR（如 `127.0.0.1,10.0.0.0/8,172.16.0.0/12`）。**仅当直连 socket peer IP 命中该白名单时**，才从 `X-Forwarded-For` 右起跳过可信代理取真实客户端 IP；未配置或未命中时继续使用直连 peer IP（防伪造 XFF 绕过限流）。 |
| `SERVE_STATIC_DIR` | `""` | 可选：指向已构建的前端目录（如 `../frontend/dist`）。配置且存在 `index.html` 时，FastAPI 自动提供静态文件与 SPA 路由回退（不拦截 `/api/*` 与 `/docs`/`/openapi.json`），支持单进程同源部署。 |
| `LOG_FORMAT` | `text` | `text` 或 `json`（生产建议 `json`，每条结构化输出含 `ts`, `level`, `logger`, `message`, `request_id`） |
| `LOG_LEVEL` | `INFO` | 日志级别（`DEBUG` / `INFO` / `WARNING` / `ERROR`） |

---

## 2. 探针与可观测性接口（免鉴权）

### 2.1 `GET /api/health/live` → `200 OK`
```json
{
  "status": "alive",
  "version": "4.0.0"
}
```
- 容器 Liveness 探针，零数据库锁开销。

### 2.2 `GET /api/health/ready` → `200 OK` / `503 Service Unavailable`
```json
{
  "status": "ready",
  "version": "4.0.0",
  "checks": {
    "database": "ok",
    "storage": "ok"
  }
}
```
- 校验 SQLite 可执行 `SELECT 1` 且 `DATA_DIR` 可写；任一项失败返回 `503` 且 `status: "not_ready"`，详细错误信息放在 `checks.<name>`。

### 2.3 `X-Request-ID` 追踪头
- 每个 HTTP 响应必须携带 `X-Request-ID` 响应头：
  - 若客户端传入合法的 `X-Request-ID`（仅限 `^[A-Za-z0-9._-]{1,64}$`），原样透传；
  - 否则由服务端生成随机 hex ID。
- 搭配 `LOG_FORMAT=json` 可关联全链路请求日志。

### 2.4 启动孤儿临时目录清扫
- 服务启动 `lifespan` 时自动清扫 `DATA_DIR` 下上次异常中断残留的 `.upload-*` 与 `.download-*` 孤儿目录。

---

## 3. 生产级部署与预检资产

1. **`backend/Dockerfile`**：
   - 使用非 root 用户运行，配置 `HEALTHCHECK` 探测 `/api/health/live`，显式单 worker（匹配 SQLite WAL + 进程内任务队列与限流，见 `docs/DECISIONS.md`）。
2. **`deploy/Dockerfile.frontend` & `deploy/nginx.conf`**：
   - 多阶段构建前端并由 Nginx Alpine 托管：`/api/` 反代至 `backend:8000`（含 `proxy_buffering off` 保障 SSE 实时流、`client_max_body_size 200M`、`X-Forwarded-For` 与 `X-Real-IP` 传递），SPA 回退 `try_files $uri $uri/ /index.html`（支持 `/s/:token` 与 `/#/s/:token`），静态资源长缓存与安全响应头。
3. **`docker-compose.yml` & `.env.production.example`**：
   - 一键生产编排（`backend` + `web`），持久化 `markitdown_data` 卷，默认 `REQUIRE_EXPLICIT_JWT_SECRET=true`、`DEPLOYMENT_MODE=enterprise`、`TRUSTED_PROXIES=127.0.0.1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`。
4. **`scripts/preflight_production.py`**：
   - 一键生产上线前预检脚本：校验 `verify_phase1_security.py`、`verify_phase2_security.py`、配置安全基线检查（若传入 `--env-file` 校验无弱密钥、生产强制 `JWT_SECRET` ≥ 32 字节、`DEPLOYMENT_MODE=enterprise`、`SSRF_PROTECTION` 未关闭）与文件完整性，退出码 0 表示可上线。

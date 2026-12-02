# CLAUDE.md

请严格遵守项目根目录 `AGENTS.md` 中的全部协作规范、目录所有权与企业级安全红线。

- 执行 `worktree` 开发任务时：
  - 仅修改任务书中允许的目录（通常为 `frontend/src/` 及相关前端配置），严禁越界改动 `backend/`、`contracts/`、`docs/`、`AGENTS.md` 等文件。
  - 严格遵守 `contracts/` 中锁定的 API 路径、请求/响应外层字段名、状态码和错误结构。
  - 严禁在前端硬编码密钥、使用不安全 `innerHTML` 或引入外部 CDN；严禁把长效 Access Token 拼接到 URL 查询参数。
  - 验证通过（`npm run build` 零报错）后必须在当前 worktree 分支完成 `git commit`。
- 执行 `review` 任务时：
  - 保持严格只读，不修改任何文件。
  - 重点核查：前后端字段一致性、多租户越权（IDOR）、SSRF/路径穿越/XSS、密钥与 Token 泄露、边界与并发竞态，按 P0/P1/P2 输出文件与行号。

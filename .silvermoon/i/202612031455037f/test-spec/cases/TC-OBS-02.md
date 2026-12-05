# TC-OBS-02: `daemon-ui-observability-panel`

- **阶段**：实现测试（自动化）
- **所属模块**：`apps/cli`

## 前置条件

1. 启动包含 `DaemonTelemetry` 的本机 Daemon 回环服务，并执行若干 CLI
   API 请求产生访问与 SQL 统计记录。

## 操作步骤

1. 以合法回环 `Host` 请求 `GET /api/status` 与 `GET /`。
2. 以非回环 `Host` 或非法 `Origin` 请求 `GET /api/status`，以 `POST` 请求 `/` 与
   `/api/status`。

## 预期结果

1. `GET /api/status` 返回 `v: 1` 快照，包含 `observability` 字段（含
   `activeTasks`、`recentRequests`、`slowEvents`、`sqlStats`），且无任何密钥或 Token 泄漏。
2. `GET /`
   返回零外部依赖 HTML，包含「总览与观测」面板与慢 SQL／最近请求视图，并保持既有 CSP、`X-Frame-Options: DENY`
   与 `Cache-Control: no-store` 安全头。
3. 非法 `Host`/`Origin` 返回 403，非 `GET`/`HEAD` 请求返回 405。

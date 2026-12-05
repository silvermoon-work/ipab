# TC-API-01: `daemon-auth-and-token-isolation`

- **阶段**：实现测试（自动化）
- **所属模块**：`apps/cli`

## 前置条件

1. 使用独立临时 `stateDir` 启动本机 Daemon 回环服务。

## 操作步骤

1. 检查 `<stateDir>/swarm-daemon/endpoint.json` 的内容结构与文件权限（POSIX 下为
   `0o600`）。
2. 调用公开 `daemonEndpoint(stateDir)` 与内部 `daemonClientEndpoint(stateDir)`
   比较返回字段。
3. 向受鉴权端点（如
   `GET /v1/host/config`、`POST /v1/daemon/shutdown`）分别发送：无 Token 请求、错误 Token 请求、非法
   `Host`/`Origin` 请求、正确 Bearer Token 请求。
4. 读取 `GET /api/status` 与脱敏诊断日志。

## 预期结果

1. `endpoint.json` 含 `{ pid, port, token }`（64 hex），权限符合私有保护要求。
2. `daemonEndpoint()` 不包含 `token` 字段；`daemonClientEndpoint()` 返回有效
   `token` 且经 `/health` 校验 `pid`/`stateDir`。
3. 未鉴权、错 Token 或非法 Host/Origin 均返回 403 且不含 CORS 头；正确 Token 返回 200。
4. `/api/status` 与日志中绝不出现 Token 原文。

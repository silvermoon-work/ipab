# TC-OBS-01: `telemetry-sql-and-slow-events`

- **阶段**：实现测试（自动化）
- **所属模块**：`apps/cli`

## 前置条件

1. 在独立临时 `stateDir` 启动受管 Daemon，设置较低的慢 SQL 测试阈值（如
   `IPAB_DAEMON_SLOW_SQL_MS=0` 或模拟慢操作）并启用 `DaemonTelemetry`。

## 操作步骤

1. 通过回环 API 执行包含敏感参数（如配置密钥）与普通读写 SQL 的请求，并触发一次模拟慢 SQL
   / 慢协调等待事件。
2. 读取 Daemon 内存中的 `observability` 快照及
   `<stateDir>/swarm-daemon/telemetry.log`。
3. 检查 `state.sqlite` 与 `retention.sqlite` 的表结构与写入记录。

## 预期结果

1. `recentRequests`、`slowEvents` 与 `sqlStats` 均正确记录了
   `requestId`、API 路由、耗时与规范化 SQL 指纹。
2. `telemetry.log` 与内存快照中不包含任何绑定参数明文、Bearer Token 或
   `pointers.apiKey`。
3. 观测日志仅落盘于 `swarm-daemon/telemetry.log`，未向 `state.sqlite` 或
   `retention.sqlite` 写入任何观测表或日志行。

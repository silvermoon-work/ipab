# 测试规格索引

本索引对应 `test-scope/Spec.md`
的全部测试用例，每个用例的详细前置条件、操作步骤与预期结果独立存放在 `cases/`
目录。

## 实现测试（自动化）

| 用例编号  | 用例标识                                | 所属分组                                        | 用例文件                                   |
| --------- | --------------------------------------- | ----------------------------------------------- | ------------------------------------------ |
| TC-RET-01 | `retention-nonblocking-prepare`         | Retention 两阶段无锁 I/O 与单所有者存储协调     | [cases/TC-RET-01.md](./cases/TC-RET-01.md) |
| TC-RET-02 | `retention-gc-and-crash-safety`         | Retention 两阶段无锁 I/O 与单所有者存储协调     | [cases/TC-RET-02.md](./cases/TC-RET-02.md) |
| TC-RET-03 | `retention-reconcile-and-shared-source` | Retention 两阶段无锁 I/O 与单所有者存储协调     | [cases/TC-RET-03.md](./cases/TC-RET-03.md) |
| TC-API-01 | `daemon-auth-and-token-isolation`       | Daemon 5 大顶级领域 HTTP 回环 API 与薄 CLI 包装 | [cases/TC-API-01.md](./cases/TC-API-01.md) |
| TC-API-02 | `store-and-host-domain-apis`            | Daemon 5 大顶级领域 HTTP 回环 API 与薄 CLI 包装 | [cases/TC-API-02.md](./cases/TC-API-02.md) |
| TC-API-03 | `swarms-fs-composition-and-cas`         | Daemon 5 大顶级领域 HTTP 回环 API 与薄 CLI 包装 | [cases/TC-API-03.md](./cases/TC-API-03.md) |
| TC-API-04 | `runs-prepare-ipc-finish-and-history`   | Daemon 5 大顶级领域 HTTP 回环 API 与薄 CLI 包装 | [cases/TC-API-04.md](./cases/TC-API-04.md) |
| TC-API-05 | `daemon-auto-start-and-exemptions`      | Daemon 5 大顶级领域 HTTP 回环 API 与薄 CLI 包装 | [cases/TC-API-05.md](./cases/TC-API-05.md) |
| TC-OBS-01 | `telemetry-sql-and-slow-events`         | Daemon 统一观测、慢 SQL 采集与自带 WebUI        | [cases/TC-OBS-01.md](./cases/TC-OBS-01.md) |
| TC-OBS-02 | `daemon-ui-observability-panel`         | Daemon 统一观测、慢 SQL 采集与自带 WebUI        | [cases/TC-OBS-02.md](./cases/TC-OBS-02.md) |

## 部署测试（端到端／手工）

| 用例编号  | 用例标识                       | 所属分组                                     | 用例文件                                   |
| --------- | ------------------------------ | -------------------------------------------- | ------------------------------------------ |
| TC-E2E-01 | `e2e-concurrent-sync-and-open` | 真实设备并发同步与 Daemon 自带 UI 端到端验证 | [cases/TC-E2E-01.md](./cases/TC-E2E-01.md) |
| TC-E2E-02 | `e2e-daemon-ui-and-telemetry`  | 真实设备并发同步与 Daemon 自带 UI 端到端验证 | [cases/TC-E2E-02.md](./cases/TC-E2E-02.md) |

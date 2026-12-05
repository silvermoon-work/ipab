# 测试范围

## 实现测试（自动化）

- `describe("Retention 两阶段无锁 I/O 与单所有者存储协调")`
  - `test("TC-RET-01 retention-nonblocking-prepare")`: 长耗时慢源
    `retain`/`retainDirect` 期间，并发 `registerOwnerAsync` 与本地块 `retain`
    不被 30s 互斥锁阻塞。
  - `test("TC-RET-02 retention-gc-and-crash-safety")`: 锁外 `prepare`
    期间并发触发 GC 或模拟崩溃恢复，durable
    intent 完整保护目标根不被误删且可安全恢复。
  - `test("TC-RET-03 retention-reconcile-and-shared-source")`: `reconcile`
    不重检其他 owner 已 pinned 根；`withLocalSource` 共享父 `Retention`
    协调器并支持单进程快速路径。
- `describe("Daemon 5 大顶级领域 HTTP 回环 API 与薄 CLI 包装")`
  - `test("TC-API-01 daemon-auth-and-token-isolation")`: Bearer Token 存于受保护
    `endpoint.json`，拒绝未鉴权/非法 Host/Origin 请求，且公开接口与日志不泄漏 Token。
  - `test("TC-API-02 store-and-host-domain-apis")`: `/v1/store/*` 与
    `/v1/host/*` 覆盖原有本地存储/Pin/配置语义；`swarm use` 仅操作
    `swarm.default`，Daemon 无隐式当前 Swarm 状态。
  - `test("TC-API-03 swarms-fs-composition-and-cas")`: `/v1/swarms/fs/*`
    归并承载 `fs`/`publish`/`register`/`templates`/`skills` 组合操作，验证
    `expect` CAS 原子性与 `local` Swarm 零网络副作用。
  - `test("TC-API-04 runs-prepare-ipc-finish-and-history")`: `open`/`exec` 通过
    `/v1/runs/*` 与 CLI 本地子进程协作完成 App 运行、IPC 桥接、取消清理及
    `/v1/runs` 历史查询/删除。
  - `test("TC-API-05 daemon-auto-start-and-exemptions")`: 非豁免命令（含 `local`
    Swarm 与 `daemon ui`）统一按需拉起本机 Daemon；`--help`/`--version`/`doctor`
    豁免直连。
- `describe("Daemon 统一观测、慢 SQL 采集与自带 WebUI")`
  - `test("TC-OBS-01 telemetry-sql-and-slow-events")`: 三层观测经
    `AsyncLocalStorage` 关联 `requestId`，慢 SQL/慢协调写入环形缓冲与脱敏
    `telemetry.log`，不记录参数明文且不写回业务库。
  - `test("TC-OBS-02 daemon-ui-observability-panel")`: `/api/status` 返回
    `observability` 快照，内置 `/`
    页面零外部依赖展示活跃任务、最近请求与慢 SQL 统计，保持只读与安全头。

## 部署测试（端到端／手工）

- `describe("真实设备并发同步与 Daemon 自带 UI 端到端验证")`
  - `test("TC-E2E-01 e2e-concurrent-sync-and-open")`: 真实后台 Daemon 同步远程 Swarm 期间，前台并发
    `ipab open` 本地内容或 `local` Swarm 及时打开不卡顿、不报锁超时。
  - `test("TC-E2E-02 e2e-daemon-ui-and-telemetry")`: 运行
    `ipab daemon ui --open`
    自动拉起/连接本机 Daemon 并打开内置 UI，页面实时展示 Swarm 状态、CLI 访问记录与慢 SQL 面板。

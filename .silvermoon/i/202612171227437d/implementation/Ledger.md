# 实现记录（Ledger）：OS 风格的 Session 资源压力与后台回收

> Idea：`202612171227437d`；alias：`session-resource-pressure-management`。
> 上游已接受 `test-spec` tree：`052b111b343286a7194382037eeab8fe8250690a`。

## 实现内容（做了哪些东西）

- **主实现提交**：`2e01d408`（`feat(app-protocol,cli): implement OS-style session resource pressure and background reclamation`）
- **主干整合与 `console-as-normal-app` /
  ARCH 修订合并提交**：`81624ba2`（`merge: integrate origin/main (console-as-normal-app and ARCH fixes) into session-resource-pressure-management`）
- **核心代码与文档变更**：
  - `@ipab/app-protocol`（`packages/app-protocol/src/{types,protocol}.ts`）：
    - 扩展 `ShutdownRequestReason` 增加 `"resource_pressure"` 与
      `SHUTDOWN_REQUEST_REASONS` 校验集合；
    - 新增 ABI v1 后台保留能力常量
      `IPAB_BACKGROUND_RETENTION_CAPABILITY = "background-retention"`、租约类型
      `SessionBackgroundRetention` / `IpabBackgroundRetentionExtension` 及
      `lifecycle.retention.set` / `lifecycle.retention.release` /
      `lifecycle.retention.response` 控制帧与严格守卫。
  - 跨平台零原生依赖进程树内存采样（`apps/cli/src/process-memory.ts`）：
    - 实现 Linux `/proc` + `/proc/meminfo`、macOS `ps` +
      `vm_stat`、Windows 单次批量 `Get-CimInstance Win32_Process` +
      `os.freemem()` 采样器，独立输出
      `daemonRssBytes`，支持 5 秒缓存与单飞合并，异常/超时严格降级为
      `null`（`"unavailable"`），绝不伪造为 `0`。
  - 纯资源压力引擎与实时配置（`apps/cli/src/session-pressure.ts`、`apps/cli/src/config.ts`）：
    - 实现确定性候选排序
      `rankReclaimCandidates`、双指标滞回状态机（`normal`/`high`/`critical`）；
    - 新增 12 个免重启实时生效 `session.*` 配置项（`session.maxManaged` 默认
      `8`、`session.viewportIdleTtlMs` 默认 `300000`、`session.memoryLimitMb` 与
      `session.memoryPressureHighPercent` 默认 `null` Opt-in 等）。
  - `SessionRegistry`
    与 IPC 接线（`apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/context-types.ts`、`apps/cli/src/context.ts`、`apps/cli/src/ipc.ts`）：
    - 三态分级（`foreground` / `background_retained` /
      `background_reclaimable`）、按会话
      `attachedViewports: Map<string, number>`
      空闲清扫、被动轮询不续活、环路安全统一前台判定
      `isSessionEffectivelyForeground`、`hasActiveSessionClients`
      保护非终态父嵌入引用；
    - 条件化广告
      `"background-retention"`（仅 Daemon 托管会话，不向 CLI 来源会话广告）与 App
      IPC / Operator 双通道租约管理；
    - 无死锁两阶段容量协调
      `acquireCapacitySlot`（覆盖全部 5 个占槽入口、防重复挑中
      `attemptedSessionIds`、规范化 `console.cid`
      至多 1 个独立专用管理槽位、增强 `MAX_SESSIONS_REACHED`
      `blockedSummary`）；
    - 有界协商退出 → 强杀前二次复核（`lifecycleEpoch` + 并发 `user_close`
      抢占中止）→ 受控强制终止（`pendingKillReasonCode = "resource_pressure_killed"`、`uncertain`
      未验证退出保持占槽、严格隔离 `user_close`、保全历史与交接便签）；
    - Opt-in 内存压力周期监控器、`disposed` 防复活与
      `memorySampleIntervalMs: 0 -> >0` 热恢复、50 条回收事件环形缓冲。
  - HTTP / CLI / MCP / Browser Host /
    Console 宿主端口与文档（`apps/cli/src/{daemon-api,daemon-mcp,daemon-browser-host,daemon-client,cli,cli-spec,system-console}.ts`、`docs/reference.md`、`skills/ipab/references/USAGE.md`）：
    - 新增
      `PUT/DELETE /v1/sessions/:id/retention`、`GET /v1/sessions/pressure`、`ipab session retain/unretain/pressure`、MCP 静态工具
      `session_retention_set`（可见工具 49→50，会话工具 10→11）；
    - 增强 `GET /v1/daemon/status` 与 MCP `daemon_status`（采用
      `sampleMemory: false` 非阻塞缓存视图避免探活延迟）；
    - 扩展 System
      Console 宿主只读观测（`lifecycleTier`、`reclaimable`、`backgroundRetention`、`memoryBytes`、`overview.pressure`），零改动外部
      `ipab-apps` / `ipab-sdk` 仓库。

## 测试用例变更记录

- 新增：
  - `apps/cli/test/process-memory.test.ts`（`TC-02`：Linux/macOS/Windows 纯解析器、降级与本机真实父子进程树实时内存探针）
  - `apps/cli/test/session-config.test.ts`（`TC-13` 配置部分：12 项 `session.*`
    键默认值、环境变量优先级、校验与运行期夹紧）
  - `apps/cli/test/daemon-session-pressure.test.ts`（`TC-03`–`TC-12` 及 6 项
    `code-review` 专项回归，共 19 个用例）
  - `apps/cli/test/daemon-session-pressure-e2e.test.ts`（HTTP/CLI/MCP/Browser 契约测试 +
    `release-e2e` 真实隔离 Daemon 子进程配额自动回收、Console 专用槽、真实 App
    IPC 保留与强杀升级）
- 修改：
  - `packages/app-protocol/test/protocol.test.ts`（`TC-01`：`"resource_pressure"`
    与 `lifecycle.retention.*` 帧校验，23 项通过）
  - `apps/cli/test/app-sdk-abi.test.ts`（扩展模拟传输帧联合类型）
  - `apps/cli/test/daemon-mcp-tools.test.ts`（更新工具计数 49→50、10→11，新增
    `session_retention_set`、`daemon_status` 压力字段与 `session_ui_wait`
    不续活断言）
  - `apps/cli/test/daemon-mcp-branches.test.ts`（补齐
    `getPressureSnapshot`、`session_retention_set` 分支覆盖）
  - `apps/cli/test/system-console.test.ts`（验证 Console 宿主新增生命周期/保留/内存/压力观测字段与错误隔离）
  - `apps/cli/test/daemon-embed-session.test.ts`（`TC-E14`
    对齐 Console 使用独立专用管理槽后 3 个普通子嵌入放行、第 4 个触发
    `MAX_SESSIONS_REACHED`）
- 删除：无。
- 提交 commit：`2e01d408`、`81624ba2`。

## 验证记录（验了哪些东西）

- **全仓根检查 `pnpm check`**（在合并提交 `81624ba2` 上执行，涵盖
  `format-check`、`build`、`lint-package`、`typecheck`、`lint`
  `--max-warnings=0` 与全仓 7 包 `test-ci`）：**PASSED（退出码 `0`；14/14
  Turbo 任务成功；`@ipab/cli:test-ci` 104 passed / 14 skipped，1122 tests passed
  / 504 skipped）**。
- **`@ipab/app-protocol`
  覆盖率**（`pnpm --filter @ipab/app-protocol test-coverage`）：**PASSED（2
  files / 23 tests；Statements 98.73%、Branches 99.06%、Functions 100%、Lines
  100%）**。
- **新增核心模块覆盖率**（`vitest run --coverage --coverage.include=src/process-memory.ts --coverage.include=src/session-pressure.ts test/process-memory.test.ts test/daemon-session-pressure.test.ts`）：**PASSED（2
  files / 32 tests；`process-memory.ts` 98.17% / 95.00% / 100% /
  98.62%；`session-pressure.ts` 98.05% / 96.36% / 100% / 98.80%）**。
- **合并后 12 个核心套件含真实子进程 E2E**（`vitest run test/daemon-session-pressure.test.ts test/daemon-session-pressure-e2e.test.ts test/daemon-session-registry.test.ts test/daemon-session-registry-branches.test.ts test/daemon-embed-session.test.ts test/daemon-mcp-tools.test.ts test/daemon-mcp-branches.test.ts test/daemon-browser-host.test.ts test/system-console.test.ts test/console-singleton-session.test.ts test/daemon-api.test.ts test/daemon-api-branches.test.ts`）：**PASSED（12/12
  files，345/345 tests，包含 `release-e2e` 真实隔离 Daemon 子进程验证）**。
- **独立 `code-review`
  审查**：识别的 6 项边界与竞态问题（Console 槽位顺序、后台嵌入子会话
  `hasActiveSessionClients`、`attemptedSessionIds`、Step 4 无条件
  `lifecycleEpoch` 复核、`registerCliChannelSession` 重连 TOCTOU、`dispose()`
  定时防复活与 `0 -> >0` 热重载）均已修复并补齐专项回归测试。

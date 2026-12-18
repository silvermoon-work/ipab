# 部署记录（Ledger）

> 本文件是 `deployment`
> 阶段的主入口台账，记录「部署了哪些东西、验了哪些东西」以及用户亲手验收指引。本阶段采用
> `consensus`：先由 Agent 在隔离环境对实际本地构建产物完成真实自测，再由用户亲手操作验证并明确接受后记录
> `deployment` 的 `accept`（`authority: "user"`）。

## 部署内容（部署了哪些东西）

- **Idea
  / 分支**：`202612171227437d`（`session-resource-pressure-management`），工作树
  `D:\Code\ipab.worktrees\ipab-session-lifecycle-management`
- **关键提交（Commits）**：
  - `2e01d408` —
    `feat(app-protocol,cli): implement OS-style session resource pressure and background reclamation`
  - `81624ba2` —
    `merge: integrate origin/main (console-as-normal-app and ARCH fixes) into session-resource-pressure-management`
  - `dc9fc14e` —
    `docs(silvermoon): write implementation ledger for session-resource-pressure-management`
- **实际部署产物（本地可运行 CLI 构建产物）**：
  - 本地编译产物：`apps/cli/dist/main.js`（Node.js `v26.13.1`，Windows）
  - 变更覆盖模块：
    - `@ipab/app-protocol`：`background-retention` 能力声明与
      `lifecycle.retention.set` / `lifecycle.retention.release` IPC 协议
    - `@ipab/cli`：实时配置热生效（`session.maxManaged`、`session.memoryLimitMb`、`session.memoryPressureHighPercent`、`session.memoryPressureLowPercent`、`session.reclaimNegotiationTimeoutMs`、`session.reclaimExitGraceMs`、`session.reclaimRetainedOnCritical`）、OS 真实进程树内存采样（Windows
      CIM / Linux `/proc` / macOS `ps`）、三层生命周期分级（`foreground` /
      `background_retained` /
      `background_reclaimable`）、Quota 与内存压力有界协商回收及拒绝升级强杀、Console
      1 个专用管理保留槽位、CLI `session pressure / retain / unretain`、HTTP
      API 与 MCP `session_retention_set` / `session_pressure_status`
- **安全边界与未执行操作（需用户明确授权）**：
  - **未发布**任何 npm 包（遵守 npm 发布授权门禁）。
  - **未运行** `pnpm link-cli`，未覆盖用户全局 `ipab` 链接。
  - **未触碰**用户默认状态目录（`AppData\Local\ipab`），**未重启**用户正在运行的默认本地 Daemon。
- **回滚说明**：
  - 当前未替换用户全局链接与常驻 Daemon，无生产副作用；如需恢复到本次改动之前，切回
    `main` 或 `d5cccdaf` 并重新执行 `pnpm build` 即可。

## Agent 自测记录（验了哪些东西）

### 1. 自动化端到端测试套件

- 命令：`pnpm exec vitest run --root apps/cli --config D:\Code\ipab.worktrees\ipab-session-lifecycle-management\vitest.config.ts test/daemon-session-pressure-e2e.test.ts`
- 结果：**1 file passed / 3 tests passed（16.87s）**，覆盖 HTTP / CLI /
  MCP 契约、Browser Host
  SSE 附着/脱离与交互 RPC 活跃度刷新，以及真实子进程 Quota=2 自动回收、App
  IPC 后台保留、拒绝协商升级强杀和 Console 专用管理槽位。

### 2. 真实 CLI 产物隔离部署自测（`D-01` & `D-02`）

- **测试对象**：直接调用本地真实构建产物
  `node apps/cli/dist/main.js`，全程使用 OS 临时目录下的独立私密 `--state-dir`
  与 `--store-data-dir`（`%LOCALAPPDATA%\Temp\ipab-deploy-selftest-m2gsSM\state`
  与 `store`），测试完成后强制停止隔离 Daemon 并彻底删除临时目录。
- **真实 App Bundle 产物**：通过 `ipab bundle build`
  现场构建并导入 2 个真实 Node MCP App Bundle：
  - `Deploy Pressure App`：`bafybeie5xnmdomw6qqqiky4voju2uh4nbooljp5ffnto3dqeazlrfgu5uu`（支持
    `--alloc-mb` 分配真实常驻内存、`--reject-shutdown` 拒绝关闭协商，以及
    `check_capability` / `retain_self` / `release_self` MCP 工具）
  - `Deploy Console App`：`bafybeic3trpn6xobd45ly3t4pd2kixnp3pihetj5wfrqggmwgtzpacoccu`（含规范
    `resources/ipab-session.v1.json`，并通过 `ipab config set console.cid` +
    `ipab fs set ipab/apps/console` 配置为标准短名 `console`）

#### 关键步骤与实测观测证据

| 验证项                                 | 执行命令（均带隔离 `--state-dir` / `--store-data-dir`）                                                                                                                                              | 实测观测结果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 结论 |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| Daemon 启动与默认状态                  | `daemon start --json` → `daemon status --json`                                                                                                                                                       | PID `34776`、端口 `65266`；`running: true`、`maxSessions: 8`、`activeSlots: 0`、`managementSlotInUse: false`、`memoryPressure.state: "normal"`、`daemonRssBytes: 202006528`（192.6 MiB）                                                                                                                                                                                                                                                                                                    | 通过 |
| 免重启配置热生效                       | `config set session.maxManaged 2 --json` → `daemon status --json`                                                                                                                                    | 同一 Daemon PID `34776`（未重启）立即返回 `maxSessions: 2`                                                                                                                                                                                                                                                                                                                                                                                                                                  | 通过 |
| `D-01` 真实内存采样与排序              | 启动 `App-1`（`--alloc-mb 96`，PID `27584`，写入交接便签）与 `App-2`（`--alloc-mb 4`，PID `42668`），等待 15s 启动附着宽限期自然结束后执行 `session pressure --refresh --json` 与 `session pressure` | `daemonRssBytes: 177938432`（170.4 MiB）、`managedSessionsMemoryBytes: 387878912`（369.9 MiB）、`hostMemoryTotalBytes: 34140872704`（32559.3 MiB）、`hostMemoryAvailableBytes: 8367112192`（7979.5 MiB，75.5% used，`hostMemorySource: "os"`）；真实 `windows-cim` 采样显示 `App-1 = 242216960` 字节（231.0 MiB，排 `rank: 1`）、`App-2 = 145661952` 字节（138.9 MiB，排 `rank: 2`），`reasonSummary` 非空                                                                                  | 通过 |
| `D-01` Quota 满额优雅自动回收          | 在 `2/2` 满额下启动 `App-3`（`exec --json --no-browser <pressureCid>`），随后执行 `session show <id1> --json`、`session note get <id1> --json`、`session pressure --json`                            | `App-1` 真实 OS PID `27584` 已退出（`pidAlive: false`）；落盘状态 `status: "finished"`、`reason.code: "resource_pressure"`、`saved: false`（无隐式 save 或 Swarm 写入）；交接便签 `"Handoff note for App-1 before graceful quota reclaim"` 完整保留；`recentReclaims` 记录 `trigger: "quota"`、`outcome: "graceful"`、`negotiation.decision: "accepted"`；`App-3` 成功启动                                                                                                                  | 通过 |
| `D-02` 真实 App IPC 后台保留租约       | `session call <id2> check_capability --json` → `session call <id2> retain_self --args '{"reason":"batch job","ttlMs":120000}' --json` → `session show <id2> --json`                                  | `hasBackgroundRetention: true`；`App-2` 进入 `lifecycleTier: "background_retained"`、`reclaimable: false`、`backgroundRetention.owner: "app"`、`ttlMs: 120000`                                                                                                                                                                                                                                                                                                                              | 通过 |
| `D-02` 拒绝协商升级强杀                | 关闭 `App-3` 后启动 `Stubborn-App`（`--reject-shutdown`，PID `28428`，写入交接便签），等待宽限期后在 `2/2` 下启动 `New-App`                                                                          | 回收跳过受保护的 `App-2`（PID `42668` 保持 `detached` 存活）；对 `Stubborn-App` 下发 `resource_pressure` 收到 `{ accepted: false, code: "APP_BUSY", reason: "busy" }` 后升级强杀；真实 OS PID `28428` 已死（`pidAlive: false`），状态落盘 `status: "interrupted"`、`reason.code: "resource_pressure_killed"`、`signal: "SIGKILL"`、`saved: false`、`outputCid: null`，交接便签 `"Handoff note on Stubborn-App before force kill"` 完整保留；`recentReclaims` 记录 `outcome: "force_killed"` | 通过 |
| `D-02` Operator 干预与撤销             | `session retain <id2> --reason "deploy self-test" --ttl 600 --json` → `session unretain <id2> --json`                                                                                                | `retain` 将租约覆盖为 `owner: "operator"`、`lifecycleTier: "background_retained"`、`reclaimable: false`；`unretain` 返回 `released: true`，恢复为 `lifecycleTier: "background_reclaimable"`、`reclaimable: true`、`backgroundRetention: null`                                                                                                                                                                                                                                               | 通过 |
| `D-01` 满额拒绝与 Console 专用管理槽位 | 将 2 个活跃普通会话均通过 `session retain` 锁定，尝试启动第 3 个普通 App，随后执行 `exec --json --no-browser console` 与 `daemon status --json`                                                      | 普通 App 返回退出码 `1`、`code: "MAX_SESSIONS_REACHED"`（含 `reclaimAttempted: true`、`reclaimedCount: 0`、`blockedSummary`），未误杀受保护会话；裸短名 `console` 凭借 1 个专用管理保留槽位成功启动（PID `25888`），`daemon status` 展示 `Slots: 3/2 (+1 management slot)`、`managementSlotInUse: true`、`normalActiveSlots: 2`、`activeSlots: 3`、`recentReclaimsCount: 2`                                                                                                                 | 通过 |
| 清理与零残留                           | `daemon stop --force --json` → 验证 PID 退出并删除临时目录                                                                                                                                           | Daemon PID `34776` 退出（`daemonPidAliveAfterStop: false`），临时目录 `ipab-deploy-selftest-m2gsSM` 删除完毕（`CLEANUP_EXISTS: false`）                                                                                                                                                                                                                                                                                                                                                     | 通过 |

### 2. Linux 真机跨平台干净检验（`office-ubuntu` / `Linux 7.0.0 x86_64` / Node `v26.13.1`）

在远端 `office-ubuntu` 创建基于
`origin/main`（`2a9fd35e`）的独立隔离 worktree（`~/.cache/ipab-verify-202612171227437d`，不触碰原
`~/Code/ipab` 与 `~/.local/share/ipab` 常驻 Daemon，遵循远端
`registry.npmjs.org`），完成自动化套件与 10 步实机黑盒验收：

- **自动化核心套件（7 文件 /
  128 用例）**：`module-graph.test.ts`、`process-memory.test.ts`（Linux `/proc`
  探针）、`session-config.test.ts`、`daemon-session-pressure.test.ts`、`daemon-session-pressure-e2e.test.ts`（真实隔离 Daemon
  E2E）、`daemon-mcp-tools.test.ts`、`system-console.test.ts` —
  **128/128 全部通过（8.48s）**；并据此定位修复了
  `daemon-session-pressure.test.ts` `TC-07` 在高负载下的 `setImmediate`
  异步落盘竞争。
- **Linux 实机黑盒 10 步验收（`ALL_LINUX_UAT_PASSED`）**：
  - 隔离 Daemon PID `864071` 启动后默认
    `maxSessions: 8`，`config set session.maxManaged 2`
    免重启在同 PID 即时生效。
  - `session pressure --refresh --json` 走纯 Linux
    `procfs`（零子进程）：`hostSource: "procfs"`（64 GiB 宿主机 `9.6%`
    used）、`daemonRssMB: 190.5`、`App-1`（96 MiB 分配）采样 `164.6 MiB` 排
    `#1`、`App-2`（4 MiB 分配）采样 `71.8 MiB` 排 `#2`（均
    `source: "procfs"`）。
  - Quota `2/2` 下启动 `App-3`：`App-1`（PID
    `864360`）优雅回收退出（`status: "finished"`、`reason.code: "resource_pressure"`、`saved: false`、交接便签完整保留）。
  - 真实 App IPC 校验 `background-retention` 能力为 `true` 并自声明
    `owner: "app"` 租约进入 `background_retained`；在 `2/2` 下启动 `App-5`
    跳过受保护 `App-2`，对拒绝退出的 `Stubborn App-4`
    升级强杀（`pidAlive: false`、`status: "interrupted"`、`reason.code: "resource_pressure_killed"`、交接便签完整保留）。
  - Operator `session retain` 锁满 `2/2` 后：普通 App 返回退出码 `1` +
    `MAX_SESSIONS_REACHED`；裸短名 `console`
    凭借专用管理槽启动（`slots: 3/2`、`normalActiveSlots: 2`、`managementSlotInUse: true`）且二次启动命中单例复用（`reused: true`）；`session unretain`
    正常撤销。
  - 验收结束后停止临时 Daemon 并删除临时目录与远端临时 worktree（`CLEANUP_EXISTS: false`），原
    `~/Code/ipab` 与 `~/.local/share/ipab` 零干扰。

## 用户验收指引

### 方式 A：隔离状态目录零风险试用（推荐先验）

在不影响当前默认本地 Daemon 与 `AppData\Local\ipab`
的前提下，直接使用工作树构建产物进行验收：

```powershell
$tmp = Join-Path $env:LOCALAPPDATA "Temp\ipab-uat-$(Get-Random)"
$state = Join-Path $tmp "state"
$store = Join-Path $tmp "store"

# 1. 启动隔离 Daemon 并查看默认配额与内存压力摘要
node apps/cli/dist/main.js --state-dir $state --store-data-dir $store daemon start
node apps/cli/dist/main.js --state-dir $state --store-data-dir $store daemon status

# 2. 免重启热修改最大托管槽位为 2，确认立即生效
node apps/cli/dist/main.js --state-dir $state --store-data-dir $store config set session.maxManaged 2
node apps/cli/dist/main.js --state-dir $state --store-data-dir $store daemon status

# 3. 观测真实内存压力、候选排序与保留/撤销接口（需先启动至少一个 App 会话）
node apps/cli/dist/main.js --state-dir $state --store-data-dir $store session pressure --refresh
node apps/cli/dist/main.js --state-dir $state --store-data-dir $store session list
# 对某会话设置 / 撤销后台保留租约：
# node apps/cli/dist/main.js --state-dir $state --store-data-dir $store session retain <SESSION_ID> --reason "uat check" --ttl 600
# node apps/cli/dist/main.js --state-dir $state --store-data-dir $store session unretain <SESSION_ID>

# 4. 验收完毕后停止隔离 Daemon 并清理临时目录
node apps/cli/dist/main.js --state-dir $state --store-data-dir $store daemon stop --force
Remove-Item -Recurse -Force $tmp
```

### 方式 B：切换到本地正式 CLI 并重启常驻 Daemon（由用户按需自行执行）

当确认要在本机正式启用本次变更时：

1. 在工作树根目录执行 `pnpm build`（如需更新全局 `ipab`
   命令可按本机习惯链接 CLI）。
2. 执行 `ipab daemon restart` 使常驻 Daemon 加载新版本。
3. 验证核心入口：
   - `ipab daemon status`：确认展示
     `Slots: <n>/<max>`、`Tiers:`、`Memory Pressure:` 与 `Recent Reclaims:`。
   - `ipab session pressure` / `ipab session pressure --json`：确认展示真实
     `Daemon RSS`、`Managed Sessions Memory`、`Host Memory` 及回收候选排序。
   - `ipab session retain <id> --reason "..." --ttl 600` 与
     `ipab session unretain <id>`：确认可切换 `background_retained` /
     `background_reclaimable` 并可在 `ipab session list` /
     `ipab session show <id>` 中实时可见。
   - 在已接入的 MCP 客户端中调用
     `session_retention_set`（声明/续期/撤销后台保留）与
     `session_pressure_status`（查询压力快照）。
   - 执行 `ipab config set session.maxManaged <N>`（验收完成后可用
     `ipab config reset session.maxManaged` 恢复默认值
     `8`），确认无需重启 Daemon 即可在 `ipab daemon status` 中即时生效。

### 验收确认

完成上述实机核验且符合预期后，请明确回复确认接受 `deployment` 阶段，以便记录
`deployment` 的用户 `accept` 事件并推进至下一阶段。

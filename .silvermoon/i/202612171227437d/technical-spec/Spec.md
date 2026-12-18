# 核心技术规格：OS 风格的 Session 资源压力与后台回收

> Idea：`202612171227437d`；别名：`session-resource-pressure-management`。
> 本文档回答 [research-scope/Spec.md](../research-scope/Spec.md) 中标记为 `[x]`
> 的 5 个核心问题（Q1–Q5），并与 [Supplemental.md](./Supplemental.md)（Q6–Q8）
> 共同构成 Stage 3 完整技术规格。所有契约均基于当前仓库源码实现核对。

---

## Q1：三态分级与 Viewport 活跃性判定

### 1.1 运行期分级模型（`SessionLifecycleTier`）

在 `apps/cli/src/daemon-session-registry.ts` 中引入显式生命周期分级类型：

```ts
export type SessionLifecycleTier =
  "foreground" | "background_retained" | "background_reclaimable";
```

- **终态或失控会话**：`status` 为
  `"finished" | "interrupted" | "crashed"`，或未拥有控制权的 `"disconnected"`
  会话，其 `lifecycleTier = null`、`reclaimable = false`。
- **所有活跃非终态会话（`starting | active | detached | closing`）**：每次评估前先执行惰性清理（过期 MCP
  viewport 附着清理 + 过期后台保留租约清理），然后按以下严格优先级判定：

| 优先级 | 条件                                                                                          | `lifecycleTier`            | `reclaimable`                                     | 说明                                                                                   |
| ------ | --------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1      | `origin === "cli"`                                                                            | `"foreground"`             | `false`                                           | 终端进程由用户 Shell 托管，Daemon 不拥有进程终止权                                     |
| 2      | `status === "starting" \| "closing"`                                                          | `"foreground"`             | `false`                                           | 处于启动初始化或正在协商退出的瞬态，不可重复进入回收                                   |
| 3      | `status === "disconnected"`（且 `owned === true`）                                            | `null`                     | `false`                                           | 失联但占槽，需人工 `inspect`/`kill`/`cleanup`，计入 `blockedSummary.disconnectedOwned` |
| 4      | `isSessionEffectivelyForeground(session)` 为 `true`（见 §1.2）或在启动附着宽限期内（见 §1.3） | `"foreground"`             | `false`                                           | 用户或活跃前台父会话正在交互，绝不自动回收                                             |
| 5      | 存在未过期的后台保留租约（§Q2），或被任一处于 `"background_retained"` 的存活父会话嵌入        | `"background_retained"`    | `false`（普通／高压）；仅在极端压力显式开启时候选 | 主动声明的后台工作受限保护                                                             |
| 6      | 其余 Daemon 托管 `detached`（或已过附着宽限期且无任何有效前台附着的 `active`）会话            | `"background_reclaimable"` | `true`                                            | 默认可被系统回收的后台会话（含仅被后台父会话嵌入的子会话）                             |

### 1.2 三类客户端附着、统一前台判定与 MCP Viewport 活跃性修复

核对当前源码发现，`SessionRegistry.hasAttachedClients`（`apps/cli/src/daemon-session-registry.ts:2853`）简单以三类附着源非空判定活跃：`attachedBrowserClients`、`embeddedViewports`、`attachedViewports`。该实现存在两处导致会话长期卡在
`active`、或导致分类与保护守卫冲突的真实缺口：

1. **共享 MCP 连接与被动轮询污染（`apps/cli/src/daemon-session-registry.ts:5641`）**：一个 MCP 聊天会话共用同一个
   `mcpSessionId`。Agent 在同一对话中依次打开 `A`、`B`、`C` 时，三个会话的
   `attachedViewports: Set<string>` 都挂着同一个 `mcpSessionId`；若再配合长驻
   `GET /mcp`
   SSE 流或后台轮询（`session_ui_wait`、`session_inspect`、`session_list`），早已切走的
   `A` 会永远停在 `status = "active"` 而无法转入 `detached`。
2. **嵌入子会话机械视作前台**：原始 `hasAttachedClients` 只要
   `embeddedViewports.size > 0` 就返回
   `true`，导致仅被后台父会话嵌入的子会话在分类与回收守卫之间出现矛盾。

**修复方案**：

- **Session 级 MCP Viewport 附着 TTL（`SessionRegistry`，默认开启）**
  - 将 `InternalSession.attachedViewports` 从 `Set<string>` 升级为
    `Map<string, number>`，键为 `viewportId`，值为该 viewport
    **针对该特定 Session 的最近主动交互时间戳 `lastSessionActivityAtMs`**。
  - **仅以下针对该特定 Session 的真实主动交互操作**写入／刷新
    `attachedViewports.set(viewportId, now)` 并更新
    `session.lastActivityAt`（同时推进 `session.lifecycleEpoch`，见 Supplemental
    §6.1）：
    - `session_open`（`openSession`，新建或复用）
    - `session_exec`（`execSession`，新建或复用）
    - `session_view`（`viewSession`）
    - `session_call`（`callTool`）
    - `session_ui_call`（`callTool`）
    - `session_ui_fetch`（`fetchViewHtml`）
    - `session_ui_read_resource`（`readSessionResource`）
    - Browser Host 交互式 RPC／动作（`POST /ui/sessions/:id/rpc`）刷新该会话的
      `lastActivityAt`（浏览器附着本身由活跃 SSE 流维系）。
  - **被动轮询与只读／保活探测绝不刷新 `attachedViewports` 或
    `lastActivityAt`**：
    - 被动事件等待：`session_ui_wait`（`waitForSessionEvent`）
    - 只读查询／探测：`session_inspect`、`session_list`、`GET /v1/sessions/:id`、`daemon_status`、`session_note_*`、对其他 Session 的工具调用、非 Session 类 MCP 工具调用。
  - **绝不因空闲主动杀死或过期 MCP HTTP 传输流本身（`DaemonMcpServer`）**：
    - 宿主必须保持长驻的 StreamableHTTP MCP
      SSE 传输流（`GET /mcp`）存活，确保 MCP 客户端连接永不因空闲而意外断开。
    - 传输层仅通过常规 `: keepalive\n\n` 写失败或底层 `socket.destroyed` /
      `close`
      事件清理**已真实断开的死连接**，绝不设空闲超时驱逐仍存活的 MCP 传输流。
    - 活跃性收敛严格发生在 **per-session `attachedViewports` 维度**：新增
      `pruneStaleViewportAttachments(now = Date.now())`，当
      `session.viewportIdleTtlMs > 0`（默认 `300_000` ms = 5 分钟）且
      `now - lastSessionActivityAtMs >= viewportIdleTtlMs`
      时，仅从该特定 Session 的 `attachedViewports` 移除该过期
      `viewportId`（不断开底层 MCP 连接，后续再次主动交互时无缝重新附着）。移除后若
      `isSessionEffectivelyForeground(session)` 变为 `false`
      且无其他附着，立即调用 `maybeTransitionToDetached(session)` 将会话平滑转为
      `"detached"`，写入 `detachedAt = now` 并按规则挂起 `idleTimeoutMs`。
  - 触发时机：
    1. 每次容量检查、内存压力采样、`/v1/sessions/pressure`
       查询及状态汇总前同步调用（零竞态）；
    2. 独立轻量的周期清扫定时器（`unref()`，默认每 30 秒检查一次，默认开启）异步调用并持久化状态变化。
- **Browser SSE 客户端（`attachedBrowserClients`）**
  - 打开且活跃的浏览器标签页 SSE 流（`GET /ui/sessions/:id/events`）在保持连接期间直接计为真实浏览器前台附着：与多个会话共享同一传输的 MCP 客户端不同，浏览器标签页一旦关闭，底层 SSE 连接立即关闭并由既有
    `apps/cli/src/daemon-browser-host.ts` 清理逻辑移除 `attachedBrowserClients`
    成员。
  - 补充要求：对 15 秒 `: keepalive\n\n` 写入捕获同步／异步错误并检测
    `socket?.destroyed`，一旦断连立即执行 `cleanup()` 并触发
    `detachBrowserClient()`，消除半开 TCP 导致的伪前台。
- **唯一规范的环路安全前台判定函数：`isSessionEffectivelyForeground(session, visited)`**
  - 在分级判定（§1.1）与回收协商前／强杀前守卫（§5.2、Supplemental
    §6.2）中**全部统一**使用同一规范 helper，**全面替换**原始
    `hasAttachedClients` 判断：

```ts
function isSessionEffectivelyForeground(
  session: InternalSession,
  now: number,
  visited: Set<string> = new Set(),
): boolean {
  if (visited.has(session.sessionId)) {
    return false; // 环路保护
  }
  visited.add(session.sessionId);

  if (session.attachedBrowserClients.size > 0) {
    return true;
  }

  const ttlMs = this.getViewportIdleTtlMs();
  for (const lastActiveAtMs of session.attachedViewports.values()) {
    if (ttlMs === 0 || now - lastActiveAtMs < ttlMs) {
      return true;
    }
  }

  for (const embedEntry of session.embeddedViewports.values()) {
    const parent = this.sessions.get(embedEntry.parentSessionId);
    if (
      parent &&
      !isSessionTerminal(parent.status) &&
      this.isSessionEffectivelyForeground(parent, now, visited)
    ) {
      return true;
    }
  }

  return false;
}
```

- **语义一致性保证**：若某子会话仅被后台父会话嵌入（`embeddedViewports.size > 0`
  但所有存活父会话均非前台），`isSessionEffectivelyForeground(child)`
  在分类与回收守卫中均一致返回 `false`；若任一存活父会话为
  `"background_retained"`，则该子会话在优先级 5 继承
  `"background_retained"`，否则进入
  `"background_reclaimable"`，彻底消除分类与守卫自相矛盾。

### 1.3 无客户端启动附着宽限期（Launch Attach Grace）

通过 CLI/HTTP 调用 `POST /v1/sessions/open` 或 `POST /v1/sessions/exec` 时（尤其
`openBrowser: true`），会话创建瞬间尚无 `viewportId`
且浏览器 SSE 需 1–3 秒才能建连。定义常量
`DEFAULT_LAUNCH_ATTACH_GRACE_MS = 15_000`：

- 仅当
  `status === "active"`、从未有过客户端附着（`hasEverAttachedClient === false`）、`detachedAt === null`
  且 `now - openedAtMs < DEFAULT_LAUNCH_ATTACH_GRACE_MS` 时，暂判为
  `"foreground"`。
- 宽限期满仍无任何附着，或任意客户端附着后再脱离，立即失去该宽限期并转为
  `"detached"`（若无保留租约则进入 `"background_reclaimable"`）。

### 1.4 `dirty`／草稿与旧 App 兼容边界

- **`dirty` 与 `pendingDraft`
  不赋予后台保留资格**：`session.dirty === true`、`session.pendingDraft !== null`、`sdkMetadata.changedFromInput === true`
  或未提交的 `revision` 均**不**影响 `lifecycleTier` 判定，也**不**阻止会话成为
  `"background_reclaimable"`。应用须在进入后台前或收到 `resource_pressure`
  协商窗口内自行暂存／清理。
- **未适配新协议的旧 App（Legacy Apps）**：
  - 未声明 `shutdown-negotiation` 能力或未注册 `onShutdownRequest`
    处理器的旧 App（对应 `requestGracefulShutdown`
    中的 A1/A2/B 类存量 App），脱离前台后同样归入
    `"background_reclaimable"`，**不再**因拒绝或缺少安全通道而永久占槽。
  - 在 `resource_pressure` 回收路径中，旧 App 仍先走有界协商（A2 类尝试
    `fallbackCloseChannel`；A1/B 类直接返回
    `decision: "unhandled"`），若未在窗口内退出，系统按 §Q5 升级为受控强制终止，并在
    `ReclaimEventRecord`
    与诊断日志中附带迁移提示（`appCode: "LEGACY_APP_NO_SHUTDOWN_HANDLER"`，引导升级
    `@ipab/app-protocol` 注册 `onShutdownRequest` 与可选
    `setBackgroundRetention`）。

---

## Q2：Session 级主动后台保留声明（Background Retention Lease）

### 2.1 运行期租约模型与生命周期语义

在 `apps/cli/src/daemon-session-registry.ts` 与
`packages/app-protocol/src/types.ts` 中定义统一结构：

```ts
export type SessionRetentionOwner = "app" | "operator";

export interface SessionBackgroundRetention {
  readonly active: true;
  readonly reason: string;
  readonly owner: SessionRetentionOwner;
  readonly grantedAt: string; // ISO-8601 首次授予时间
  readonly updatedAt: string; // ISO-8601 最近续期／更新时间
  readonly expiresAt: string; // ISO-8601 到期时间
  readonly ttlMs: number; // 本次授予／续期的有效毫秒数
}
```

- **字段约束与校验**：
  - `reason`：必填非空字符串，去除首尾空白与控制字符后长度 `1..256`
    字符（用于审计和向用户展示“为什么此会话正在后台运行”，例如
    `"Indexing local workspace"`）。
  - `ttlMs`：严格有界正整数，最小值
    `MIN_RETENTION_TTL_MS = 1_000`（1 秒），默认值
    `session.retentionDefaultTtlSeconds * 1000`（`1_800_000` ms =
    30 分钟），最大值 `session.retentionMaxTtlSeconds * 1000`（`86_400_000` ms =
    24 小时）。超出上限时由宿主拒绝（`VALIDATION_ERROR`），不静默授予无限期保留。
- **续期（Renew）**：重复声明会刷新 `reason`、`updatedAt`、`ttlMs` 与
  `expiresAt = new Date(now + ttlMs).toISOString()`；同 `owner` 续期保留原
  `grantedAt`。
- **完成信号／主动撤销（Release）**：后台任务完成时由 App 或 Operator 显式撤销；撤销后立即清空
  `session.backgroundRetention`、取消
  `retentionTimer`、记录审计日志；若会话当前为 `detached`，立即重新挂起
  `idleTimeoutMs`。
- **自动过期自愈**：
  1. 授予／续期时为 `InternalSession` 启动 `unref()` 的 `retentionTimer`（延迟
     `expiresAt - now`），到期自动清理租约、发状态事件并重新挂起
     `idleTimeoutMs`；
  2. 在 `hasActiveBackgroundRetention(session, now)`
     中执行惰性到期检查（`Date.parse(expiresAt) <= now`
     即刻清理），确保定时器延迟或时钟跃变时不会出现过期租约继续占保护位。

### 2.2 所有权、合法调用者与权限边界

| 调用者                                       | `owner`      | 允许操作范围                                                                                                    | 冲突／覆盖规则                                                                                                                               |
| -------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 运行中的 App 子进程（经 ABI v1 IPC）         | `"app"`      | **仅限本进程对应的单一 `sessionId`**（宿主从 `ContextServer` 绑定上下文注入 `sessionId`，忽略帧中任何伪造目标） | 可创建／续期／撤销自己的 `"app"` 租约；**不可**覆盖或撤销已生效的 `"operator"` 租约（返回 `ok: false, code: "RETENTION_OWNED_BY_OPERATOR"`） |
| Operator / Agent（经 Daemon HTTP、CLI、MCP） | `"operator"` | 任意非终态、非 `disconnected` 的 Daemon 托管会话（经本地 Daemon Bearer token 或同机 MCP 鉴权）                  | 可创建／续期／撤销任意会话的租约，包括**覆盖或强制撤销失控 App 的 `"app"` 租约**                                                             |

- **严格非隐式触发**：普通 MCP 连接、`session_view`、`dirty`、草稿、`openBrowser`
  或 UI 卡片挂载**绝不**自动授予租约。
- **与 `session.singleton` 完全独立**：`apps/cli/src/app-session.ts` 中的
  `resources/ipab-session.v1.json`（`{"version":1,"singleton":true|false}`）仅控制
  `execSession`
  的单例启动／复用策略，不赋予任何后台保留资格；反之，声明了后台保留的普通 App 也不会变为单例。两者在存储、协议与调度上完全正交。

### 2.3 双声明通道契约

#### 通道 A：App 自声明（`@ipab/app-protocol` ABI v1 增量扩展）

在保持 `IPAB_ABI_VERSION = 1` 向后兼容的前提下，向 `packages/app-protocol`
新增：

1. **条件化宿主能力广告**：新增常量
   `IPAB_BACKGROUND_RETENTION_CAPABILITY = "background-retention" as const`，在
   `ContextHandler.capabilities()`（`apps/cli/src/ipc.ts`）中**仅当真正装配了绑定到 Daemon
   Session 的保留处理器（即 Daemon 托管会话）时才广告
   `"background-retention"`**；对于 CLI 直接启动的会话（`apps/cli/src/cli-daemon.ts`
   / 独立 CLI `run`，其 IPC 分发器会拒绝未知控制帧），**绝不**广告
   `"background-retention"`。App 通过
   `context.capabilities.has("background-retention")` 探测宿主是否支持。
2. **控制帧定义（`packages/app-protocol/src/protocol.ts`）**：

```ts
export interface RetentionSetFrame {
  readonly version: 1;
  readonly kind: "lifecycle.retention.set";
  readonly requestId: string; // 1..128 chars
  readonly reason: string; // 1..256 chars
  readonly ttlMs?: number; // safe integer, 1_000..retentionMaxTtlMs
}

export interface RetentionReleaseFrame {
  readonly version: 1;
  readonly kind: "lifecycle.retention.release";
  readonly requestId: string;
}

export interface RetentionResponseFrame {
  readonly version: 1;
  readonly kind: "lifecycle.retention.response";
  readonly requestId: string;
  readonly ok: boolean;
  readonly retention?: SessionBackgroundRetention | null;
  readonly error?: string;
  readonly code?: string;
}
```

3. **运行时接线**：
   - `apps/cli/src/context.ts`：向 `AppContext` 增加可选扩展接口
     `IpabBackgroundRetentionExtension`（`setBackgroundRetention(params, options)`
     / `releaseBackgroundRetention(options)`），更新 `Port.send`
     联合类型并在消息循环中分发 `isRetentionResponseFrame`。
   - `apps/cli/src/ipc.ts`：`ContextServer.receive` 在 `requestFrame(frame)`
     校验之前拦截 `isRetentionSetFrame` 和 `isRetentionReleaseFrame`，调用由
     `DaemonService` 注入且绑定 `this.sessionId` 的回调，将结果以
     `RetentionResponseFrame` 回传。`apps/cli/src/daemon-session-registry.ts` 中
     `defaultStartManagedApp` 的 fallback IPC 分发器保持同等支持。
   - **向后兼容**：旧版 App 不发该帧，零影响；新版 App 在旧宿主上检测到能力缺失时快速抛
     `IpabAbiError("OPERATION_FAILED", ...)`，不会触发旧宿主
     `Invalid IPAB context frame` 致命断连。

#### 通道 B：Operator / Agent 显式声明（HTTP / CLI / MCP）

- **Daemon HTTP（`apps/cli/src/daemon-api.ts`）**：
  - `PUT /v1/sessions/:id/retention`：请求体
    `{ reason: string; ttlSeconds?: number }`，返回
    `{ sessionId, retention, lifecycleTier }`。
  - `DELETE /v1/sessions/:id/retention`：撤销租约，返回
    `{ sessionId, released: boolean, lifecycleTier }`。
- **CLI（`apps/cli/src/cli.ts` + `daemon-client.ts`）**：
  - `ipab session retain <SESSION_ID> --reason <TEXT> [--ttl <SECONDS>]`
  - `ipab session unretain <SESSION_ID>`
- **MCP（`apps/cli/src/daemon-mcp.ts`）**：
  - 新增静态工具 `session_retention_set`：入参
    `{ sessionId: string, reason: string | null, ttlSeconds?: number }`；`reason`
    为非空字符串时授予／续期，`reason: null` 时撤销。

### 2.4 非永久豁免边界

`background_retained` 不是“免死金牌”：

1. **有界 TTL**：必须随后台任务进展主动续期，租约到期自动降级为
   `background_reclaimable`。
2. **人工绝对优先**：Operator 随时可通过 `unretain` / `session_close` /
   `session_kill` 介入。
3. **极端内存压力边界（`memory_critical`）**：在 `quota` 压力、`idle_timeout`
   与普通高压（`memory_pressure` / `"high"`）下，`background_retained`
   均受到保护；仅当系统进入 `"critical"` 内存压力、**全部**
   `background_reclaimable` 候选均已耗尽、且配置
   `session.reclaimRetainedOnCritical === true`（默认
   `false`，保证可预测性）时，才允许按确定性排序回收
   `background_retained`（仍走 §Q5 有界协商退出，且绝不触碰 `foreground`）。

---

## Q3：双路径资源压力触发模型、`idleTimeoutMs` 协同与满额管理可用性

### 3.1 路径 A：Session Quota 槽位压力（默认开启：先尝试回收，再启动或拒绝）

将
`SessionRegistry.reserveCapacitySlot()`（`apps/cli/src/daemon-session-registry.ts:3083`）升级为异步
`acquireCapacitySlot(options)`，**完整覆盖全部 5 个消耗槽位的入口**：

1. `openSession`
2. `execSession`
3. `spawnOpenTargetForEmbed`（`openTargetForEmbed` 路径）
4. `registerCliSession`
5. `registerCliChannelSession`（涵盖**新注册**与**无主重连 / unowned reconnect**
   两种重新占槽情形）

**原子 in-flight 去重合并（Coalescing Before Async Reclamation）**：

- 在 `openSession` / `spawnOpenTargetForEmbed` 与单例 `execSession`
  中，**必须**在 `await acquireCapacitySlot(...)` 之前**同步**写入
  `inFlightOpenByKey` /
  `inFlightSingletonByCid`（`inFlightSingletonExecByAppCid`），使并发针对同一可复用目标或同一单例 App 的请求自动合并到同一启动 Promise，避免触发重复淘汰或冗余回收。
- 在 `try / finally` 中严格保证：无论启动失败还是遇到 `AbortSignal`
  取消，均无条件释放槽位预留并清理对应的 `inFlightOpenByKey` /
  `inFlightSingletonByCid` 条目。

**无死锁两阶段容量协调（绝不跨异步 I/O 持锁，详见 Supplemental §6.1）**：

1. **阶段 1（短同步临界区锁内）**：
   - 检查 `this.shuttingDown`（若是则立即抛 `DAEMON_SHUTTING_DOWN`）。
   - 执行 `pruneStaleViewportAttachments(now)` 与过期租约清理。
   - **Console 专用管理预留槽位（Canonical、不可滥用）**：
     - 宿主内部将目标（无论是 `builtin://console` 还是显式原始 CID /
       `ipab://...` URI）规范解析为 `resolvedAppCid`，通过
       `isConfiguredConsoleApp(resolvedAppCid)` 与 `configuredConsoleCid`
       比对（**绝不信任调用方传入的布尔标记**）。
     - 在普通 `maxSessions` 配额**之外**保留**至多 1 个**专用管理槽位：当
       `isConfiguredConsoleApp(resolvedAppCid)` 为 `true`
       且当前尚无已配置的 Console 会话占用该管理槽位时，**直接授予该专用管理槽位并放行**——即便普通槽位已满，或者用户将
       `session.maxManaged` 调低至低于当前占槽数，System Console 仍可立即启动。
     - 若已有非单例的旧版 Console（未声明
       `singleton: true`）在运行，则该实例已占据唯一的 1 个管理槽位，第二次启动 Console 必须走普通配额，绝不可无限绕过配额；普通 App 永远不可使用该管理槽位。
   - 读取实时配置 `maxSessions = this.getMaxSessions()`；若普通占槽数
     `normalActiveSlotCount() < maxSessions`，原子执行
     `this.pendingSessionStarts++`，立即释放锁并返回 `releaseSlot` 回调。
   - 若普通槽位已满：从当前空闲（`reclaimInProgress === false`）且
     `consumesSlot === true`、`lifecycleTier === "background_reclaimable"`
     的候选中，结合最新内存快照（命中 5 秒缓存或先在锁外刷新一次轻量采样）经
     `rankReclaimCandidates` 选出 1 个目标受害者，在锁内原子标记
     `victim.reclaimInProgress = true` 并记录
     `claimedEpoch = victim.lifecycleEpoch`，**立即释放锁**。
2. **阶段 2（严格在锁外执行异步工作）**：
   - 在**不持有容量锁**的状态下调用
     `reclaimSession(victim.sessionId, { trigger: "quota", claimedEpoch, ... })`，彻底杜绝协商退出、进程终止或 embed 卸载回调反调注册表时产生死锁。
3. **阶段 3（重新获取短同步锁提交并有界重试）**：
   - 在 `finally` 中重新获取短同步锁，清除
     `victim.reclaimInProgress = false`，检查槽位是否已释放；若仍满则进入下一轮尝试。
   - 总重试次数严格有界：`maxAttempts = Math.max(1, maxSessions)`（同时单次启动仅针对可回收候选推进，遇到无可选候选即刻终止），绝不会在高并发争抢下陷入死循环。
4. 若全部有界尝试后仍无法腾出槽位，抛出增强版
   `SessionRegistryError("MAX_SESSIONS_REACHED", ...)`，在 `details`
   中明确返回：
   ```ts
   {
     maxSessions: number,
     activeCount: number,
     reclaimAttempted: true,
     reclaimedCount: number,
     reclaimFailures: readonly { sessionId: string; outcome: string }[],
     blockedSummary: {
       foreground: number,
       backgroundRetained: number,
       cliOrigin: number,
       starting: number,
       closing: number,
       disconnectedOwned: number,
     },
   }
   ```
   并在错误消息中提示通过 `session_list` / `session_close` /
   `session_retention_set` 释放资源，**绝不静默强杀**
   `foreground`、`background_retained` 或 `cli` 会话。

### 3.2 路径 B：真实内存压力（安全 Opt-in 默认值、双指标滞回、冷却期与单轮预算）

**安全默认策略（Opt-in 内存压力 vs 默认开启槽位／Viewport 治理）**：

- **默认开启**：路径 A（Session Quota 槽位压力回收）与 MCP Per-Session
  Viewport 空闲清扫（`session.viewportIdleTtlMs = 300_000`）**开箱默认开启**，立即根治 MCP 会话长期占槽与配额耗尽问题。
- **默认 Opt-in（关闭）**：`session.memoryLimitMb` 默认 `null` **且**
  `session.memoryPressureHighPercent` 默认 `null`（当用户显式开启高水位如 `90`
  时，`session.memoryPressureLowPercent` 默认 `80`）。仅当用户显式配置了
  `session.memoryLimitMb`（如 `2048`）或 `session.memoryPressureHighPercent`（如
  `90`）时，路径 B 内存压力自动回收才会生效，避免在内存紧张的开发机或自动化测试环境中意外强杀后台会话。

在 `SessionRegistry`
内置轻量周期监控器（`memoryMonitorTimer`，`unref()`，仅在至少启用一项内存触发阈值、存在至少 1 个存活 Daemon 托管会话且
`session.memorySampleIntervalMs > 0` 时启动内存压力轮询；在测试环境
`VITEST === "true"`
下默认不自动启动定时轮询，必须经显式 `options.memoryMonitor`
或注入采样器驱动）。

**双触发指标与滞回（Hysteresis）状态机**（`pressureState: "normal" | "high" | "critical"`）：

| 触发源                                                                          | 进入 `"high"`                              | 退出 `"high"` → `"normal"` | 进入 `"critical"`                  | 退出 `"critical"` → `"high"` | 默认值                                                                          |
| ------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------- | ---------------------------------- | ---------------------------- | ------------------------------------------------------------------------------- |
| **1. 托管会话内存预算**（`session.memoryLimitMb`）                              | `managedSessionsMemoryBytes >= limitBytes` | `< limitBytes * 0.85`      | `>= limitBytes * 1.15`             | `< limitBytes`               | `null`（Opt-in，显式配置正整数 MB 生效）                                        |
| **2. 宿主机可用内存水位**（`session.memoryPressureHighPercent` / `LowPercent`） | `hostMemoryUsedPercent >= highPercent`     | `< lowPercent`             | `>= Math.min(99, highPercent + 5)` | `< highPercent`              | `high = null`（Opt-in，显式设 `50..99` 启用），`low = 80`（启用 `high` 时生效） |

- 综合状态取两者最高等级：`pressureState = max(budgetState, hostState)`；若两项阈值均为
  `null`，或宿主机可用内存采集不可用且未设
  `memoryLimitMb`，则 `pressureState = "normal"`（诚实降级，不做无依据误杀）。
- **冷却期（Cooldown）**：两次自动内存压力回收轮次之间至少间隔
  `DEFAULT_RECLAIM_COOLDOWN_MS = 30_000`
  ms（仅在发生过回收尝试时刷新冷却时间戳），防止抖动或频繁重启冲击。
- **单轮回收预算（Reclaim Budget）**：
  - `"normal"`：不执行任何自动内存回收（低压力零干扰）。
  - `"high"`：单轮最多回收 `MAX_RECLAIM_PER_CYCLE = 2` 个
    `"background_reclaimable"`
    候选；采用与 §3.1 相同的两阶段无锁异步回收，每回收 1 个后重算已释放预估或重新采样，一旦降至低水位立即提前结束。
  - `"critical"`：先回收
    `"background_reclaimable"`（最多 2 个）；仅当可回收普通后台为 0 **且**
    `session.reclaimRetainedOnCritical === true` 时，本轮最多额外回收 1 个
    `"background_retained"` 候选。任何等级下均**绝不**回收 `"foreground"`。

### 3.3 与既有 `idleTimeoutMs` 的职责分工与协同

| 维度           | `idleTimeoutMs`（既有空闲计时器）                                                                 | `resource_pressure`（路径 A 槽位／路径 B 内存）                                 |
| -------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 定位           | 低压力下的软后台保洁（默认 10 分钟，可设 `0` 关闭）                                               | 资源受限时的主动压力调度与槽位／内存回收                                        |
| 覆盖对象       | 仅 `"background_reclaimable"`（**跳过** `"background_retained"`）                                 | `"background_reclaimable"`（`critical` 且显式开启时含 `"background_retained"`） |
| `reason`       | `"idle_timeout"`                                                                                  | `"resource_pressure"`                                                           |
| 拒绝／超时处理 | **仅优雅协商，不强杀**；被拒绝后按全量 `idleTimeoutMs`（`>= 60s`）退避重试，100% 兼容既有 `TC-19` | 经 §Q5 有界协商窗口后，若仍未退出则二次复核并升级受控强制终止                   |
| 租约联动       | 授予保留租约时立即 `clearIdleTimer`；撤销或过期时若仍 `detached` 则重新 `scheduleIdleTimer`       | 压力监控和槽位检查前同步清理过期租约与过期 MCP viewport 附着                    |

### 3.4 Quota 满额时的管理入口可用性保障

1. **只读与控制操作零占槽**：`daemon_status`、`session_list`、`session_inspect`、`GET /v1/sessions/pressure`、`session_close`、`session_kill`、`session_retention_set`、`session_rm`（涵盖 HTTP、CLI、MCP 全入口）永远不调用
   `acquireCapacitySlot()`，满额时始终立即可用。
2. **System Console 始终可打开（Canonical 1 个专用管理槽位）**：
   - Daemon 内部将 `builtin://console` 及任意显式原始 CID / `ipab://...`
     URI 规范解析为 `resolvedAppCid`，并与 `configuredConsoleCid`
     比对（`isConfiguredConsoleApp(resolvedAppCid)`，绝不依赖调用方标记）。
   - 若 Console 已在运行（`active` 或 `detached`）且声明了
     `session.singleton`，直接复用，消耗 0 新槽位；
   - 若尚无配置 Console 占用专用管理槽位，即使普通 `maxSessions`
     已被受保护会话占满，或 `session.maxManaged`
     被动态调低至低于当前占槽数，仍可凭独立于普通配额之外的
     **1 个专用管理槽位**立即启动。若已存在非单例的旧版 Console 实例，则该实例已占用此唯一管理槽位，阻止无限绕过配额。

---

## Q4：跨平台进程树内存足迹采集、降级与确定性候选排序

### 4.1 采集模块契约（`apps/cli/src/process-memory.ts`）

新建零原生依赖模块 `apps/cli/src/process-memory.ts`，提供可注入接口
`ProcessMemorySampler`（便于单测 mock 与真进程验证）：

```ts
export type ProcessMemorySource =
  "procfs" | "ps" | "windows-cim" | "injected" | "unavailable";

export type HostMemorySource =
  | "procfs-meminfo"
  | "windows-freemem"
  | "darwin-vmstat"
  | "os-freemem"
  | "injected"
  | "unavailable";

export interface SessionMemorySample {
  readonly pid: number | null;
  readonly memoryBytes: number | null; // 未知时严格为 null，绝不伪造为 0
  readonly processCount: number | null; // 进程树内进程总数（含根 PID）
  readonly sampledAt: string;
  readonly source: ProcessMemorySource;
}

export interface HostMemorySample {
  readonly totalBytes: number;
  readonly availableBytes: number | null;
  readonly usedPercent: number | null; // 0..100，保留 1 位小数
  readonly source: HostMemorySource;
  readonly sampledAt: string;
}

export interface MemoryPressureSnapshot {
  readonly sampledAt: string;
  readonly daemonRssBytes: number; // 独立于会话的 Daemon 自身 RSS
  readonly sessions: ReadonlyMap<string, SessionMemorySample>;
  readonly managedSessionsMemoryBytes: number; // 仅累加 memoryBytes !== null 的 Daemon 托管会话
  readonly knownMemorySessions: number;
  readonly unknownMemorySessions: number;
  readonly host: HostMemorySample;
}
```

### 4.2 跨平台进程树采集策略与精度说明

- **批量单快照 + 短期缓存 + 有界超时**：每次采样对全部目标根 PID 仅做
  **1 次**系统进程表快照（绝不为 N 个会话派生 N 个子进程），缓存
  `MEMORY_SNAPSHOT_CACHE_TTL_MS = 5_000` ms（支持
  `forceRefresh: true`），外部探针命令超时统一上限 `2_500`
  ms（`shell: false`、`windowsHide: true`）。
- **Daemon 自身隔离**：`daemonRssBytes` 直接读取
  `process.memoryUsage().rss`；构建 `childrenByPpid`
  遍历任意 Session 进程树时显式排除 `process.pid` 并维护 `visited: Set<number>`
  防止 PID 环路或重复计费。

| 平台                  | 进程树采集方式                                                                                                                                                                                                                           | 内存口径                                       | 宿主机可用内存口径                                                                                                                         | 精度与降级说明                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux**             | 纯 `node:fs` 扫描 `/proc/<pid>/stat`（从最后一个 `)` 后解析 PPID，防进程名含空格／括号）与 `/proc/<pid>/status`（解析 `VmRSS:` KiB × 1024），零子进程                                                                                    | 根 PID + 全部后代 `VmRSS` 之和                 | 读取 `/proc/meminfo` 的 `MemTotal` 与 `MemAvailable`（真实含可回收页缓存，而非偏低的 `os.freemem()`/`MemFree`）；缺失时降级 `os.freemem()` | 毫秒级低开销；进程并发退出导致 `ENOENT` 时忽略该瞬态 PID，根 PID 缺失则标 `"unavailable"`                                              |
| **macOS (`darwin`)**  | 单次 `execFile("/bin/ps", ["-axo", "pid=,ppid=,rss="])`（KiB × 1024）                                                                                                                                                                    | 根 PID + 全部后代 `RSS` 之和                   | 执行 `vm_stat` 解析 `page size` 与 `free + inactive + speculative` 页数（封顶 `os.totalmem()`），失败降级 `os.freemem()`                   | 避免 macOS `os.freemem()` 忽略可回收 inactive 页导致误报高压                                                                           |
| **Windows (`win32`)** | 单次 `execFile(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process \| ForEach-Object { \"$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize)\" }"])`（绝不使用已废弃的 `wmic`） | 根 PID + 全部后代 `WorkingSetSize`（字节）之和 | 直接使用 `os.totalmem()` 与 `os.freemem()`（libuv 底层调用 `GlobalMemoryStatusEx().ullAvailPhys`，已准确包含可用 Standby 缓存，零子进程）  | 仅需 1 次轻量文本行输出（避免 `ConvertTo-Json` 大开销）；探针超时或被策略禁用时全部会话降级 `memoryBytes: null, source: "unavailable"` |

- **采样时存活校验与失败降级铁律**：采样器在采样时刻严格校验根 PID 存活状态与进程树父子归属；任意采集异常、超时、权限不足或根 PID 不存在于快照时，均诚实降级为
  `{ memoryBytes: null, processCount: null, source: "unavailable" }`，**绝不伪造为
  `0`**；同时 `unknownMemorySessions`
  递增，供诊断面板诚实展示“未知”。注意：脱离父进程树（如 POSIX `setsid`
  / 独立孤儿进程）的孙进程不在父子 PID 树统计范围内，属操作系统采样边界，诚实反映为当前可见进程树之和。

### 4.3 确定性、可解释的候选排序（`rankReclaimCandidates`）

```ts
export type ReclaimTrigger = "quota" | "memory_pressure" | "memory_critical";

export interface ReclaimCandidateEntry {
  readonly rank: number; // 1-based
  readonly sessionId: string;
  readonly lifecycleTier: "background_reclaimable" | "background_retained";
  readonly consumesSlot: boolean;
  readonly memoryBytes: number | null;
  readonly memorySource: ProcessMemorySource;
  readonly idleSinceMs: number; // detachedAt ?? lastActivityAt ?? openedAtMs
  readonly reasonSummary: string; // 人类可读排序依据，供诊断输出
}
```

**过滤条件（Eligibility）**：

1. 必须满足 `origin === "daemon"`、非终态、非 `starting`、非 `closing`、非
   `disconnected` 且存在 `managedApp`；
2. `lifecycleTier === "foreground"` 的会话**永远排除**；
3. 当 `trigger === "quota"` 时，**必须**满足
   `consumesSlot === true`（不因某不释放槽位的记录内存高而误淘汰）且仅限
   `lifecycleTier === "background_reclaimable"`；
4. 当 `trigger === "memory_pressure"` 时，仅限
   `lifecycleTier === "background_reclaimable"`；
5. 当 `trigger === "memory_critical"` 时，包含 `"background_reclaimable"`；仅当
   `reclaimRetainedOnCritical === true` 时附加 `"background_retained"`。

**全序比较器（Total Order Comparator，按序逐级比较）**：

1. **保护层级升序**：`"background_reclaimable"`（0）优先于
   `"background_retained"`（1）。
2. **内存可知性**：`memoryBytes !== null`（0）优先于
   `memoryBytes === null`（1）——已知大内存候选优先回收，但未知内存候选仍保留在队尾，**绝不因采集失败阻塞槽位回收**。
3. **可释放内存降序**：两者内存均已知时，`b.memoryBytes - a.memoryBytes`（高占用先回收）。
4. **空闲／脱离时间升序（LRU）**：内存相等或均未知时，`a.idleSinceMs - b.idleSinceMs`（越久未活动／越早脱离前台的先回收，其中
   `idleSinceMs = session.detachedAt ?? session.lastActivityAt ?? Date.parse(session.openedAt)`）。
5. **稳定决胜键（Tie-breaker）**：`a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0`，保证跨平台 100% 确定性。

---

## Q5：“有界协商退出 → 受控强制终止”闭环与 `user_close` 严格隔离

### 5.1 协议扩展、ABI 兼容性与泛化强杀原因（`pendingKillReasonCode`）

1. **`@ipab/app-protocol`（`packages/app-protocol/src/types.ts` &
   `protocol.ts`）**：
   - 将 `"resource_pressure"` 加入 `ShutdownRequestReason` 联合类型及
     `SHUTDOWN_REQUEST_REASONS` 白名单校验集合。
   - **ABI 向后兼容性**：所有受托管 App 均通过 `apps/cli/dist/child.js`（由
     `@ipab/cli` 自身打包）初始化 `createContext()`；使用标准 SDK 处理器或非穷举
     `reason` 分支的存量 App 可透明接收 `req.reason === "resource_pressure"`
     并执行快速本地清理／暂存。若旧版 App 对 `"resource_pressure"`
     抛出异常、拒绝或直接忽略，有界协商窗口仍会干净结束（落入 `rejected` /
     `timed_out` / `unhandled`）并在二次复核后对默认 `"background_reclaimable"`
     会话升级受控强制终止，不会阻塞或破坏宿主协议。
2. **`SessionStatusReason["code"]` 与
   `pendingKillReasonCode`（`apps/cli/src/daemon-session-registry.ts`）**：
   - 新增两个独立终止原因码并加入 `REASON_CODES` 持久化校验数组：
     - `"resource_pressure"`：App 接受资源压力协商并在宽限期内正常退出（`status = "finished"`）。
     - `"resource_pressure_killed"`：App 拒绝、超时、无响应、不支持协商或退出超时后，由 Daemon 升级强制终止并确认进程退出（`status = "interrupted"`）。
   - 更新
     `mapShutdownReasonToStatusCode("resource_pressure") => "resource_pressure"`。
   - **用泛化强杀原因字段替换布尔 `killedByUser`**：在 `InternalSession`
     中将原有 `killedByUser?: boolean` 替换为显式字段：
     - `pendingKillReasonCode: "user_cancelled" | "resource_pressure_killed" | null`
     - `pendingKillError: string | null`（记录本次强制终止的详细诊断原因）
       在调用 `killProcessTreeAsync` 前于短同步临界区内原子写入
       `pendingKillReasonCode` 与 `pendingKillError`。`managedApp.exited`
       退出终态回调严格按 `pendingKillReasonCode` 归因：当其为
       `"resource_pressure_killed"` 时，无论退出码或信号如何，均确定落盘为
       `status = "interrupted"` + `reason.code = "resource_pressure_killed"` +
       `saved = false` + `outputCid = null` +
       `error = pendingKillError`，**绝不**误归因为 `"user_cancelled"` 或
       `"finished"`/`"completed"`。

### 5.2 系统回收闭环（`reclaimSession`）与 `lifecycleEpoch` 仲裁

强制升级逻辑**完全封装**在新增方法
`SessionRegistry.reclaimSession(sessionId, ctx)` 内，**不**修改
`requestGracefulShutdown()` 的“永不自动强杀”契约。在 `InternalSession`
上维护单调递增的
`lifecycleEpoch: number`（每当添加／主动刷新前台附着、设置／续期有效后台保留租约、或发起显式
`user_close` 时递增）与 `userCloseRequested: boolean`（`user_close` 抢占标记）：

```text
reclaimSession(sessionId, { trigger, claimedEpoch, rankingSnapshot })
  │
  ├─ [Step 1] 协商前复核（Pre-negotiation Guard，短同步检查）
  │     ├─ 刷新过期 viewport 附着与过期租约
  │     ├─ 核验 session.lifecycleEpoch === claimedEpoch && !session.userCloseRequested
  │     ├─ 核验 !isSessionEffectivelyForeground(session, now)
  │     ├─ 核验仍非终态 / 非 closing / 符合本 trigger 允许的 lifecycleTier
  │     └─► 任一不满足即中止，返回 outcome: "skipped_ineligible"
  │
  ├─ [Step 2] 有界协商退出（Bounded Negotiation，严格在容量锁外执行）
  │     ├─ 调用 requestGracefulShutdown(sessionId, {
  │     │     reason: "resource_pressure",
  │     │     negotiationTimeoutMs: policy.reclaimNegotiationTimeoutMs (默认 3000ms),
  │     │     exitGraceMs: policy.reclaimExitGraceMs (默认 2000ms),
  │     │   })
  │     └─ 严格禁止调用任何 App 业务 save 工具、禁止代写 Swarm、禁止清理 pendingDraft
  │
  ├─ [Step 3] 分支处理协商结果
  │     ├─ outcome === "exited_gracefully"
  │     │     └─► status="finished", reason.code="resource_pressure",
  │     │         保留最后已确认 outputCid；记录 ReclaimEventRecord(outcome="graceful")
  │     ├─ outcome === "exited_abnormally"（进程已退出）
  │     │     └─► 记录 ReclaimEventRecord(outcome="exited_abnormally")
  │     └─ outcome === "rejected" | "timed_out"（含旧 App A1/B unhandled、响应超时、退出超时）
  │           │
  │           ├─ [Step 4] 强杀前原子二次复核（Pre-kill Atomic Guard，提交不可逆强杀前）
  │           │     ├─ 若会话已终态或 PID 已退出 ─► 结束，不强杀
  │           │     ├─ 若 session.userCloseRequested === true（并发 user_close 抢占）
  │           │     │     └─► 中止强杀并移交 user_close 的非强杀契约！
  │           │     │         记录 ReclaimEventRecord(outcome="aborted_user_close")
  │           │     ├─ 若 isSessionEffectivelyForeground(session, now) 为 true
  │           │     │     └─► 中止强杀！记录 ReclaimEventRecord(outcome="aborted_reattached")
  │           │     ├─ 若协商窗口内新授予／续期了受保护的有效保留租约（或 epoch 变化导致不再合格）
  │           │     │     └─► 中止强杀！记录 ReclaimEventRecord(outcome="aborted_retained")
  │           │     └─ 全部复核通过：原子设置
  │           │           session.pendingKillReasonCode = "resource_pressure_killed"
  │           │           session.pendingKillError = detailMessage
  │           │
  │           └─ [Step 5] 受控强制终止（Controlled Force Kill，锁外执行）
  │                 ├─ 调用 killSessionInternal(sessionId, {
  │                 │     reasonCode: "resource_pressure_killed",
  │                 │     errorDetail: pendingKillError,
  │                 │   })
  │                 ├─ 经 process-kill.ts 的 killProcessTreeAsync(pid) 终止进程组/进程树
  │                 │   并经 waitForProcessExit 诚实验证根 PID 退出
  │                 ├─ 若根 PID 确认退出：
  │                 │     由 managedApp.exited / 终态提交依据 pendingKillReasonCode 落盘为
  │                 │     status="interrupted", reason.code="resource_pressure_killed",
  │                 │     reason.source="daemon", signal="SIGKILL",
  │                 │     saved=false, outputCid=null, error=详细诊断文本（含协商结果）
  │                 │     记录 ReclaimEventRecord(outcome="force_killed")
  │                 └─ 若强杀超时后进程退出仍未得到验证（process_exit timeout）：
  │                       绝不伪装成终态 "interrupted" 或 "finished"！
  │                       保持非终态且继续占槽的状态（status="disconnected" 且 processAlive=true，
  │                       或保持 "closing"），保留 pendingKillReasonCode 以便后续真实退出时
  │                       诚实归因，并向调用方诚实返回 ReclaimOutcome = "uncertain"
  │                       记录 ReclaimEventRecord(outcome="uncertain")
```

- **进程树终止的平台边界诚实声明**：`apps/cli/src/process-kill.ts`
  在 POSIX 上终止目标进程组（`-pid`）、在 Windows 上调用
  `taskkill /PID <pid> /T /F` 终止进程树，并验证**根 PID**
  已退出；若子进程在 POSIX 上通过 `setsid`/`setpgid`
  创建独立进程组产生脱离孙进程，该类脱离孙进程可能继续存活。本规格将其诚实声明为平台边界，**不**声称提供 OS
  cgroup 或 Windows Job Object 级硬隔离。

### 5.3 与 `user_close` 严格隔离及数据保留边界

| 保护边界                                 | 强制不变量                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`user_close` 隔离与抢占**              | `closeSession`、`closeSessionVerified`、`POST /v1/sessions/:id/close`、`POST /ui/sessions/:id/close`、MCP `session_close` 与 `daemon_shutdown` 均直接调用 `requestGracefulShutdown`，永远不走 `reclaimSession`；当 `user_close` 并发命中正在被 `resource_pressure` 协商的会话时，设置 `userCloseRequested = true` 并递增 `lifecycleEpoch`，强制压力回收中止强杀升级，严格保留 `user_close` 的非强杀契约。 |
| **零隐式写 Swarm**                       | `reclaimSession` 全程不调用任何 App MCP tool、不触发 `saveOpenTarget`、不执行 `publishSessionOutputIfRequested`，也不删除既有本地 `openDraft`。                                                                                                                                                                                                                                                           |
| **诚实记录强杀与未确认退出事实**         | 确认退出的强制回收终态严格为 `"interrupted"` + `reason.code = "resource_pressure_killed"` + `saved = false` + `outputCid = null`；若强杀超时仍无法确认进程退出，保持占槽非终态（`"disconnected"` + `processAlive: true` 或 `"closing"`）并返回 `ReclaimOutcome = "uncertain"`，绝不谎报终态。                                                                                                             |
| **历史与成果保全**                       | 强制回收只终止运行进程并释放槽位／作用域凭据（`releaseSessionScope`）；Session 在 `sessions.json` 中的历史记录、交接便签（`session_note`）、历史 Run 记录以及此前已确认写入本地或 Swarm 的成果均完整保留，不自动删除。                                                                                                                                                                                    |
| **独立审计事件（`ReclaimEventRecord`）** | 每次回收（无论 `graceful`、`force_killed`、`aborted_reattached`、`aborted_retained`、`aborted_user_close` 还是 `uncertain`）均写入 Daemon 内存环形缓冲（最近 50 条）与诊断日志，记录 `eventId`、`timestamp`、`sessionId`、`appCid`、`trigger`、`lifecycleTier`、`memoryBytes`、`memorySource`、`negotiation` 详情、`outcome` 及最终 `status`。                                                            |

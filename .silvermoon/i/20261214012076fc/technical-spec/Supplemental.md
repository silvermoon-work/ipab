# 补充设计：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 本文是 `technical-spec` 阶段的补充技术规格，逐一回答
> [research-scope/Spec.md](../research-scope/Spec.md) 中全部 5 项标记为
> `[ ]` 的补充调研问题（对应原表问题 9–13），与同目录的
> [Spec.md](./Spec.md) 配套使用。

## 其他补充问题（调研结果）

### 补充问题 1（对应调研问题 9）：既有单文件 `EmbeddedView` 与其他 SDK 桥接的向后兼容边界

#### 1.1 结论摘要

既有单文件 `srcdoc`
`EmbeddedView`（`2026121202149c3f`，`packages/mcp-apps-sdk/src/embedded-view.ts`
与 `embedded-view-host.ts`）通过 JSDoc 显式标记
**`@deprecated`**（引导新调用方使用基于 HTTP(S) URL 的 Embedded App
Session），同时完整保留其既有运行时行为、协议、CSP 与测试以确保向后兼容、零破坏性变更；`packages/web-app-sdk`
保持完全原样不动；所有嵌入式 Session 桥接能力以全新的独立模块与导出符号加入到
`@ipab/mcp-apps-sdk`。

#### 1.2 三套机制的清晰职责边界

| 机制 / 模块                                                                                      | 目标场景                                            | 资产来源与通信模型                                                                                                                                                                                       | 本次改动策略                                                                                                                                          |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/mcp-apps-sdk/src/embedded-view.ts` & `embedded-view-host.ts` (`ipab.embedded-view/v1`) | 单文件纯前端自包含 HTML/Module 片段（无独立子进程） | 父 App 通过 `ipab_embedded_view_load` 读取单文件并注入 `srcdoc` + 静态 CSP                                                                                                                               | **通过 JSDoc 显式标记 `@deprecated`**（引导迁移至基于 HTTP(S) URL 的 Embedded App Session），同时保留既有运行时行为、协议、CSP 与测试，向后兼容零回归 |
| `packages/web-app-sdk/src/host.ts` (`ipab:connect` + `MessageChannel` + `ipab:port`)             | 使用 `web-app-sdk` 的独立 Web App 宿主页            | 独立 HTTP 宿主页监听 `ipab:connect` 并移交 `MessageChannel` 端口                                                                                                                                         | **100% 保持原样不动**                                                                                                                                 |
| 新增 `packages/mcp-apps-sdk/src/embedded-session-host.ts`（Embedded App Session Bridge）         | 完整运行中的多文件 MCP App Session 嵌入             | 子 iframe 统一经 HTTP(S) URL 直连 `/ui/r/<assetsBundleCid>/<entry>`（无多文件资产目录的旧式内联 HTML 视图由 Daemon 物化为只读 `/ui/r/<viewHtmlCid>/index.html`）+ 经父鉴权通道中继标准 MCP Apps JSON-RPC | **全新独立导出**，供 System Console 及未来容器 App 复用                                                                                               |

#### 1.3 `@ipab/mcp-apps-sdk` 新增导出清单

在 `packages/mcp-apps-sdk/src/view.ts`（并同步新增
`packages/mcp-apps-sdk/src/embedded-session-types.ts` 与
`packages/mcp-apps-sdk/src/embedded-session-host.ts`，视需要在
`packages/open-sdk/src/mcp-apps/view.ts`
透传）新增以下独立导出，不影响任何既有导出签名，且全部类型严格遵循
[Spec.md](./Spec.md) 中的「规范全必填 + 边界 `Partial` + 可辨识联合」建模约定：

- 桥接工厂与规范化纯函数：
  - `createEmbeddedSessionHostBridge(options)`：无框架依赖的 DOM/iframe
    桥接器（处理 `ui/initialize`、`EmbeddedHostContextPayload` 投影与 diff
    推送、`tools/call`/`resources/read`/`ui/update-model-context`
    转发、`size-changed` 防抖与裁剪、`securitypolicyviolation` 与超时降级）。
  - `normalizeEmbedSessionOpenRequest`、`resolveEmbedSizingPolicy`、`resolveEmbedControlParams`、`resolveEmbedDetachRequest`、`resolveEmbedEventsRequest`、`resolveEmbedLimitsConfig`。
  - 默认常量：`DEFAULT_EMBED_AUTO_HEIGHT_SIZING`、`DEFAULT_EMBED_CONTROL_PARAMS`、`DEFAULT_EMBED_LIMITS_CONFIG`。
- 类型导出：
  - 入口与句柄：`EmbedAttachMode`、`EmbedUiKind`、`EmbedErrorCode`、`EmbedSessionOpenSpec`、`EmbedSessionAttachSpec`、`EmbedSessionTargetSpec`、`EmbedSessionOpenRequest`、`EmbedSessionHandle`、`EmbedSessionHandleBase`、`EmbedMcpAppSessionHandle`、`EmbedWebAppSessionHandle`、`EmbedHeadlessSessionHandle`。
  - 控制与协议：`EmbedWidthPolicy`、`EmbedFixedSizingPolicy`、`EmbedAutoHeightSizingPolicy`、`EmbedSizingPolicy`、`EmbedSizingPolicyInput`、`EmbedDisplayMode`、`EmbedTheme`、`EmbedControlParams`、`EmbedControlParamsInput`、`EmbedContainerDimensions`、`EmbeddedContainerDimensionsWire`、`McpAppIpabHostExtension`、`EmbeddedHostContextPayload`、`EmbedShellParentMessage`、`EmbedShellChildMessage`。
  - 生命周期与状态机：`EmbedDetachDirtyPolicy`、`EmbedDetachSpec`、`EmbedDetachRequest`、`EmbedDetachOutcome`、`EmbedDetachResult`、`EmbedEventsSpec`、`EmbedEventsRequest`、`EmbedControlEvent`、`EmbedEventsResponse`、`EmbedRpcRequest`、`EmbedRpcResponse`、`EmbedLimitsConfig`、`EmbedDegradedReason`、`EmbeddedSessionFrameState`、`EmbeddedSessionHostBridge`、`EmbeddedSessionTransport`。
- 轻量视图辅助器：供 System Console（React 组件
  `<EmbeddedSessionFrame>`）与未来非 React 容器 App 共享同一协议实现，消除重复的状态机逻辑。

---

### 补充问题 2（对应调研问题 10）：只读态控制参数在未适配子 App 上的降级约定

#### 2.1 结论摘要

`readOnly`
采用**「前端提示 + 后端强执行」双层防线**：`hostContext.ipab.readOnly`
仅作为向后兼容的 UI 呈现提示（未适配子 App 安全忽略），真正的防误写保护由 Daemon 在
`EmbedSessionManager` 服务端强制执行。

#### 2.2 标准 `hostContext` 扩展字段约定

在 `packages/mcp-apps-sdk/src/view.ts` 中，`McpAppHostContext`
作为外部第三方 MCP Host 线协议的接收接口，其顶层可选属性与索引签名
`[key: string]: unknown` 保持向后兼容；但我方定义的命名空间扩展对象
`McpAppIpabHostExtension` 与桥接器下发的 `EmbeddedHostContextPayload`
全部采用**必填字段**（`readOnly` 始终为明确布尔值，不再条件省略）：

```ts
export interface McpAppIpabHostExtension {
  readonly embedded: true;
  readonly readOnly: boolean;
}
```

- **已适配子 App**（例如接入 `ViewerViewRuntime` / `EditorViewRuntime`
  或主动读取 `hostContext.ipab?.readOnly`
  的应用）：可将编辑控件置灰、隐藏保存按钮，提供更友好的只读体验。
- **未适配既有子 App**：只读取自身关心的
  `theme`、`displayMode`、`containerDimensions`，忽略未知的 `ipab`
  字段，不会抛错或破坏渲染。

#### 2.3 Daemon 侧只读态强制保护规则

当父容器以 `readOnly: true` 发起 `openEmbed` 时，`EmbedAttachment.readOnly`
在 Daemon 侧记为 `true`（绝不依赖前端自觉遵守）：

1. **临时 Spawn 场景**：若此次为新 Spawn 的 `ephemeral_spawn`
   会话，且目标 App 支持只读打开模式，可在 `prepareRun`
   中传递只读标记（若目标本身即为普通可写会话则保留会话属性并由下述 RPC 网关拦截）。
2. **Attach 既有可写会话场景**：绝不修改原外部会话的
   `session.readOnly`（避免影响在独立浏览器窗口中编辑的同一用户），而是在
   `EmbedSessionManager.handleEmbedRpc(embedId, rpcRequest)` 中对该 `embedId`
   作用域实施工具级写拦截：
   - 对 `tools/call` 检查目标工具的 `AppToolSpec` 元数据：
     - 若工具名为已知的持久化保存/写入工具（如 `open_save`、`save`、或
       `supportsOpenSave` 对应保存工具）；
     - 或工具的 MCP `ToolAnnotations` 中未显式声明 `readOnlyHint: true`（例如
       `readOnlyHint === false`、`destructiveHint === true` 或
       `idempotentHint === false` 且缺省 `readOnlyHint`）；
   - 一律在 Daemon 层直接拒绝，返回标准 JSON-RPC 错误（应用错误码
     `EMBED_READ_ONLY`，携带可读文案
     `"Embedded session is attached in read-only mode; mutating tool '<name>' is blocked."`），不会到达下游 App 进程。
3. **只读查询工具放行**：声明 `annotations.readOnlyHint === true` 的查询工具以及
   `resources/read`、`ui/update-model-context`
   均正常放行，确保未适配子 App 在只读嵌入态下仍可完整浏览、检索、缩放与切换视图，仅在用户误点修改/保存按钮时收到明确只读提示而非静默产生写副作用。

---

### 补充问题 3（对应调研问题 11）：嵌入式作用域鉴权凭证的签发、刷新与吊销

#### 3.1 结论摘要

Surface A 与 Surface
B 分别遵循「零 URL 凭证」与「单作用域短生命周期内存凭证」原则，均严格绑定
`(parentSessionId, childSessionId, embedId)`，杜绝跨 Session 复用与浏览器历史泄漏。

#### 3.2 Surface A（应用内沙箱桥接）鉴权模型

- **无独立 URL Token**：子 iframe 统一加载纯只读静态资产
  `/ui/r/<childAssetsCid>/<entry>`（或针对无多文件资产目录的内联 HTML 视图由 Daemon 物化的
  `/ui/r/<viewHtmlCid>/index.html`），URL 中不包含任何秘密令牌；对应
  `EmbedAttachment.surfaceToken` 恒为
  `{ kind: "none" }`，因此不存在浏览器历史、Referer 或日志泄漏风险。
- **句柄绑定**：`embedId` 格式为 `emb_<32hex>`（由
  `randomBytes(16).toString("hex")`
  生成），本身仅在**已通过 IPC/MCP 通道鉴权的父会话上下文**下生效。
- **每次调用强校验**：Daemon 对所有
  `embed_rpc`、`embed_events`、`embed_detach`
  调用均同时校验：
  1. `embedId` 在活跃 `EmbedAttachment` 表中存在且未吊销；
  2. `attachment.parentSessionId === authenticatedCallerSessionId`；
  3. 父会话与子会话均未进入终态或 `closing`。
- **即时吊销**：`embed_detach`、父会话退出/断连、或子会话进入终态时，立即从
  `EmbedAttachment` 表移除 `embedId`，后续任何重放调用立即返回 `EMBED_REVOKED` /
  `EMBED_FORBIDDEN`。

#### 3.3 Surface B（`GET /ui/sessions/:sessionId/embed`）作用域 Token 生命周期

| 生命周期阶段     | 安全机制                                                                                                                                                                                                                                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **签发**         | `openEmbed` 生成 256-bit 随机 `embedToken`（`randomBytes(32).toString("base64url")`）；Daemon 内存将 `attachment.surfaceToken` 置为 `{ kind: "scoped-token", tokenHash, expiresAtMs }`（`tokenHash` 为 SHA-256 哈希，TTL 取 `EmbedLimitsConfig.surfaceTokenTtlMs`，默认 15 分钟），使用 `timingSafeEqual` 比对。 |
| **最小作用域**   | `embedToken` 仅被 `/ui/sessions/:sessionId/embed`、`.../embed/events`、`.../embed/rpc` 接受；**严禁**用于访问 `/ui/sessions/:sessionId`（完整管理页）、`/close` 或任何其它 `sessionId`。                                                                                                                         |
| **防历史泄漏**   | `/embed` 页面首段内联 `<script nonce="...">` 执行 `window.history.replaceState` 立即清除查询参数 `?embedToken=...`，且响应头强制 `Cache-Control: no-store` 与 `Referrer-Policy: no-referrer`。此后所有 `/embed/rpc` 通过请求头 `X-IPAB-Embed-Token` + `X-IPAB-UI-RPC: 1` 传递，避免出现在 URL。                  |
| **刷新与保活**   | SSE 活跃连接或 `/embed/rpc` 合法调用自动续期 `lastActivityAt` 与 `surfaceToken` 的 `expiresAtMs` 滑动窗口（替换为新 `{ kind: "scoped-token", tokenHash, expiresAtMs }`，无需重新导航 iframe）；同时由 `EmbedSessionManager` 定期清理超时无心跳的幽灵附着（如客户端标签页崩溃未发送 `pagehide`）。                |
| **SSE 断线重连** | SSE 端点校验当前 `embedId` + `surfaceToken`（须为 `kind: "scoped-token"` 且未过期）仍有效，并按 `Last-Event-ID`（或查询参数 `afterSeq`）对齐 `session.eventSeq`：若期间有增量状态变化立即补发最新完整 `SessionBrowserSnapshot`（保证状态最终一致，不丢失 `dirty` / `confirmedCid` / 终态事件）。                 |
| **吊销**         | 发生 `embed_detach`、父会话关闭/崩溃、子会话关闭或达到硬性最大存活时，立即将 `attachment.surfaceToken` 重置为 `{ kind: "none" }` 并移除附着记录，同时主动关闭关联的 SSE 响应流（发送 `event: embed_revoked` 后 `response.end()`）。                                                                              |

---

### 补充问题 4（对应调研问题 12）：跨类型目标 App 与非 UI Bundle 兼容处理

#### 4.1 结论摘要

在 `EmbedSessionManager.openEmbed`
阶段对目标执行确定性的运行时 UI 类型分类，并返回按 `uiKind` 判别的
`EmbedSessionHandle` 对应分支（`EmbedMcpAppSessionHandle` /
`EmbedWebAppSessionHandle` / `EmbedHeadlessSessionHandle`），绝不将 MCP Apps
JSON-RPC 误喂给 `web-app-sdk` iframe，也不会对无默认 Open App 的普通 Bundle
盲目启动无用进程。

#### 4.2 四类目标的统一分派与前端反馈

| 目标类型                             | 后端判定条件                                                                                          | `openEmbed` 行为与返回值（判别联合分支）                                                                                                                                                                                                                                   | `<EmbeddedSessionFrame>` 前端呈现（`EmbeddedSessionFrameState`）                                                                                                                    |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 标准 MCP App**                  | `session.views.length > 0`（存在 `ui://` 资源）                                                       | 正常附着/Spawn，返回 `uiKind: "mcp-app"` 分支：必含 `viewUri`、必填 `frameUrl`（多文件资产包直连 `/ui/r/<childAssetsCid>/<entry>`；无多文件资产目录的旧式内联 HTML 视图由 Daemon 物化为只读 `/ui/r/<viewHtmlCid>/index.html`）、`embedShellUrl`、`webUrl`、`prefersBorder` | 统一进入 `mounting-http`，挂载 `<iframe sandbox="allow-scripts allow-forms" src={handle.frameUrl}>` + `createEmbeddedSessionHostBridge`                                             |
| **2. `web-app-sdk` 应用**            | `session.views.length === 0` 且 `session.webUrl !== null` 且检测到 Web App 宿主入口（非 MCP `ui://`） | 返回 `uiKind: "web-app"` 分支：仅含基础字段与必填 `webUrl`（不存在 `viewUri` / `frameUrl` / `embedShellUrl`，**绝不向其发送 MCP JSON-RPC**）                                                                                                                               | 进入 `degraded({ kind: "web-app-only", webUrl })` 呈现「Web App 独立视图」提示卡：说明该应用使用 Web App 协议，提供一键「在 Daemon Web UI 中打开」（`webUrl`）                      |
| **3. 无 UI 的 Headless / CLI App**   | 运行中 Session 的 `views.length === 0` 且无 `webUrl`                                                  | Attach 路径返回 `uiKind: "none"` 分支（仅含基础字段，无任何 URL/视图属性；显式要求视图时返回 `EMBED_NO_UI`），不尝试挂载 iframe                                                                                                                                            | 进入 `degraded({ kind: "no-ui" })` 呈现清晰空态：「该 Session 为无界面后台/工具应用，无可视化 UI」（Console 中可直接跳转到工具清单与运行日志抽屉）                                  |
| **4. 未绑定 Open App 的普通 Bundle** | `kind: "target"` 时 `runHost.resolveOpenTarget` 无法解析默认 Open App 且 `spec.appCid === null`       | **前置拦截，不 Spawn 任何进程**，直接返回结构化错误 `EMBED_NO_APP_BOUND`（附目标 `schemaCid` 若存在）                                                                                                                                                                      | 进入 `error(code = "EMBED_NO_APP_BOUND")`：`FileInspector` 展示可操作引导：「该 Bundle 尚未绑定默认打开应用，可点击『进入内部文件』浏览内容，或通过 `ipab app associate` 绑定应用」 |

> **关键约束**：对第 2 类与第 3 类，如果是 `kind: "target"`
> 临时 Spawn 之后才发现 `uiKind === "none"`（即 App
> manifest 未声明 UI 但在启动后未注册任何 `ui://` 视图），应在返回 `EMBED_NO_UI`
> 前自动回收该无 UI 临时会话，避免残留无用后台进程。

---

### 补充问题 5（对应调研问题 13）：快速切换与多面板并发时的竞态与资源保护

#### 5.1 结论摘要

通过「前端代际号取消 + 后端 `inFlightOpenByKey` 合并 +
`EphemeralSessionLifecycle` 宽限回收 + `EmbedLimitsConfig` 双层配额 +
有界事件队列」五道机制，确保用户在列表中高速上下切换或同时展开多个面板时不出现串台、重复启进程、僵尸进程或内存泄漏。

#### 5.2 五道竞态与资源保护机制

1. **前端代际号取消（Stale Open Protection）**：
   - `<EmbeddedSessionFrame>` 在 `EmbeddedSessionFrameState.generation`
     中记录单调递增的 `openGenRef`（每次 `target` / `sessionId`
     变更或组件卸载时自增）并配合 `AbortController`。
   - 若旧请求在切换之后才异步返回
     `staleHandle`（`gen !== openGenRef.current`），前端**绝不挂载**其 iframe，并立即异步调用
     `embed_detach({ embedId: staleHandle.embedId })`
     释放服务端句柄，杜绝异步乱序导致的画面串台与泄漏。
2. **后端并发 Open 合并（In-Flight Coalescing）**：
   - `spec.kind === "target"`（且 `!spec.newSession`）复用
     `SessionRegistry.inFlightOpenByKey`（位于
     `apps/cli/src/daemon-session-registry.ts:2009, 3950`），对同一 `reuseKey`
     的并发嵌入请求合并为单次 `prepareRun` +
     `launchDaemonSession`，保证并发点击或双面板打开同一 Bundle 不会重复启动两个子进程。
3. **临时子 Session 宽限回收（`EphemeralSessionLifecycle` Thrash
   Prevention）**：
   - 当面板切换离开一个干净的 `ephemeral_spawn` 子会话时，经
     `resolveEmbedDetachRequest` 展开默认宽限时间
     `limits.ephemeralCleanupGraceMs`（默认 `1_500 ms`），不立即 `SIGTERM`
     进程，而是将 `child.ephemeralLifecycle` 切换为
     `{ kind: "ephemeral-grace-pending", ownerSessionId, timer, deadlineMs }`；
   - 若用户在 1.5 秒内快速切回同一 Bundle，新打开命中
     `findReusableSession(reuseKey)`，立即 `clearTimeout(timer)` 并将状态切回
     `{ kind: "ephemeral-active", ownerSessionId }`，实现瞬时复用、消除高频进程抖动；
   - 例外：当父会话本身关闭/崩溃时传入 `graceMs: 0`
     跳过宽限，确保父退出后无残留子进程。
4. **双层并发配额（统一收归 `EmbedLimitsConfig`）**：
   - 所有并发与超时上限由全必填的 `EmbedLimitsConfig`（边界处经
     `resolveEmbedLimitsConfig` 按 `DEFAULT_EMBED_LIMITS_CONFIG`
     展开）集中管控；
   - **单父会话嵌入配额**：`limits.maxEmbedsPerParent`（默认 `4`）。若
     `parent.childEmbedIds.size >= limits.maxEmbedsPerParent`，新请求直接拒绝并返回
     `EMBED_QUOTA_EXCEEDED`；
   - **全局受管会话容量**：新 Spawn 路径严格经过既有的
     `SessionRegistry.reserveCapacitySlot()`（受
     `DEFAULT_MAX_MANAGED_SESSIONS = 8` / `IPAB_MAX_MANAGED_SESSIONS`
     约束），临时子会话与普通受管会话共享全局进程上限，防止容器 App 耗尽宿主内存与文件描述符。
5. **有界事件队列与背压（Bounded Event Buffer）**：
   - `EmbedSessionManager` 为每个活跃 `embedId` 维护轻量状态游标（直接基于
     `InternalSession.eventSeq` 与最新快照合并，而非无限累积历史事件数组）；
   - `embed_events` 入参经 `resolveEmbedEventsRequest(req, limits)`
     规范化为全必填的
     `EmbedEventsSpec`（默认
     `timeoutMs = limits.eventPollTimeoutMs = 20_000 ms`）；当客户端轮询滞后时，单次响应仅返回合并后的最新
     `SessionBrowserSnapshot`（队列上限固定为 O(1) 状态快照 + 最近最多
     `limits.maxDiscreteEventsPerEmbed = 32` 条离散控制事件），且单 `embedId`
     同时仅允许 1 个在途长轮询（新轮询自动中止旧挂起请求），避免慢消费者拖垮
     Daemon 内存。

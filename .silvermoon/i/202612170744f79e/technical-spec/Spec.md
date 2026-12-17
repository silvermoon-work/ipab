# 核心设计：普通 App 默认支持受限子会话嵌入

> Idea：`202612170744f79e`（`default-session-embed`）；阶段：`technical-spec`。
> 与同目录 [Supplemental.md](./Supplemental.md) 配套使用。本文件逐条回答
> `research-scope/Spec.md` 中标记为 `[x]` 的 3 个用户关注问题。

---

## 问题 1：普通 App 视图的 `frame-src` CSP 与 `viewGrant` 发放策略（启动期默认放行 vs 通道打开后放行）

### 调研结论

**采用「启动期默认放行（绑定活跃 run 的 `viewGrant`）」策略**：普通 App 在
`DaemonService.prepareRun` 创建 `ContextHandler` 时即默认授予
`IPAB_EMBED_CAPABILITY`（`"session.embed"`），使其在会话活跃期间通过
`SessionRegistry.isSessionEmbedCapable(sessionId)` 返回
`true`，并在视图首次加载时即通过 `?viewGrant=` 放行同源回环嵌入帧。

### 设计依据与代码链路分析

1. **为什么不能等到打开 `ipab.embed/v1` 通道后再放行**：
   - 标准 `@ipab/open-sdk` App 的内联 `ui://` 视图（无预构建 `resources/mcp`
     静态资产包）依赖
     `SessionRegistry.fetchViewHtml`（`apps/cli/src/daemon-session-registry.ts`）在检测到
     `this.isSessionEmbedCapable(sessionId)` 时自动调用
     `registerInlineAssetHtml`，生成
     `/ui/r/<inlineCid>/index.html?viewGrant=<token>`；
   - 容器 App 通常是在用户触发某次工具调用（`tools/call`）时才懒打开
     `context.openChannel("ipab.embed/v1")` 并嵌入子会话。如果启动期未签发带
     `allowEmbedFrames: true` 的 `viewGrant`，父视图初次加载就会拿到
     `frame-src 'none'`，导致后续工具调用嵌入 iframe 时被浏览器 CSP 拦截，除非强制刷新父视图。
   - 若启动期即默认具备
     `allowEmbedFrames: true`，父视图无需重载即可在任意时机懒打开
     `ipab.embed/v1` 并挂载子会话视图。

2. **安全与缓存边界完整保留（`apps/cli/src/daemon-static-assets.ts`）**：
   - **裸路径不变**：不带 `?viewGrant=` 的裸 `/ui/r/<cid>/...`
     请求（包括 HTML 内的 JS/CSS/WASM/图片等子资源）始终使用
     `DEFAULT_STATIC_ASSET_CSP_POLICY`（`allowEmbedFrames: false`），继续返回
     `frame-src 'none'` 与
     `Cache-Control: private, max-age=31536000, immutable`；
   - **非法票据严格拒绝**：缺失、过期、重复参数、跨路径或已吊销的 `?viewGrant=`
     继续返回 `404` + `Cache-Control: no-store` +
     `Content-Security-Policy: default-src 'none'; frame-src 'none';`；
   - **回环前缀严格收窄**：`buildStaticAssetCsp` 在 `allowEmbedFrames: true`
     时仅将 `frame-src` 放行到当前 Daemon 端口的 `http://127.0.0.1:<port>/ui/r/`
     与
     `http://localhost:<port>/ui/r/`（`STATIC_ASSET_ROUTE_PREFIX`），绝不放行任意外部源，也不会在未打开
     `ipab.static` 文档模式时放行 `/ui/s/<token>/d/`；
   - **缓存降级仅限带票据的 HTML 入口**：`resolveStaticAssetCspPolicy` 在
     `allowEmbedFrames: true`（且无 `staticGrant`）时返回
     `Cache-Control: private, no-cache`（`EMBED_CAPABLE_ASSET_CACHE_CONTROL`）；当会话同时打开
     `ipab.static` 时返回
     `private, no-store`（`STATIC_GRANT_ASSET_CACHE_CONTROL`），且
     `staticContentRegistry` 变更时触发 `revokeViewGrants(sessionId)` 重新签发；
   - **生命周期绑定与回收**：`resolveViewGrant`
     校验活跃会话、`s.runId === g.runId`、TTL、`embedId` 的 `scoped-token`
     有效期、精确 `viewUri` 与 `path`；run 结束触发 `endEmbedScope(sessionId)`
     立即吊销所有 `viewGrant` 与子嵌入。

---

## 问题 2：`builtin://console` 特权路径（`kind: "session"` 与 `console.*`）如何与默认开放的普通 App `scoped-app` 路径隔离

### 调研结论

**继续保持双轨完全正交隔离**：`builtin://console`
与普通 App 的授权凭证、调用入口、内核通道及目标解析器彼此完全独立，普通 App 默认获得
`IPAB_EMBED_CAPABILITY` 不会带来任何提权面。

### 隔离矩阵与关键不变量

| 维度                         | `builtin://console` 特权路径                                                                                                                                                                                                                             | 普通 App 默认路径（`scoped-app`）                                                                                                                                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **授权凭证**                 | `ConsoleGrant`（由 `createConsoleGrant` 校验 `runId`、`appCid === configuredConsoleCid()`、`generation === daemon.generation` 与白名单 `permissions`）                                                                                                   | `ContextHandler.grantedCapabilities` 默认包含 `IPAB_EMBED_CAPABILITY`（`"session.embed"`），仅在 `!consoleGrant` 且 run 活跃时有效                                                                                                                         |
| **凭证互斥**                 | `consoleGrant !== null` 时，`grantedCapabilities` **不包含** `IPAB_EMBED_CAPABILITY`                                                                                                                                                                     | `consoleGrant === null`，`consoleHandlers` 恒为 `undefined`                                                                                                                                                                                                |
| **调用入口**                 | `ContextHandler` 的 `console*` 操作（`consoleQuery`、`consoleRefresh`、`consoleClosePreview`、`consoleCloseCommit`、`consoleSetSessionNote`、`consoleEmbedOpen/Detach/Rpc/Events`），逐次校验 `systemConsole.assertAuthorized` / `assertEmbedAuthorized` | 内核通道 `ipab.embed/v1`（`ContextServer.handleChannelOpen` 或 `DaemonService.handleChannelOpen`），固定以 `{ kind: "scoped-app", resolveTarget }` 构造 `EmbedCallerAccess`                                                                                |
| **目标能力**                 | `callerAccess.kind === "privileged-console"`：允许 `kind: "session"`（按 `sessionId` attach）与跨 Swarm 目标解析                                                                                                                                         | `callerAccess.kind === "scoped-app"`：**仅允许 `kind: "target"`**；`openEmbed` 与 `openReserved` 双重拒绝 `kind: "session"`（`EMBED_FORBIDDEN`）                                                                                                           |
| **作用域与安全约束**         | 禁止 Console 嵌套自身（`EMBED_SELF_APP_FORBIDDEN`）                                                                                                                                                                                                      | `DaemonService.resolveScopedTarget` 强制校验：活跃 run 且持有 `IPAB_EMBED_CAPABILITY`、仅规范 CIDv1 或当前已授权 Swarm 的 `ipab://` URI、禁止本地路径与越权 Swarm、禁止嵌套 Console App、禁止自嵌入、防环检测、深度/并发配额、沙箱 iframe 与父会话级联回收 |
| **`isRunEmbedCapable` 判定** | 走 `active.consoleGrant` 分支，必须通过 `systemConsole.assertEmbedAuthorized(active.consoleGrant)`                                                                                                                                                       | 走 `!active.consoleGrant` 分支，校验 `!active.finished && active.record.appCid === appCid && active.handler.grantedCapabilities.has(IPAB_EMBED_CAPABILITY)`                                                                                                |

### 关键实现要点

- `apps/cli/src/daemon-api.ts` 中 `prepareRun` 将 `grantedCapabilities` 简化为：
  ```ts
  grantedCapabilities: new Set(consoleGrant ? [] : [IPAB_EMBED_CAPABILITY]),
  ```
- `apps/cli/src/system-console.ts` 与 `apps/cli/src/ipc.ts` 中的
  `ConsoleGrant`、`consolePermissions`（含
  `"session.embed"`）、`assertEmbedAuthorized`、`consoleHandlers` 分发与拒绝逻辑
  **零改动**。
- `apps/cli/src/daemon-embed-session.ts` 中的
  `EmbedSessionManager`、`IPAB_EMBED_CAPABILITY`、`createEmbedKernelChannelHandler`（保留
  `requiredCapability: IPAB_EMBED_CAPABILITY`）及 `scoped-app` /
  `privileged-console` 双分支 **零放宽**。
- `packages/app-protocol` 中的 `IpabAppContext.capabilities`
  保持不动（普通 App 调用 `context.capabilities()` 将自动看到
  `"session.embed"`）。

---

## 问题 3：移除 `capabilities: [session.embed]`、`ipab-capabilities.v1.json`、`embedCapability` 后对 CLI / MCP / 构建契约的影响

### 调研结论

本次清理仅移除未发布前引入的 `session.embed` 声明与目录字段，不影响 `app.json` /
`node-app.v1` Schema、不影响
`discovery`（`resources/ipab-discovery.v1.json`），对已有已构建 Bundle 向后安全兼容。

### 契约变化明细

1. **构建契约（`apps/cli/src/app-authoring.ts`）**：
   - `ipab.yaml` / `ipab.json` 顶层允许字段从
     `["entry", "resources", "supportedSchemas", "capabilities", "discovery", "app", "build"]`
     收窄为
     `["entry", "resources", "supportedSchemas", "discovery", "app", "build"]`；
   - 不保留旧顶层 `capabilities` 兼容层：若 `ipab.yaml` 仍包含顶层
     `capabilities`，构建时按未知字段直接报错（与需求“不为旧 `ipab.yaml` 的
     `capabilities` 字段保留兼容层”一致）；
   - **保留 `discovery.capabilities`**：位于 `discovery` 子对象内（如
     `[read, edit, collaborate]`），由 `app-discovery.ts` 独立处理，不受影响；
   - 移除 `resources/ipab-capabilities.v1.json` 的生成逻辑以及
     `config.resources` 与该文件名的冲突拦截；
   - `prepareApp`、`ipab bundle assemble`、`node-app.v1`、`app.json`
     格式均无变化。

2. **运行时加载兼容（`apps/cli/src/space.ts`）**：
   - `loadApp` 与 `ValidatedAppCache` 不再读取或缓存
     `resources/ipab-capabilities.v1.json`；
   - 已存在于本地存储或 Swarm 中的旧 App Bundle（即使内含
     `resources/ipab-capabilities.v1.json`）仍可正常加载、运行并默认具备
     `scoped-app` 嵌入能力，不会因多余静态文件报错。

3. **CLI 与 MCP 目录契约（`apps/cli/src/swarm-directory.ts`、`cli.ts`、`daemon-mcp.ts`）**：
   - `AppInspectResult["app"]` 与内部 `CachedAppStaticInfo` 移除
     `embedCapability` 字段；
   - `daemon-mcp.ts` 的 `app_inspect` 工具透传 `backend.appInspect`
     结果，返回体中不再包含 `app.embedCapability`（`app_list`
     本身从未包含该字段）；
   - `cli.ts` 的 `ipab app inspect` 文本输出从未渲染 `embedCapability`（仅渲染
     `app.discovery.capabilities`），`--json` 输出随 `AppInspectResult` 同步移除
     `app.embedCapability`。

4. **环境变量契约**：
   - `IPAB_SESSION_EMBED_ALLOWLIST`
     彻底失效且不再被读取、校验、告警或从子进程环境中剥离；普通 App 升级产生新 CID 后无需任何白名单更新或 Daemon 重启即可持续使用
     `ipab.embed/v1`。

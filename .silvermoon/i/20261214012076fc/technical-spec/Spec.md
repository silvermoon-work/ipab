# 核心设计：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 本文是 `technical-spec` 阶段的核心技术规格，逐一回答
> [research-scope/Spec.md](../research-scope/Spec.md) 中全部 8 项标记为
> `[x]` 的用户核心关注问题，并与同目录的 [Supplemental.md](./Supplemental.md)
> 配套使用。

## 整体架构总览

本设计以 **Daemon 受管 Session**
为唯一抽象基元，通过**双载体统一嵌入架构（Dual-Surface Unified Embed
Architecture）**，在严格守住既有浏览器沙箱隔离与 CSP 基线的前提下，让父容器 App（App
A，如 `builtin://console` 或授权容器 App）以无重复外层 Chrome 的受控 `<iframe>`
直接渲染任意子 App Session（App B），并 100% 复用主 App 已有的
`/ui/r/<assetsBundleCid>/` 多文件静态资产托管与多视口状态同步链路。

```text
┌──────────────────────────────────────────────────────────────────────────────────┐
│  外部 MCP Host (受限/标准) 或 Daemon Web UI (/ui/sessions/<parentId>)             │
│  ┌────────────────────────────────────────────────────────────────────────────┐  │
│  │  Parent App A iframe: sandbox="allow-scripts allow-forms" (opaque origin)  │  │
│  │  (e.g. System Console: Active Sessions Drawer / FileInspector)             │  │
│  │                                                                            │  │
│  │  <EmbeddedSessionFrame handle, controlParams, onReady, onSizeChanged ...>  │  │
│  │    │  Surface A (主路径): 直接挂载受控子 iframe                              │  │
│  │    │  ┌──────────────────────────────────────────────────────────────┐     │  │
│  │    │  │ Child App B iframe: sandbox="allow-scripts allow-forms"      │     │  │
│  │    │  │ src="http://127.0.0.1:<port>/ui/r/<childAssetsCid>/<entry>"  │     │  │
│  │    │  │ (零 Cookie / 零 Session 凭证 / 纯只读静态多文件资产)          │     │  │
│  │    │  └──────────────────────────▲───────────────────────────────────┘     │  │
│  │    │                             │ postMessage (标准 MCP Apps JSON-RPC)     │  │
│  │    │  createEmbeddedSessionHostBridge()                                    │  │
│  │    │   • 拦截 ui/initialize → 注入 hostContext (theme/displayMode/尺寸/ipab) │  │
│  │    │   • 推送 ui/notifications/host-context-changed                         │  │
│  │    │   • 桥接 tools/call, resources/read, ui/update-model-context           │  │
│  │    │   • 消费 ui/notifications/size-changed (防抖 + clamp)                  │  │
│  └────┼───────────────────────────────────────────────────────────────────────┘  │
│       │  通过父 App 已鉴权的 MCP / IPC 通道 (绑定 embedId，无 URL Token 泄漏)      │
└───────┼──────────────────────────────────────────────────────────────────────────┘
        ▼
┌──────────────────────────────────────────────────────────────────────────────────┐
│  IPAB Daemon                                                                     │
│  ┌────────────────────────────────────────────────────────────────────────────┐  │
│  │ 权限分层入口                                                                │  │
│  │  • Layer 1 特权路径: SystemConsoleHostPort (permission: "embed-session")    │  │
│  │  • Layer 2 最小权限: KernelChannel "ipab.embed/v1" (cap: "session.embed")   │  │
│  └───────────────────────────────┬────────────────────────────────────────────┘  │
│                                  ▼                                               │
│  ┌────────────────────────────────────────────────────────────────────────────┐  │
│  │ EmbedSessionManager + SessionRegistry (apps/cli/src/daemon-session-...)    │  │
│  │  • Attach-or-Spawn 统一解析 (reuseKey + inFlightOpenByKey 并发合并)         │  │
│  │  • 环路检测 + 最大深度 maxEmbedDepth = 1 + 内置自嵌套拦截                  │  │
│  │  • EmbedAttachment 表 (Attach 仅 detach / Ephemeral 宽限回收 + 外部升级)    │  │
│  │  • 动态资产 CSP: 仅对已注册可嵌入父会话放行 frame-src <origin>/ui/r/         │  │
│  └──────────────────┬───────────────────────────────────┬─────────────────────┘  │
│                     ▼                                   ▼                        │
│  ┌─────────────────────────────────┐  ┌───────────────────────────────────────┐  │
│  │ Surface A: /ui/r/<cid>/<path>   │  │ Surface B: GET /ui/sessions/:id/embed │  │
│  │ (daemon-static-assets.ts)       │  │ (daemon-browser-host.ts 无 Chrome 壳)  │  │
│  │ frame-src 默认 'none'           │  │ frame-ancestors 'self' + SAMEORIGIN   │  │
│  │ 可嵌入父资产按需放行 /ui/r/      │  │ 作用域 embedToken (replaceState 剥离)  │  │
│  └─────────────────────────────────┘  └───────────────────────────────────────┘  │
└──────────────────────────────────────────────────────────────────────────────────┘
```

### 核心设计不变量（Design Invariants）

1. **零隔离降级**：任何 App iframe 均不添加
   `allow-same-origin`；任何 HTTP 响应均不返回 `frame-ancestors *`；不新增
   `Origin: null` 的 CORS 凭证白名单；App A 永不代理或读取 App
   B 的前端目录结构。
2. **静态资产单一真源**：子 App B 的多文件前端资产 100% 复用 Daemon 的
   `/ui/r/<assetsBundleCid>/`（commit `5d8474dd` 引入的
   `apps/cli/src/daemon-static-assets.ts`），不重复建设动态文件代理链路。
3. **协议零改造成本**：子 App B 继续只说标准 MCP
   Apps 协议（`ui/initialize`、`ui/notifications/host-context-changed`、`ui/notifications/size-changed`、`tools/call`、`resources/read`），无需为嵌入态重写业务逻辑。
4. **生命周期确定性**：Attach 既有外部 Session 绝不因父面板关闭而终止目标 Session；临时 Spawn 的子 Session 在无外部客户端附着时确定性回收，且一旦有外部客户端附着自动升级为普通受管 Session，脏编辑状态受本地草稿/显式确认保护。
5. **最小权限与防套娃**：`SessionRegistry`、静态资产 CSP 与 HTTP `/embed`
   路由三层纵深拦截循环嵌套与超深嵌套（默认
   `maxEmbedDepth = 1`）；普通容器 App 无法按任意 `sessionId`
   Attach 或列举全局会话。

### 类型建模约定（Data Modeling Conventions）

本文档与 [Supplemental.md](./Supplemental.md) 中的所有 TypeScript
类型定义严格遵守以下两条建模约定，`test-spec` 与 `implementation`
阶段必须一以贯之：

1. **规范结构全必填，边界输入按需 `Partial`（Required Canonical Structs +
   Partial Boundary Inputs）**：
   - 凡在概念上存在默认值的字段，在规范领域类型、配置结构与运行时状态结构（如
     `EmbedSessionOpenSpec`、`EmbedControlParams`、`EmbedDetachSpec`、`EmbedEventsSpec`、`EmbedLimitsConfig`、`StaticAssetCspPolicy`、`EmbeddedHostContextPayload`）中一律建模为**必填字段**（禁用
     `?:`）。
   - 对外 API 与协议边界入参通过「显式必填判别/标识键 +
     `Partial<Omit<...>>`」表达可选覆盖，并在入口边界经由纯函数（`normalizeEmbedSessionOpenRequest`、`resolveEmbedControlParams`、`resolveEmbedDetachRequest`、`resolveEmbedEventsRequest`、`resolveEmbedLimitsConfig`、`resolveStaticAssetCspPolicy`）一次性展开为规范全必填结构，下游内部逻辑绝不散落重复的
     `?? default` 判空。
   - **唯一例外**：不受我方控制的外部第三方线协议接收类型（即
     `packages/mcp-apps-sdk/src/view.ts` 中用于承接任意第三方 MCP Host 载荷的
     `McpAppHostContext` / `McpAppContainerDimensions`）以及为保持与既有
     `bundles/system-console/src/server/host.ts` 签名约定一致的
     `SystemConsoleHostPort` 方法尾参 `options?: { signal?: AbortSignal }`。
2. **可辨识联合消除非法状态（Discriminated Unions）**：
   - 凡字段的存在性、可空性或语义取决于模式、类型、挂载载体、阶段或生命周期（如
     `kind`、`uiKind`、`mode`、`type`、`phase`），一律建模为可辨识联合（如
     `EmbedSessionOpenSpec`、`EmbedSessionHandle`、`EmbedWidthPolicy`、`EmbedSizingPolicy`、`EmbedContainerDimensions`、`EmbedShellParentMessage`、`EmbedShellChildMessage`、`EmbedSurfaceTokenState`、`EphemeralSessionLifecycle`、`EmbeddedSessionFrameState`、`EmbedDegradedReason`）。
   - 严禁使用平面可选/可空字段包（optional/nullable
     bag）表达条件依赖，从编译期彻底杜绝非法状态组合。

---

## 用户关注的问题（调研结果）

### 问题 1：Attach-or-Spawn 统一入口与目标解析模型

#### 1.1 结论摘要

父容器通过统一的可辨识联合边界入参 `EmbedSessionOpenRequest`
发起嵌入请求，分为显式 Attach（`kind: "session"`）与目标
Attach-or-Spawn（`kind: "target"`）两个分支；入口处经纯函数
`normalizeEmbedSessionOpenRequest` 一次性展开为全必填的规范规格
`EmbedSessionOpenSpec`，并统一返回按 `uiKind` 分支判别的结构化
`EmbedSessionHandle`。显式 `sessionId` Attach 在 `SessionRegistry`
中建模为独立操作路径，不重载既有的
`openSession`，以保持权限边界、参数语义与错误码清晰正交。

#### 1.2 统一请求与响应契约

建议新增共享契约模块 `apps/cli/src/daemon-embed-session.ts`（并同步在
`packages/mcp-apps-sdk/src/embedded-session-types.ts`
暴露前后端对齐的类型定义）：

```ts
export type EmbedAttachMode = "attach" | "ephemeral_spawn";
export type EmbedUiKind = "mcp-app" | "web-app" | "none";

/** 规范化后的显式 Attach 规格（零可选字段） */
export interface EmbedSessionAttachSpec {
  /** Attach 模式：直接附着到既有运行中/已分离 Session（需系统特权 "embed-session"） */
  readonly kind: "session";
  readonly sessionId: string;
  /** 显式指定的 ui:// 视图 URI；null 表示使用目标默认主视图 */
  readonly viewUri: string | null;
  readonly readOnly: boolean;
}

/** 规范化后的 Attach-or-Spawn 目标规格（零可选字段） */
export interface EmbedSessionTargetSpec {
  /** Attach-or-Spawn 模式：按目标 Bundle/URI 自动查找可复用 Session 或 Spawn 新 Session */
  readonly kind: "target";
  /** Bundle CID、ipab://<swarm>/<path>、ipfs://<CID> 或本地路径（受调用方作用域约束） */
  readonly target: string;
  /** 显式 Swarm 选择器；null 表示按默认/URI 解析 */
  readonly swarm: string | null;
  /** 显式覆盖 TID 默认绑定的 App CID 或 builtin:// URI；null 表示使用默认绑定 */
  readonly appCid: string | null;
  /** true 时强制新建独立临时子 Session，跳过 findReusableSession 与 inFlightOpenByKey 合并 */
  readonly newSession: boolean;
  /** 显式指定的 ui:// 视图 URI；null 表示使用目标默认主视图 */
  readonly viewUri: string | null;
  readonly readOnly: boolean;
}

/** 规范化后的嵌入打开规格（所有默认值已在边界展开） */
export type EmbedSessionOpenSpec =
  EmbedSessionAttachSpec | EmbedSessionTargetSpec;

/** 边界入参：仅必选判别键与目标标识，其余具备默认值的字段通过 Partial 选填 */
export type EmbedSessionAttachRequest = {
  readonly kind: "session";
  readonly sessionId: string;
} & Partial<Omit<EmbedSessionAttachSpec, "kind" | "sessionId">>;

export type EmbedSessionTargetRequest = {
  readonly kind: "target";
  readonly target: string;
} & Partial<Omit<EmbedSessionTargetSpec, "kind" | "target">>;

export type EmbedSessionOpenRequest =
  EmbedSessionAttachRequest | EmbedSessionTargetRequest;

/**
 * 入口纯规范化函数：
 * - kind === "session"：viewUri 默认 null，readOnly 默认 false
 * - kind === "target"：swarm/appCid/viewUri 默认 null，newSession/readOnly 默认 false
 */
export declare function normalizeEmbedSessionOpenRequest(
  request: EmbedSessionOpenRequest,
): EmbedSessionOpenSpec;

/** 所有 uiKind 共享的模式无关嵌入句柄基础字段（与 Open 保存协议 100% 解耦） */
export interface EmbedSessionHandleBase {
  /** 本次嵌入附着的全局唯一句柄，格式 emb_<32hex>（128-bit 随机熵） */
  readonly embedId: string;
  /** 目标子 Session ID（例如 s4） */
  readonly childSessionId: string;
  /** 本次打开的生命周期归属模式 */
  readonly attachMode: EmbedAttachMode;
  /** 打开瞬间的目标 Session 生命周期状态 */
  readonly status: SessionStatus;
  readonly readOnly: boolean;
}

export type EmbedMcpAppSessionHandle = EmbedSessionHandleBase & {
  readonly uiKind: "mcp-app";
  /** 选中的 ui:// 视图 URI */
  readonly viewUri: string;
  /**
   * Surface A 统一 HTTP(S) 静态资产挂载 URL：
   * http://127.0.0.1:<port>/ui/r/<childAssetsCid>/<entry>
   * （无多文件资产目录的旧式内联 HTML MCP App 由 Daemon 物化为内容寻址只读条目 /ui/r/<viewHtmlCid>/index.html）
   */
  readonly frameUrl: string;
  /**
   * Surface B 同源无 Chrome 嵌入壳 URL：
   * http://127.0.0.1:<port>/ui/sessions/<childSessionId>/embed?embedToken=<token>
   */
  readonly embedShellUrl: string;
  /** 目标 Session 的独立 Daemon Web UI URL（用于「独立窗口打开」与受限宿主降级） */
  readonly webUrl: string;
  /** 来自视图 _meta.ui.prefersBorder 的边框偏好 */
  readonly prefersBorder: boolean;
};

export type EmbedWebAppSessionHandle = EmbedSessionHandleBase & {
  readonly uiKind: "web-app";
  /** 目标 Web App Session 的独立 Daemon Web UI URL */
  readonly webUrl: string;
};

export type EmbedHeadlessSessionHandle = EmbedSessionHandleBase & {
  readonly uiKind: "none";
};

/** 按 uiKind 判别的嵌入会话句柄（无条件可空字段） */
export type EmbedSessionHandle =
  | EmbedMcpAppSessionHandle
  | EmbedWebAppSessionHandle
  | EmbedHeadlessSessionHandle;
```

#### 1.3 两类模式的解析流程与既有复用逻辑对齐

| 分支              | 前置权限校验                                                                  | 目标解析与查找路径                                                                                                                                                                           | `attachMode` 判定                                                     |
| ----------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `kind: "session"` | 必须持有系统特权 `"embed-session"`（普通容器 App 直接返回 `EMBED_FORBIDDEN`） | 直接从 `SessionRegistry.sessions.get(sessionId)` 读取；拒绝不存在（`SESSION_NOT_FOUND`）、已终态/不可用（`EMBED_SESSION_UNAVAILABLE`）或非 UI 会话（返回 `uiKind: "none"` 或 `EMBED_NO_UI`） | 恒为 `"attach"`                                                       |
| `kind: "target"`  | 特权 Console 校验目标可读；普通 App 校验目标在调用方授权作用域内              | 复用现有 `runHost.resolveOpenTarget({ target, swarm, appCid })` 得到规范化 `reuseKey` 与解析后的 `appCid`；若无绑定 App 且 `appCid === null`，返回 `EMBED_NO_APP_BOUND`（不创建进程）        | 命中已有可复用 Session → `"attach"`；新启动进程 → `"ephemeral_spawn"` |

入口处首先调用
`const spec = normalizeEmbedSessionOpenRequest(request)`，随后针对
`spec.kind === "target"` 执行如下步骤（完全对齐
`apps/cli/src/daemon-session-registry.ts:3903` 的 `openSession` 语义）：

1. **目标与 App 预解析**：调用 `resolveTarget(spec.target)` 与
   `runHost.resolveOpenTarget(...)`，解析 Bundle TID Schema 默认 Open
   App（或显式 `spec.appCid`），生成与 `session_open` 完全一致的
   `reuseKey`（例如规范化后的 `(swarm, path, appCid)` 或 `(cid, appCid)`）。
2. **前置环路与深度校验**：在查找复用与 Spawn 之前，校验父会话
   `embedDepth < limits.maxEmbedDepth` 且目标 `appCid`
   不触发自嵌套黑名单（详见问题 6）。
3. **复用查找与并发合并（当 `!spec.newSession && reuseKey !== null`）**：
   - 先调用 `this.findReusableSession(reuseKey)`（仅匹配
     `mode === "open"`、`status ∈ {"active", "detached"}`
     且进程存活的会话）。命中则直接对目标会话执行 **Attach**
     登记（`attachMode = "attach"`），并调用
     `ensureAppAssetsBundleResolved(existing)`。
   - 未直接命中但 `this.inFlightOpenByKey.get(reuseKey)`
     存在并发开启任务时，等待该 Promise 完成后附着到结果会话：
     - 若该在途任务由**同一父会话**为同一嵌入触发且原生命周期处于
       `ephemeralLifecycle = { kind: "ephemeral-active", ownerSessionId: parentSessionId }`，合并附着仍保持该归属状态；
     - 若该在途任务由**外部客户端或另一父会话**触发，附着方获得
       `attachMode = "attach"`，并将目标会话升级为
       `ephemeralLifecycle = { kind: "managed" }`（详见问题 4）。
4. **按需临时 Spawn（未命中复用或 `spec.newSession === true`）**：
   - 经 `reserveCapacitySlot()` 占槽后，走现有
     `runHost.prepareRun({ origin: "open", ... })` 与
     `launchDaemonSession("open", prepared, { ..., ephemeralLifecycle: { kind: "ephemeral-active", ownerSessionId: parentSessionId } })`
     启动新受管会话；
   - 登记 `EmbedAttachment`（`attachMode = "ephemeral_spawn"`）；
   - 等待 `ensureSessionReady` 与 `ensureAppAssetsBundleResolved` 完成，按运行时
     UI 分类构造对应分支的 `EmbedSessionHandle`（对于
     `uiKind: "mcp-app"`，现代多文件 App Bundle 直接填充
     `/ui/r/<childAssetsCid>/<entry>` 作为必填
     `frameUrl`；若旧式内联 HTML MCP App 不包含多文件资产目录，Daemon
     将其视图 HTML 物化为内容寻址的只读资产条目
     `/ui/r/<viewHtmlCid>/index.html`，确保所有嵌入式 MCP App 均统一经 HTTP(S)
     `frameUrl` 挂载，同时填充 `embedShellUrl` 与 `webUrl`）。

**契约解耦与统一挂载约束**：

- **与 Open 保存协议 100% 解耦**：`dirty`、`confirmedCid` 与
  `pendingDraft`
  严格属于 Open 保存生命周期（`session.supportsOpenSave === true`），并不属于通用
  Embedded App Session（例如 `mode === "exec"` 的独立 App 不存在 Open
  保存概念）。因此 `EmbedSessionHandleBase`
  仅包含模式无关的基础会话字段；System Console 仅在目标会话支持 Open
  保存时，从自身的 `SessionReadOnlySnapshot` 观测与 `embed_events`
  会话快照更新中派生 `dirty` / `confirmedCid` 徽章（详见问题 4 与问题 7）。
- **统一 HTTP(S) URL 挂载（零 `srcdoc`）**：所有嵌入式 MCP App 均统一通过
  Daemon 的 `/ui/r/` 静态只读资产路径挂载（多文件 Bundle 直连
  `/ui/r/<childAssetsCid>/<entry>`，无资产目录的内联 HTML 视图由 Daemon
  物化为 `/ui/r/<viewHtmlCid>/index.html`），无需 `srcdoc` 回退路径或额外的 HTML
  拉取 RPC，保证零 URL Token 与统一的 `frame-src ${origin}/ui/r/` 安全模型。

#### 1.4 为什么显式 `sessionId` Attach 不重载 `openSession`

1. **权限正交**：`openSession` 的核心能力是「按内容引用打开应用」，而按
   `sessionId` 附着涉及全局会话句柄的直接寻址，仅特权系统 App 允许；拆分为独立的
   `attachSessionForEmbed(parentSessionId, spec)` 与
   `openTargetForEmbed(parentSessionId, spec)` 两个内部方法（由
   `EmbedSessionManager.openEmbed`
   统一规范化并分派），可避免把特权判断渗入通用的
   `openSession` 路径。
2. **模式覆盖更广**：`findReusableSession` 仅匹配 `mode === "open"`
   的会话，但 System Console 在 Active Sessions 面板中需要支持 Attach 到
   `mode === "exec"` 的运行中独立 App
   Session（只要不是自身/非法的递归目标）。独立 Attach 路径天然支持 `open` 与
   `exec` 两类运行中会话。
3. **生命周期不变量清晰**：`openSession` 默认把新会话初始化为
   `ephemeralLifecycle = { kind: "managed" }`，而 `openTargetForEmbed`
   仅在确实执行了新 Spawn 时才写入
   `{ kind: "ephemeral-active", ownerSessionId: parentSessionId }`，复用已有会话时绝不篡改原会话的归属关系。

#### 1.5 统一错误码表

```ts
export type EmbedErrorCode =
  | "EMBED_FORBIDDEN"
  | "EMBED_CYCLE_DETECTED"
  | "EMBED_MAX_DEPTH_EXCEEDED"
  | "EMBED_SELF_APP_FORBIDDEN"
  | "EMBED_NESTING_FORBIDDEN"
  | "EMBED_REVOKED"
  | "EMBED_NO_APP_BOUND"
  | "EMBED_NO_UI"
  | "EMBED_SESSION_UNAVAILABLE"
  | "EMBED_QUOTA_EXCEEDED"
  | "EMBED_READ_ONLY";
```

| 错误码                      | HTTP / RPC 语义 | 触发条件                                                                    |
| --------------------------- | --------------- | --------------------------------------------------------------------------- |
| `EMBED_FORBIDDEN`           | 403             | 无 `"embed-session"` 权限却传 `kind: "session"`，或跨父会话访问 `embedId`   |
| `EMBED_CYCLE_DETECTED`      | 409 / 403       | `parentSessionId === childSessionId` 或目标为父会话祖先                     |
| `EMBED_MAX_DEPTH_EXCEEDED`  | 403             | `parent.embedDepth >= limits.maxEmbedDepth` 或目标自身已嵌入子会话          |
| `EMBED_SELF_APP_FORBIDDEN`  | 403             | `builtin://console` 试图嵌入另一 `builtin://console` 实例                   |
| `EMBED_NESTING_FORBIDDEN`   | 403             | Surface B `/embed` 二次校验发现嵌套深度或环路不变量不再成立                 |
| `EMBED_REVOKED`             | 403 / 410       | `embedId` 或 Surface B `embedToken` 已解绑、过期或父/子会话已关闭           |
| `EMBED_NO_APP_BOUND`        | 404             | 目标 Bundle 的 TID Schema 未绑定默认 App 且未指定 `appCid`                  |
| `EMBED_NO_UI`               | 422             | 目标 Session 为无 UI 的 CLI/Headless App（`views.length === 0`）            |
| `EMBED_SESSION_UNAVAILABLE` | 409             | 目标 Session 已 `finished`/`crashed`/`interrupted`/`closing`/`disconnected` |
| `EMBED_QUOTA_EXCEEDED`      | 429             | 单父会话同时打开的嵌入数超过 `limits.maxEmbedsPerParent`（默认 4）          |
| `EMBED_READ_ONLY`           | 403             | 嵌入附着处于 `readOnly: true` 时子 App 调用了被禁止的写/保存工具            |

---

### 问题 2：Daemon 嵌入式视图模式（Embed Mode）的路由、无 Chrome 壳层与 CSP 隔离架构

#### 2.1 已验证的浏览器安全约束（决定性前提）

直接核查代码库可见两个关键基线事实：

1. 在 `apps/cli/src/daemon-browser-host.ts:626`（Daemon Web UI 宿主）与
   `apps/cli/src/daemon-mcp-shell.ts:1165`（外部 MCP
   Host 壳）中，所有父 App（包括 `builtin://console`）均运行在：
   ```html
   <iframe sandbox="allow-scripts allow-forms" ...></iframe>
   ```
   因为**没有 `allow-same-origin`**，父 App 文档在浏览器中具有 **opaque `null`
   origin**。
2. 依据 HTML5 Sandbox 继承规范与 CSP3 `frame-ancestors` 规范：
   - 任何嵌套在 opaque `null`
     origin 父 iframe 中的子 iframe 都会继承 sandbox（无法获得真实同源上下文）；
   - 该子 iframe 的导航请求携带 `Origin: null` 且**无法发送 `SameSite=Strict`
     的会话 Cookie**；
   - 更关键的是，任何返回 `Content-Security-Policy: frame-ancestors 'self'` 或
     `X-Frame-Options: SAMEORIGIN` 的页面，都**会被浏览器直接拒绝**嵌入到 opaque
     `null` origin 的父 iframe 中（`null !== http://127.0.0.1:<port>`）。

若盲目在 App A 内部直接
`<iframe src="/ui/sessions/:id/embed">`，将面临二选一的错误陷阱：要么给父 App 放开
`allow-same-origin`（破坏隔离基线），要么把 `/embed` 改成
`frame-ancestors *`（允许任意外部网页点击劫持本地 Daemon）。**两者均被明确禁止。**

#### 2.2 双载体统一嵌入架构（Dual-Surface Unified Embed Architecture）

为同时满足「沙箱内父 App 可嵌」「同源 Daemon 宿主也可直接无 Chrome 嵌入」与「零隔离降级」，设计两套共享同一
`EmbedSessionManager` 与静态资产托管的呈现载体：

##### Surface A — 应用内沙箱桥接（In-App Sandboxed Bridge，父 App A 的主路径）

适用于所有运行在 `sandbox="allow-scripts allow-forms"`
内的父 App（无论父 App 宿主是 Daemon Web UI 还是外部 MCP Host）：

1. **子 iframe 统一经 HTTP(S) URL 直连只读静态资产**：
   - 父 App 的 `<EmbeddedSessionFrame>` 组件统一挂载：
     ```html
     <iframe
       sandbox="allow-scripts allow-forms"
       src="http://127.0.0.1:<port>/ui/r/<childAssetsCid>/<entry>"
     ></iframe>
     ```
   - 现代多文件 App Bundle 直接由 `/ui/r/<childAssetsCid>/<entry>`
     提供服务；对于不含多文件资产目录的旧式内联 HTML MCP
     App，Daemon 自动将其视图 HTML 物化为内容寻址的只读资产条目
     `/ui/r/<viewHtmlCid>/index.html`，从而保证**每一个**嵌入式 MCP App 均统一经
     `/ui/r/` HTTP(S) URL 挂载（零 `srcdoc`、零 URL Token）。
   - `/ui/r/<cid>/<path>` 由 `apps/cli/src/daemon-static-assets.ts`
     直接提供服务，是**纯内容寻址只读静态前端资产**：不读 Cookie、不携带任何 Session 鉴权凭证、不设
     `frame-ancestors`（静态公开资源包），可天然被 opaque `null`
     origin 的父 iframe 加载，且子 App
     B 内部相对路径脚本/CSS/WASM/图片全部自然工作。
2. **父 App 资产的精确最小化 `frame-src` 放行**：
   - 修改 `apps/cli/src/daemon-static-assets.ts` 中的 `buildStaticAssetCsp` 与
     `handleStaticAssetRequest`：
     - 普通 App 资产的 `frame-src` **保持默认 `'none'`**，零回归；
     - 仅当 `registry.isEmbedCapableAssetBundleCid(canonicalCid)` 返回
       `true`（即当前存在至少一个
       `status ∈ {"active", "detached"}`、具有嵌入权限且
       `embedDepth < maxEmbedDepth` 的父会话正在使用该
       `canonicalCid`）时，才将该父资产响应头的 `frame-src` 放宽为：
       ```text
       frame-src http://127.0.0.1:<port>/ui/r/
       ```
       （当 `Host` 为 `localhost:<port>` 时对应
       `http://localhost:<port>/ui/r/`）。
     - 注意：放行粒度严格限定到 `${origin}/ui/r/`
       路径前缀，不放行任意外部站点、不放行 `/ui/sessions/` 管理路由；并且任何
       `embedDepth >= maxEmbedDepth` 的子 App 资产永不获得 `frame-src` 放行。
     - 对可嵌入父资产的 `cache-control` 调整为 `private, no-cache`（或附带
       `Vary` / 禁用 `immutable` 缓存旧的
       `frame-src 'none'`），防止浏览器复用不含 `frame-src`
       的旧缓存头导致首次嵌入被拦截。
3. **鉴权 RPC 与多视口状态同步经父 App 既有通道中继**：
   - 子 iframe 发出的标准 MCP Apps
     JSON-RPC 消息（`ui/initialize`、`tools/call`、`resources/read`、`ui/update-model-context`、`ui/notifications/size-changed`
     等）通过 `window.postMessage` 发给父 App 的
     `createEmbeddedSessionHostBridge`；
   - 协议握手与控制参数由父桥接器本地处理；需要访问子 App 后端的 `tools/call` /
     `resources/read` / `ui/update-model-context`
     经父 App 已鉴权的通道调用 Daemon 的 `embed_rpc(embedId, request)`；
   - 子会话状态变更（其他浏览器标签页、Agent `session_call` 或外部保存造成的
     `dirty` / `confirmedCid` / `status` / `views` 变更）通过 Daemon
     `embed_events(embedId, afterSeq, timeoutMs)`
     长轮询/订阅推送到父 App，父桥接器据此通知子 App 刷新状态（如转发标准刷新信号或触发子 App 既有同步机制），完全不依赖浏览器 Cookie。
   - **天然零重复 Chrome**：Surface A 只渲染子 App
     B 自身的前端视图，不存在独立浏览器标签页的
     `<header class="host-bar">`、外层 Close Session 按钮与外层 Draft Banner。

##### Surface B — Daemon 同源无 Chrome 嵌入壳（`GET /ui/sessions/:sessionId/embed`）

适用于同源 Daemon 宿主页面、桌面/Web 壳层或需要独立 URL 挂载无 Chrome 嵌入式 Session 的场景，落在
`apps/cli/src/daemon-browser-host.ts`：

| 路由                                       | 方法 | 作用与安全策略                                                                                                                                                                                             |
| ------------------------------------------ | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ui/sessions/:sessionId/embed`        | GET  | 返回无 Chrome 嵌入壳 HTML：移除 `<header class="host-bar">`、Close Session 按钮与外层 Draft Banner，主体 100% 铺满 `<iframe id="app-frame" sandbox="allow-scripts allow-forms" src="/ui/r/<cid>/<entry>">` |
| `GET /ui/sessions/:sessionId/embed/events` | GET  | 基于 `embedToken` 鉴权的只读 SSE 通道，复用 `registry.subscribeSessionEvents(sessionId, ...)`，支持 `Last-Event-ID` 断线续传                                                                               |
| `POST /ui/sessions/:sessionId/embed/rpc`   | POST | 基于 `embedToken` + `X-IPAB-UI-RPC: 1` 的作用域 JSON-RPC 端点（与 `/rpc` 复用同一 `callSessionTool` / `readSessionResource` 核心逻辑，附带 `readOnly` 校验，**不暴露 `/close`**）                          |

Surface B 强制响应头：

- `Content-Security-Policy`:
  ```text
  default-src 'none'; script-src 'nonce-<nonce>'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self' data: blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'
  ```
- `X-Frame-Options: SAMEORIGIN`（绝不为 `*` 或省略）
- `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`
- 启动脚本在加载瞬间调用 `window.history.replaceState` 立即从地址栏/History 剥离
  `?embedToken=...`，并将其仅保存在内存闭包中用于后续 `fetch`（Header
  `X-IPAB-Embed-Token`）与 SSE 连接（详见 [Supplemental.md](./Supplemental.md)
  补充问题 3）。

#### 2.3 路由与文件改动落点

- `apps/cli/src/daemon-static-assets.ts`：定义全必填的 `StaticAssetCspPolicy`
  与边界解析函数 `resolveStaticAssetCspPolicy`，扩展
  `buildStaticAssetCsp(port, hostHeader, canonicalCid, policy)`，依据
  `registry.isEmbedCapableAssetBundleCid(canonicalCid)` 按需放行
  `frame-src ${origin}/ui/r/` 并调整 `cache-control`：

  ```ts
  export interface StaticAssetCspPolicy {
    readonly allowEmbedFrames: boolean;
    readonly cacheControl: string;
  }

  export const DEFAULT_STATIC_ASSET_CSP_POLICY: StaticAssetCspPolicy = {
    allowEmbedFrames: false,
    cacheControl: "public, max-age=31536000, immutable",
  };

  /**
   * 边界规范化：allowEmbedFrames 默认为 false；
   * 当 allowEmbedFrames 为 true 且未显式覆盖 cacheControl 时，强制默认 "private, no-cache"。
   */
  export declare function resolveStaticAssetCspPolicy(
    input?: Partial<StaticAssetCspPolicy>,
  ): StaticAssetCspPolicy;
  ```

- `apps/cli/src/daemon-browser-host.ts`：新增 `renderEmbedHostHtml(...)` 及
  `/ui/sessions/:sessionId/embed`、`.../embed/events`、`.../embed/rpc`
  路由处理。
- `apps/cli/src/daemon-embed-session.ts`（新建）：封装
  `EmbedSessionManager`（`openEmbed`、`detachEmbed`、`handleEmbedRpc`、`pollEmbedEvents`、`verifyEmbedToken`、无资产包内联 HTML 视图向
  `/ui/r/<viewHtmlCid>/index.html` 的只读物化）以及全部边界规范化函数。

---

### 问题 3：父子控制参数与标准 MCP Apps 协议桥接

#### 3.1 结论摘要

父容器在调用边界可传入精简的 `EmbedControlParamsInput`（支持按需 `Partial`
覆盖尺寸策略、`displayMode`、`theme`、`readOnly`），在入口处由纯函数
`resolveEmbedControlParams` 一次性展开为 100% 必填的规范结构
`EmbedControlParams`。新增的 `@ipab/mcp-apps-sdk` 桥接器
`createEmbeddedSessionHostBridge`（Surface A）和 `/embed` 壳脚本（Surface
B）将其投影为全必填的 `EmbeddedHostContextPayload`（并满足标准 MCP Apps
`McpAppHostContext`
线协议），在不要求子 App 修改任何业务协议的前提下完成尺寸回传、防抖防震荡、就绪通知与局部故障隔离。

#### 3.2 `EmbedWidthPolicy`、`EmbedSizingPolicy` 与 `EmbedControlParams` 类型定义

```ts
export type EmbedWidthPolicy =
  { readonly kind: "fill" } | { readonly kind: "fixed"; readonly px: number };

export interface EmbedFixedSizingPolicy {
  readonly mode: "fixed";
  readonly width: EmbedWidthPolicy;
  /** 固定高度（px），必须为有限正整数 */
  readonly height: number;
}

export interface EmbedAutoHeightSizingPolicy {
  readonly mode: "auto-height";
  readonly width: EmbedWidthPolicy;
  /** 最小高度（px），默认 120 */
  readonly minHeight: number;
  /** 最大高度（px），默认 4096（上限由 EmbedLimitsConfig.maxAutoHeightPx 封顶为 8192） */
  readonly maxHeight: number;
  /** 首次渲染前的初始占位高度（px），默认 320 */
  readonly initialHeight: number;
}

/** 规范化后的尺寸策略判别联合（零可选字段） */
export type EmbedSizingPolicy =
  EmbedFixedSizingPolicy | EmbedAutoHeightSizingPolicy;

/** 边界尺寸输入：仅要求 mode（以及 fixed 模式的 height），其余默认项按需 Partial 覆盖 */
export type EmbedSizingPolicyInput =
  | ({ readonly mode: "fixed"; readonly height: number } & Partial<
      Omit<EmbedFixedSizingPolicy, "mode" | "height">
    >)
  | ({ readonly mode: "auto-height" } & Partial<
      Omit<EmbedAutoHeightSizingPolicy, "mode">
    >);

export type EmbedDisplayMode = "inline" | "pip" | "fullscreen";
export type EmbedTheme = "light" | "dark" | "system";

/** 规范化后的完整控制参数（100% 必填，供桥接器与状态机内部持有） */
export interface EmbedControlParams {
  readonly sizing: EmbedSizingPolicy;
  readonly displayMode: EmbedDisplayMode;
  readonly theme: EmbedTheme;
  readonly readOnly: boolean;
}

/** 调用方边界控制参数输入 */
export type EmbedControlParamsInput = Omit<
  Partial<EmbedControlParams>,
  "sizing"
> & {
  readonly sizing?: EmbedSizingPolicyInput;
};

export const DEFAULT_EMBED_AUTO_HEIGHT_SIZING: EmbedAutoHeightSizingPolicy = {
  mode: "auto-height",
  width: { kind: "fill" },
  minHeight: 120,
  maxHeight: 4096,
  initialHeight: 320,
};

export const DEFAULT_EMBED_CONTROL_PARAMS: EmbedControlParams = {
  sizing: DEFAULT_EMBED_AUTO_HEIGHT_SIZING,
  displayMode: "inline",
  theme: "system",
  readOnly: false,
};

/** 边界一次性规范化函数：缺省项严格按 DEFAULT_EMBED_CONTROL_PARAMS 展开 */
export declare function resolveEmbedSizingPolicy(
  input?: EmbedSizingPolicyInput,
): EmbedSizingPolicy;

export declare function resolveEmbedControlParams(
  input?: EmbedControlParamsInput,
): EmbedControlParams;
```

#### 3.3 向标准 MCP Apps `hostContext` 的投影规则

核查 `packages/mcp-apps-sdk/src/view.ts:36` 与
`packages/open-sdk/src/mcp-apps/view.ts:87`，子 App 通过 `connectMcpAppView` /
`ViewerViewRuntime` / `EditorViewRuntime` 在 `ui/initialize` 响应与
`ui/notifications/host-context-changed` 通知中读取 `McpAppHostContext`（已有
`theme?: string`、`displayMode?: string`、`styles?: Record<string, unknown>` 及
`[key: string]: unknown`）。

本设计严格区分**我方构造下发的规范全必填载荷**（`EmbedContainerDimensions` /
`EmbeddedHostContextPayload`）与**外部第三方 MCP Host
线协议接收类型**（`McpAppHostContext` / `McpAppContainerDimensions`）：

```ts
/** 内部规范容器尺寸判别联合（由 EmbedSizingPolicy + 实测宽度生成） */
export type EmbedContainerDimensions =
  | {
      readonly mode: "fixed";
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly mode: "auto-height";
      readonly width: number;
      readonly maxHeight: number;
    };

/** 投影到 MCP Apps 线协议的容器尺寸（不泄漏内部 mode 字段，且分支字段全必填） */
export type EmbeddedContainerDimensionsWire =
  | { readonly width: number; readonly height: number }
  | { readonly width: number; readonly maxHeight: number };

/** IPAB 扩展宿主提示：embedded 与 readOnly 均为必填，杜绝歧义省略 */
export interface McpAppIpabHostExtension {
  readonly embedded: true;
  readonly readOnly: boolean;
}

/** 本桥接器构造并下发的完整 hostContext 载荷（100% 必填，结构上可赋值给 McpAppHostContext） */
export interface EmbeddedHostContextPayload {
  readonly theme: "light" | "dark";
  readonly displayMode: EmbedDisplayMode;
  readonly containerDimensions: EmbeddedContainerDimensionsWire;
  readonly ipab: McpAppIpabHostExtension;
}

/** 外部第三方 MCP Host 线协议接收类型（受第三方协议约束，保留可选属性，向后兼容） */
export interface McpAppContainerDimensions {
  readonly width?: number;
  readonly height?: number;
  readonly maxHeight?: number;
}

export interface McpAppHostContext {
  readonly theme?: string;
  readonly displayMode?: string;
  readonly containerDimensions?: McpAppContainerDimensions;
  readonly ipab?: McpAppIpabHostExtension;
  readonly styles?: Record<string, unknown>;
  readonly [key: string]: unknown;
}
```

具体投影映射规则（输入为已规范化的 `params: EmbedControlParams` 与实测容器宽度
`measuredWidth`）：

1. **`theme`**：当 `params.theme === "system"` 时，由父桥接器按
   `window.matchMedia("(prefers-color-scheme: dark)")` 解析为具体 `"dark"` 或
   `"light"` 填入
   `EmbeddedHostContextPayload.theme`（并在系统主题切换时推送变更）。
2. **`displayMode`**：直接透传规范化后的 `params.displayMode`（默认
   `"inline"`）；父容器切换全屏/画中画时更新并推送。
3. **`containerDimensions`**：先构造判别联合
   `EmbedContainerDimensions`，再按模式精确投影为
   `EmbeddedContainerDimensionsWire`：
   - `params.sizing.mode === "fixed"`：`dims = { mode: "fixed", width, height: params.sizing.height }`
     → 线协议投影 `{ width, height }`（不附带 `maxHeight`）；
   - `params.sizing.mode === "auto-height"`：`dims = { mode: "auto-height", width, maxHeight: params.sizing.maxHeight }`
     → 线协议投影 `{ width, maxHeight }`（不锁死 `height`，从类型与协议源头切断
     `height → containerDimensions → size-changed` 震荡闭环）。
   - 其中 `width` 在 `sizing.width.kind === "fixed"` 时取 `sizing.width.px`，在
     `sizing.width.kind === "fill"` 时取 `ResizeObserver` 实测的父容器宽度（变化
     ≥ 2px 时防抖 60ms 推送更新）。
4. **`ipab` 提示对象**：恒定下发完整的
   `{ embedded: true, readOnly: params.readOnly }`。未适配的既有子 App 自动忽略未知键，无任何兼容性风险（只读态服务端强制保护见
   [Supplemental.md](./Supplemental.md) 补充问题 2）。
5. **双向推送时机**：
   - 子 iframe 发送 `ui/initialize` 请求时，桥接器立即返回上述完整
     `EmbeddedHostContextPayload`、`hostInfo: { name: "ipab-embedded-session-host", version: "0.1.0" }`、`protocolVersion: MCP_APPS_PROTOCOL_VERSION`
     及 `hostCapabilities`；
   - 父容器后续动态变更控制参数时，先经 `resolveEmbedControlParams`
     规范化并执行浅 diff，仅在至少一个字段实际变化时发送标准通知
     `ui/notifications/host-context-changed`。

#### 3.4 子到父信号桥接与尺寸防震荡保护

| 子 App 信号 / 事件                                            | 桥接器处理与父容器回调                                                                                                  |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `ui/notifications/initialized`（或完成 `ui/initialize` 握手） | 清除初始化超时计时器，状态流转至 `"ready"`，触发 `onReady({ embedId, childSessionId, viewUri })`                        |
| `ui/notifications/size-changed` 或 `ui/size-changed`          | 仅在 `sizing.mode === "auto-height"` 下调整 iframe 高度（`fixed` 模式忽略并仅回传诊断值）；执行严格防震荡校验（见下）   |
| Daemon `embed_events` 推送 `session_state`                    | 更新状态徽章并触发 `onStatusChanged(snapshot)`；当目标进入终态（`finished`/`crashed`/`interrupted`）时触发 `onClosed`   |
| 子 iframe `error` / RPC 致命错误 / 超时                       | 状态流转至 `"error"` 或 `"degraded"`，触发 `onError(embedError)`，在面板内展示局部错误/重试 UI，绝不冒泡影响父 App 状态 |

**自适应高度防震荡（Resize Loop Protection）规则**：

1. **数值合法性校验**：仅接受
   `typeof height === "number" && Number.isFinite(height) && height > 0`；非法/NaN/Infinity/负值静默丢弃。
2. **区间裁剪（Clamp）**：强制裁剪到
   `[sizing.minHeight, Math.min(sizing.maxHeight, limits.maxAutoHeightPx)]`（默认
   `[120, 4096]`，硬封顶 `8192` px 防止恶意子 App 撑爆布局）。
3. **死区阈值与防抖**：若
   `Math.abs(clampedHeight - lastAppliedHeight) < 2`，直接忽略，消除亚像素四舍五入引发的来回跳动；连续上报采用 50ms 合并防抖（`requestAnimationFrame`
   / timer 节流），且回写高度后不再因为自身高度变化反向触发
   `host-context-changed`（`auto-height` 模式下 `hostContext` 仅携带 `width` 与
   `maxHeight`，从根源上切断 `height → containerDimensions → size-changed`
   闭环）。

#### 3.5 Surface B 外部父子控制信封（`ipab:embed/v1`）

对于通过 Surface
B（`GET /ui/sessions/:sessionId/embed`）嵌入的同源宿主，`/embed`
壳同时支持严格可辨识联合的同源 `postMessage` 信封（强制校验
`event.origin === window.location.origin`）：

```ts
export type EmbedShellParentMessage = {
  readonly protocol: "ipab:embed/v1";
  readonly type: "control";
  readonly embedId: string;
  readonly params: EmbedControlParamsInput;
};

export type EmbedShellChildMessage =
  | {
      readonly protocol: "ipab:embed/v1";
      readonly type: "ready";
      readonly embedId: string;
      readonly childSessionId: string;
      readonly viewUri: string;
    }
  | {
      readonly protocol: "ipab:embed/v1";
      readonly type: "size-changed";
      readonly embedId: string;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly protocol: "ipab:embed/v1";
      readonly type: "status-changed";
      readonly embedId: string;
      readonly snapshot: SessionBrowserSnapshot;
    }
  | {
      readonly protocol: "ipab:embed/v1";
      readonly type: "error";
      readonly embedId: string;
      readonly code: EmbedErrorCode;
      readonly message: string;
    }
  | {
      readonly protocol: "ipab:embed/v1";
      readonly type: "closed";
      readonly embedId: string;
      readonly childSessionId: string;
      readonly status: SessionStatus;
      readonly reason: SessionStatusReason | null;
    };
```

#### 3.6 超时与故障隔离默认值

以下默认超时统一收归 `DEFAULT_EMBED_LIMITS_CONFIG`（详见 6.3 节）：

- **HTTP 静态帧加载超时**（`httpMountTimeoutMs`）：`3,000 ms`（超过未触发
  iframe `load` 或子握手启动时，直接进入 `mount-timeout` 降级状态，见问题 8）；
- **MCP Apps `ui/initialize`
  握手超时**（`initHandshakeTimeoutMs`）：`8,000 ms`（iframe
  已加载但子脚本卡死/抛错未发 `ui/initialize` 时，标记 `init-timeout`
  并呈现局部重试按钮与「在
  Daemon Web UI 中打开」链接）；
- **父 App 零连带故障**：子 iframe 的脚本异常、RPC 错误或后端进程崩溃（`crashed`）全部收敛在
  `<EmbeddedSessionFrame>` 组件内部状态机，父 App（如 System
  Console）的导航、列表与其它面板保持完全响应。

---

### 问题 4：生命周期与回收语义（Attach vs 临时 Spawn）

#### 4.1 结论摘要

在 `SessionRegistry` 中将嵌入式视口建模为与
`attachedViewports`、`attachedBrowserClients` 平级的一等活跃客户端集合
`embeddedViewports`，并通过判别联合 `EphemeralSessionLifecycle`
精确表达「普通受管 / 临时活跃 / 宽限回收挂起」三态与「外部客户端附着自动升级」语义，彻底消除零散可选字段的非法组合，从而保证 Attach 绝不误杀外部会话、临时 Spawn 确定性回收、且脏编辑绝不被静默丢弃。

#### 4.2 `SessionRegistry` 数据结构与 Detach 契约扩展

在 `apps/cli/src/daemon-session-registry.ts`（`InternalSession`
位于第 725 行附近）与 `apps/cli/src/daemon-embed-session.ts` 新增：

```ts
/** Surface 凭证状态判别联合（替代可选 tokenHash?） */
export type EmbedSurfaceTokenState =
  | { readonly kind: "none" }
  | {
      readonly kind: "scoped-token";
      /** 仅 Surface B 使用：单作用域 embedToken 的 SHA-256 哈希 */
      readonly tokenHash: string;
      /** 滑动过期时间戳（ms epoch） */
      readonly expiresAtMs: number;
    };

export interface EmbedAttachment {
  readonly embedId: string;
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly attachMode: EmbedAttachMode;
  readonly viewUri: string | null;
  readonly readOnly: boolean;
  readonly createdAt: string;
  lastActivityAt: number;
  /** Surface A 恒为 { kind: "none" }；Surface B 为 { kind: "scoped-token", ... } */
  surfaceToken: EmbedSurfaceTokenState;
}

/** 临时子 Session 生命周期判别联合（替代 ownerSessionId + 可选 timer 组合） */
export type EphemeralSessionLifecycle =
  | {
      /** 普通受管会话（或已被外部客户端附着升级） */
      readonly kind: "managed";
    }
  | {
      /** 由该父 Session 临时 Spawn 且尚未被任何外部客户端附着 */
      readonly kind: "ephemeral-active";
      readonly ownerSessionId: string;
    }
  | {
      /** 父嵌入已卸载，宽限回收定时器运行中 */
      readonly kind: "ephemeral-grace-pending";
      readonly ownerSessionId: string;
      readonly timer: NodeJS.Timeout;
      readonly deadlineMs: number;
    };

// InternalSession 增量字段（全必填）
interface InternalSession {
  // ...既有字段...
  /** 当前指向本 Session 作为子视图的嵌入式附着集合（非空时阻止 idleTimer 触发） */
  embeddedViewports: Map<string, EmbedAttachment>;
  /** 本 Session 作为父容器持有的所有活跃 embedId（父关闭/崩溃时级联清理） */
  childEmbedIds: Set<string>;
  /** 临时子 Session 生命周期状态机（默认 { kind: "managed" }） */
  ephemeralLifecycle: EphemeralSessionLifecycle;
  /** 嵌入嵌套深度：根 Session 为 0，子 Session 为 parent.embedDepth + 1 */
  embedDepth: number;
}

export type EmbedDetachDirtyPolicy = "keep-detached" | "save" | "discard";

/** 规范化后的 Detach 规格（全必填） */
export interface EmbedDetachSpec {
  readonly embedId: string;
  /** 仅当临时子会话支持 Open 保存且处于脏状态（child.supportsOpenSave && child.dirty）且无其他活跃客户端时生效；默认 "keep-detached" */
  readonly dirtyPolicy: EmbedDetachDirtyPolicy;
  /** 宽限回收延迟（ms）；默认 EmbedLimitsConfig.ephemeralCleanupGraceMs（1_500），父退出级联清理为 0 */
  readonly graceMs: number;
}

/** Detach 边界入参 */
export type EmbedDetachRequest = {
  readonly embedId: string;
} & Partial<Omit<EmbedDetachSpec, "embedId">>;

export declare function resolveEmbedDetachRequest(
  request: EmbedDetachRequest,
  limits: EmbedLimitsConfig,
): EmbedDetachSpec;

export type EmbedDetachOutcome =
  | { readonly kind: "detached" }
  | { readonly kind: "grace-scheduled"; readonly deadlineMs: number }
  | { readonly kind: "closed" }
  | { readonly kind: "kept-dirty-detached" };

export interface EmbedDetachResult {
  readonly embedId: string;
  readonly childSessionId: string;
  readonly outcome: EmbedDetachOutcome;
}
```

同时，在 `SessionRegistry`
现有空闲定时器判定（`apps/cli/src/daemon-session-registry.ts:2379, 2447`）中，将活跃客户端判定统一扩展为：

```ts
function hasActiveClients(session: InternalSession): boolean {
  return (
    session.attachedViewports.size > 0 ||
    session.attachedBrowserClients.size > 0 ||
    session.embeddedViewports.size > 0
  );
}
```

#### 4.3 两类模式的生命周期状态机

```text
[Attach 模式: attachMode = "attach"]
  openEmbed(kind="session" | target 命中复用)
    ──▶ child.embeddedViewports.set(embedId, att)
        parent.childEmbedIds.add(embedId)
        取消 child.idleTimer；若 child.status === "detached" 则 activateSession(child)
        若 child.ephemeralLifecycle.kind === "ephemeral-grace-pending"：
          • 若 ownerSessionId === parentSessionId：clearTimeout(timer)，切回 { kind: "ephemeral-active", ownerSessionId }
          • 若 ownerSessionId !== parentSessionId：clearTimeout(timer)，升级为 { kind: "managed" }
        若 child.ephemeralLifecycle.kind === "ephemeral-active" && ownerSessionId !== parentSessionId：
          ──▶ 升级为 { kind: "managed" }
  detachEmbed(req) / 父面板卸载 / 父 Session 退出
    ──▶ 删除 child.embeddedViewports[embedId] 与 parent.childEmbedIds[embedId]
        绝不调用 closeSession / killSession！（返回 outcome: { kind: "detached" }）
        若 !hasActiveClients(child) && child.origin === "daemon"
          ──▶ 状态转回 "detached"，重新启动常规 idleTimer（默认 10 分钟）

[临时 Spawn 模式: attachMode = "ephemeral_spawn"]
  openEmbed(kind="target" 新 Spawn)
    ──▶ child.ephemeralLifecycle = { kind: "ephemeral-active", ownerSessionId: parentSessionId }
        child.embeddedViewports.set(embedId, att)
        parent.childEmbedIds.add(embedId)
  【外部升级钩子】任意时刻发生以下任一事件：
    • attachViewport(childId, externalViewportId)
    • attachBrowserClient(childId, browserClientId)（如用户点「独立窗口打开」）
    • 另一父会话对 childId 发起 Attach
    ──▶ 若 child.ephemeralLifecycle.kind === "ephemeral-grace-pending"，先 clearTimeout(timer)
        child.ephemeralLifecycle = { kind: "managed" }（永久升级为普通受管会话）
  detachEmbed(req)（经 resolveEmbedDetachRequest 展开为 { embedId, dirtyPolicy, graceMs }）
    ──▶ 删除 embedId 记录
        若 child.ephemeralLifecycle.kind === "ephemeral-active"
          && child.ephemeralLifecycle.ownerSessionId === parentSessionId
          && !hasActiveClients(child)：
          • graceMs > 0（面板卸载/切换，默认 limits.ephemeralCleanupGraceMs = 1_500 ms）：
            启动定时器，切换状态为
            child.ephemeralLifecycle = { kind: "ephemeral-grace-pending", ownerSessionId: parentSessionId, timer, deadlineMs }
            （若宽限期内同父会话重新附着，clearTimeout 并切回 ephemeral-active，避免重复启停进程）
          • graceMs === 0（父会话本身 closing / finished / crashed / interrupted）：
            立即触发下述回收执行
  【回收执行（宽限到期或 graceMs === 0）】
    ──▶ 再次确认 child.ephemeralLifecycle.kind !== "managed"
        && child.ephemeralLifecycle.ownerSessionId === parentSessionId
        && !hasActiveClients(child)
        • 若 !(child.supportsOpenSave && child.dirty) || dirtyPolicy === "discard"：
            调用优雅关闭 closeSession({ sessionId: childId, reason: "embed_parent_cleanup" })
            （outcome: { kind: "closed" }；非 Open / exec 临时会话无 Open 保存概念，直接干净关闭）
        • 若 child.supportsOpenSave && child.dirty && dirtyPolicy === "save"：
            先触发 Open 保存工具确认 Checkpoint，成功后优雅关闭（outcome: { kind: "closed" }）
        • 若 child.supportsOpenSave && child.dirty && dirtyPolicy === "keep-detached"（默认 Open 脏编辑保护）：
            1. 绝不静默丢弃用户未保存修改！
            2. 若目标存在已有 Open local draft 机制（pendingDraft），确保草稿元数据保留；
            3. 将子会话升级保留为 detached（child.ephemeralLifecycle = { kind: "managed" }），
               返回 outcome: { kind: "kept-dirty-detached" }，并向父容器广播状态提示
               「该临时会话含未保存修改，已保留在后台（可前往 Active Sessions 保存或丢弃）」；
            4. 当用户在父面板内主动点击关闭/切换且当前支持 Open 保存的子会话 dirty === true 时，面板顶部提供显式
               「保存并关闭 / 丢弃未保存修改 / 保留在后台」选择（对应传入 dirtyPolicy）。
```

> **Open 保存语义边界**：`dirty`、`confirmedCid` 与 `pendingDraft`
> 严格属于 Open 保存生命周期（`session.supportsOpenSave === true`），并不属于通用
> Embedded App Session（例如 `mode === "exec"` 的独立 App）。因此 Daemon
> 仅在 `child.supportsOpenSave && child.dirty` 时启用临时会话脏编辑保护，非 Open
> / `exec` 临时会话直接干净关闭；顶层 `EmbedDetachOutcome` 的 `"closed"`
> 分支亦不携带
> Open 专用的 `confirmedCid`。

#### 4.4 `SessionStatusReason` 与持久化补充

- `SessionStatusReason["code"]` 新增
  `"embed_parent_cleanup"`（`source: "daemon"`），便于在 System
  Console 历史记录与诊断日志中清晰区分「父容器卸载回收」与普通 `idle_timeout` /
  `user_cancelled`。
- `embeddedViewports` 与
  `ephemeralLifecycle`（除可派生的只读观测字段外）为运行时瞬态状态，不持久化到
  `sessions.json`；Daemon 重启恢复会话表时按既有逻辑重探进程存活状态，无孤儿
  `embedId` 残留。
- `SessionReadOnlySnapshot`（供 Console 展示）新增只读观测字段
  `embeddedViewportCount: number` 与
  `ephemeralOwnerSessionId: string | null`（由
  `ephemeralLifecycle`
  纯函数派生：`kind === "managed" ? null : ephemeralLifecycle.ownerSessionId`），便于运维排查。

---

### 问题 5：权限分层与通用容器 App 最小权限契约

#### 5.1 结论摘要

嵌入能力在 Daemon 层共用同一套 `EmbedSessionManager`
核心实现，但在 IPC 接入层严格划分为 **Layer 1 特权系统通道（System Console）**
与 **Layer 2 最小权限通用容器契约（`ipab.embed/v1`
KernelChannel）**，彻底杜绝普通 App 枚举或劫持无关全局 Active Sessions 的风险。

#### 5.2 两层权限矩阵对比

| 能力维度                    | Layer 1：特权系统 App（`builtin://console`）             | Layer 2：普通容器 App（授权 `session.embed`）                            | 未授权普通 App（默认） |
| --------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------- |
| 授权凭证                    | `ConsoleGrant.permissions` 包含 `"embed-session"`        | `ContextHandlerOptions.grantedCapabilities` 包含 `"session.embed"`       | 无                     |
| 通信通道                    | `SystemConsoleHostPort`（经 `ContextConsoleHandlers`）   | KernelChannel `"ipab.embed/v1"`（`requiredCapability: "session.embed"`） | 拒绝打开通道（`403`）  |
| `kind: "session"` Attach    | **允许**（可附着全局任意合法 Active/Detached Session）   | **禁止**（恒返回 `EMBED_FORBIDDEN`，不可按 `sessionId` 寻址）            | 禁止                   |
| `kind: "target"` 打开       | **允许**（任意可访问 Bundle / Swarm URI）                | **受限允许**（仅限调用方自身有权读取的 Bundle CID / Swarm URI）          | 禁止                   |
| 全局 Session 列举           | 有（既有 `"observe"` 权限）                              | **无**（不暴露任何全局会话列表或其它会话 Token）                         | 无                     |
| 操作子 Session `close/kill` | 需走既有 `"close-session"` 确认票据流，不通过 embed 接口 | **禁止**（仅能 `embed_detach` 自己创建的 `embedId`）                     | 禁止                   |
| 跨父会话 `embedId` 校验     | 强制 `att.parentSessionId === callerSessionId`           | 强制 `att.parentSessionId === callerSessionId`                           | —                      |

#### 5.3 Layer 1：System Console 宿主端口与 App-Only 工具

1. **权限枚举扩展**（`apps/cli/src/system-console.ts:36`）：
   ```ts
   export type ConsolePermission =
     "observe" | "close-session" | "embed-session";
   ```
   仅 `builtin://console` 的内置 Grant 颁发
   `"embed-session"`，普通外部 App 永远无法获取 `ConsoleGrant`。
2. **`ContextConsoleHandlers` 与 `SystemConsoleHostPort`
   扩展**（`apps/cli/src/ipc.ts:95`、`bundles/system-console/src/server/host.ts:3`）：

   > 注：`SystemConsoleHostPort` 各方法的尾参
   > `options?: { signal?: AbortSignal }` 严格沿用
   > `bundles/system-console/src/server/host.ts`
   > 既有宿主端口签名约定；事件轮询与 RPC
   > 载荷类型本身继续遵循「规范全必填 + 边界 `Partial`」规则。

   ```ts
   export interface EmbedRpcRequest {
     readonly embedId: string;
     readonly payload: JsonRpcRequest;
   }

   export interface EmbedRpcResponse {
     readonly embedId: string;
     readonly payload: JsonRpcResponse;
   }

   /** 规范化后的事件长轮询规格（全必填） */
   export interface EmbedEventsSpec {
     readonly embedId: string;
     readonly afterSeq: number;
     readonly timeoutMs: number;
   }

   /** 事件长轮询边界入参（afterSeq 默认 0，timeoutMs 默认 EmbedLimitsConfig.eventPollTimeoutMs） */
   export type EmbedEventsRequest = {
     readonly embedId: string;
   } & Partial<Omit<EmbedEventsSpec, "embedId">>;

   export declare function resolveEmbedEventsRequest(
     request: EmbedEventsRequest,
     limits: EmbedLimitsConfig,
   ): EmbedEventsSpec;

   export type EmbedControlEvent =
     | {
         readonly kind: "session-state";
         readonly seq: number;
         readonly status: SessionStatus;
       }
     | {
         readonly kind: "views-changed";
         readonly seq: number;
         readonly viewUris: ReadonlyArray<string>;
       }
     | {
         readonly kind: "embed-revoked";
         readonly seq: number;
         readonly reason: string;
       };

   export interface EmbedEventsResponse {
     readonly embedId: string;
     readonly seq: number;
     readonly snapshot: SessionBrowserSnapshot;
     readonly events: ReadonlyArray<EmbedControlEvent>;
   }

   export interface SystemConsoleHostPort {
     // 既有方法保持不变
     query(
       this: void,
       request: unknown,
       options?: { signal?: AbortSignal },
     ): Promise<unknown>;
     refresh(
       this: void,
       request?: unknown,
       options?: { signal?: AbortSignal },
     ): Promise<unknown>;
     closePreview(
       this: void,
       request: unknown,
       options?: { signal?: AbortSignal },
     ): Promise<unknown>;
     closeCommit(
       this: void,
       request: unknown,
       options?: { signal?: AbortSignal },
     ): Promise<unknown>;
     // 新增 4 个嵌入式 Session 宿主方法（由 Daemon 绑定当前 Console 的 parentSessionId）
     embedOpen(
       this: void,
       request: EmbedSessionOpenRequest,
       options?: { signal?: AbortSignal },
     ): Promise<EmbedSessionHandle>;
     embedDetach(
       this: void,
       request: EmbedDetachRequest,
       options?: { signal?: AbortSignal },
     ): Promise<EmbedDetachResult>;
     embedRpc(
       this: void,
       request: EmbedRpcRequest,
       options?: { signal?: AbortSignal },
     ): Promise<EmbedRpcResponse>;
     embedEvents(
       this: void,
       request: EmbedEventsRequest,
       options?: { signal?: AbortSignal },
     ): Promise<EmbedEventsResponse>;
   }
   ```

3. **System Console MCP
   App-Only 工具**（`bundles/system-console/src/server/app.ts`）：
   注册 4 个
   `visibility: ["app"]`（仅 Console 前端视图可见，不暴露给外部 LLM 模型调用）的工具：
   - `console_embed_open`
   - `console_embed_detach`
   - `console_embed_rpc`
   - `console_embed_events`

#### 5.4 Layer 2：通用容器 App 最小权限 KernelChannel（`"ipab.embed/v1"`）

在 `apps/cli/src/ipc.ts`（`ContextServer` 的 `channels` 映射，接线于
`apps/cli/src/daemon-api.ts:7538`）注册标准 KernelChannel：

```ts
export const IPAB_EMBED_CHANNEL_NAME = "ipab.embed/v1" as const;
export const IPAB_EMBED_CAPABILITY = "session.embed" as const;
```

通道处理器的安全不变量（由 Daemon 侧强执行，绝不信任子进程声明）：

1. **能力门禁**：`requiredCapability: "session.embed"`。默认普通 App 的
   `grantedCapabilities` 不含此项；仅当容器 App 显式获得宿主授予的
   `"session.embed"` 能力时允许 `channelOpen`。
2. **身份强绑定**：通道打开时由 Daemon 将该 `KernelChannelEndpoint`
   绑定到不可伪造的 `callerSessionId`（来自 `ContextServer` 所属的
   `InternalSession`），所有帧无需也不允许由调用方自报 `parentSessionId`。
3. **请求受限校验**（共处理 4 个操作：`open`、`detach`、`rpc`、`events`）：
   - `op: "open"`：**拒绝 `kind === "session"`**（返回
     `EMBED_FORBIDDEN`）；仅受理 `kind === "target"`，并复核目标 Bundle
     CID 或 Swarm URI 属于该父会话已授权的读取范围（例如通过既有
     `resolveBundleReference` / `owner` 可达性与 Swarm 只读权限验证）；
   - `op: "rpc" | "events" | "detach"`：一律先查找
     `att = manager.getAttachment(embedId)`，验证
     `att !== undefined && att.parentSessionId === callerSessionId`，否则返回
     `EMBED_FORBIDDEN`；
   - 通道断开（`onClose`）时自动对该 `callerSessionId` 名下所有未解绑 `embedId`
     执行级联 `detachEmbed`。

#### 5.5 本次交付范围边界

本次实现将完整交付：

- Daemon 侧共享 `EmbedSessionManager` 与 `SessionRegistry` 扩展；
- Layer 1 `SystemConsoleHostPort` 集成与 System Console 前端消费端；
- Layer 2 `"ipab.embed/v1"`
  KernelChannel 处理器及完整的最小权限/防越权自动化集成测试。

System Console 作为首个真实 UI 消费端落地，后续第三方容器 App 可直接基于
`"ipab.embed/v1"` 与 `@ipab/mcp-apps-sdk` 的 `createEmbeddedSessionHostBridge`
接入，无需修改 Daemon 协议。

---

### 问题 6：循环嵌套与最大嵌套深度防护

#### 6.1 结论摘要

通过 **SessionRegistry 有向图与深度校验 + 静态资产 CSP 门禁 + HTTP `/embed`
二次校验** 三层纵深防御，将默认最大嵌套深度强制锁定为
`DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedDepth = 1`（深度 0 的根 App 可嵌入深度 1 的子 App，深度 1 的子 App 禁止再嵌入任何子 App），彻底杜绝直接自嵌套、间接环路与多层套娃。

#### 6.2 三层纵深防御规则

##### 第一层：Registry 嵌入图与深度强校验（Attach 与 Spawn 双路径生效）

`SessionRegistry` 维护每个 `InternalSession` 的 `embedDepth`（根会话为
`0`）以及有向边 `parentSessionId -> childSessionId`（由 `parent.childEmbedIds`
与 `child.embeddedViewports` 构成）。每次执行 `openEmbed(parentSessionId, req)`
前，必须依次通过以下全部校验：

1. **直接自嵌套拦截**：若解析出的
   `childSessionId === parentSessionId`，立即拒绝并返回 `EMBED_CYCLE_DETECTED`。
2. **深度上限拦截**：默认 `limits.maxEmbedDepth = 1`（见 6.3 节
   `DEFAULT_EMBED_LIMITS_CONFIG`）。若
   `parent.embedDepth >= limits.maxEmbedDepth`，立即拒绝并返回
   `EMBED_MAX_DEPTH_EXCEEDED`。
3. **内置系统 App 自递归拦截**：若父会话为 `builtin://console`（按规范化
   `appCid` 或内置 URI 识别）且目标解析出的
   `child.appCid === parent.appCid`（无论 Attach 另一 Console 实例还是按目标 Spawn 新 Console），一律拒绝并返回
   `EMBED_SELF_APP_FORBIDDEN`。
4. **间接环路（祖先检测）**：沿 `embeddedViewports` 的 `parentSessionId`
   反向 BFS/DFS 遍历 `parentSessionId` 的全部祖先集合；若 `childSessionId`
   属于该祖先集合，拒绝并返回 `EMBED_CYCLE_DETECTED`。
5. **子树高度校验（Attach 已有复合会话防超深）**：当 Attach 到一个已经存在的
   `childSession` 时，递归计算 `subtreeHeight(childSession)`（若
   `child.childEmbedIds.size === 0` 则高度为 `0`）。若
   `parent.embedDepth + 1 + subtreeHeight(childSession) > limits.maxEmbedDepth`（在
   `maxEmbedDepth = 1` 下等价于 **`child.childEmbedIds.size > 0`
   即拒绝**），拒绝并返回 `EMBED_MAX_DEPTH_EXCEEDED`。
6. **深度写入与恢复**：
   - 新 Spawn 的子会话创建时即赋予 `child.embedDepth = parent.embedDepth + 1`；
   - Attach 到既有会话时，计算该会话的实时有效深度
     `effectiveEmbedDepth(s) = max(0, ...parents.map(p => effectiveEmbedDepth(p) + 1))`；当其所有父嵌入全部 detach 后，有效深度自动回落至
     `0`。

##### 第二层：静态资产 CSP 硬件级兜底（`apps/cli/src/daemon-static-assets.ts`）

`registry.isEmbedCapableAssetBundleCid(canonicalCid)`
仅在满足以下**全部条件**的会话上返回 `true`：

- `session.status === "active" || session.status === "detached"`；
- 会话持有 `"embed-session"` 权限或 `"session.embed"` 能力；
- `effectiveEmbedDepth(session) < limits.maxEmbedDepth`。

因此，所有深度 ≥ 1 的子 App 资产即便被恶意代码手动插入
`<iframe>`，浏览器也会在渲染前就被响应头
`Content-Security-Policy: ... frame-src 'none'` 物理阻断。

##### 第三层：HTTP `/ui/sessions/:sessionId/embed` 路由二次校验

`daemon-browser-host.ts` 在每次响应
`GET /embed`、`GET /embed/events`、`POST /embed/rpc` 时，均经
`manager.verifyEmbedToken(sessionId, token)` 重新核对对应 `EmbedAttachment`
仍处于活跃态、父子会话均未关闭且深度/环路不变量成立；任一条件不满足直接返回
`403 Forbidden`（错误码 `EMBED_NESTING_FORBIDDEN` 或 `EMBED_REVOKED`）。

#### 6.3 统一配额与超时限制配置（`EmbedLimitsConfig`）

为消除散落的魔法常量与可选配置项，`EmbedSessionManager` 与
`<EmbeddedSessionFrame>` 共用全必填的规范配置 `EmbedLimitsConfig`，边界处经
`resolveEmbedLimitsConfig` 一次性展开默认值：

```ts
export interface EmbedLimitsConfig {
  /** 最大嵌入嵌套深度（默认 1） */
  readonly maxEmbedDepth: number;
  /** 单父会话同时允许的最大活跃嵌入数（默认 4） */
  readonly maxEmbedsPerParent: number;
  /** 临时子会话卸载后的宽限回收时间（ms，默认 1_500） */
  readonly ephemeralCleanupGraceMs: number;
  /** Surface A 静态帧加载超时（ms，默认 3_000） */
  readonly httpMountTimeoutMs: number;
  /** MCP Apps ui/initialize 握手超时（ms，默认 8_000） */
  readonly initHandshakeTimeoutMs: number;
  /** embed_events 长轮询默认超时（ms，默认 20_000） */
  readonly eventPollTimeoutMs: number;
  /** 单 embedId 离散控制事件队列上限（默认 32） */
  readonly maxDiscreteEventsPerEmbed: number;
  /** Surface B 作用域 embedToken 滑动过期时间（ms，默认 900_000 = 15 分钟） */
  readonly surfaceTokenTtlMs: number;
  /** 自适应高度硬封顶上限（px，默认 8_192） */
  readonly maxAutoHeightPx: number;
}

export const DEFAULT_EMBED_LIMITS_CONFIG: EmbedLimitsConfig = {
  maxEmbedDepth: 1,
  maxEmbedsPerParent: 4,
  ephemeralCleanupGraceMs: 1_500,
  httpMountTimeoutMs: 3_000,
  initHandshakeTimeoutMs: 8_000,
  eventPollTimeoutMs: 20_000,
  maxDiscreteEventsPerEmbed: 32,
  surfaceTokenTtlMs: 900_000,
  maxAutoHeightPx: 8_192,
};

export declare function resolveEmbedLimitsConfig(
  input?: Partial<EmbedLimitsConfig>,
): EmbedLimitsConfig;
```

---

### 问题 7：System Console 首个消费端交互与并行 Idea 衔接

#### 7.1 结论摘要

System Console 在不改变现有导航结构与 US-04 列表信息架构的前提下，于 **Active
Sessions 详情抽屉** 与 **Files / Bundles 详情面板（`FileInspector`）**
两个详情落点接入统一的 `<EmbeddedSessionFrame>` 组件，并与并行 Idea
`2026121401209187` 和 `2026121401347cb2` 保持清晰解耦的回调契约。

#### 7.2 落点一：Active Sessions 详情抽屉（`bundles/system-console/src/shared/ConsoleApp.tsx`）

核查 `ConsoleApp.tsx:739-826`，当前选中 Session 展示
`<div className="drawer" aria-label="Session Detail">`。在此抽屉内增量加入嵌入式预览区域：

1. **展示条件**：当 `selectedSession.session.status` 为 `"active"` 或
   `"detached"`
   且并非当前 Console 自身会话时，默认或通过抽屉内「实时视图 / 详情」切换栏展示
   `<EmbeddedSessionFrame>`（提供折叠/展开开关，默认对具备 UI 的运行中会话直接渲染或一键展开）。
2. **调用路径**：组件挂载时调用
   `console_embed_open({ kind: "session", sessionId: selectedSession.session.sessionId })`。
3. **状态栏与模式徽章**：
   - 明确展示模式徽章：`已附着 · 关闭面板不终止原会话`；
   - 保持 `EmbedSessionHandle`
     与 Open 协议 100% 解耦：仅当目标会话支持 Open 保存（`supportsOpenSave === true`，例如
     `mode === "open"`）时，System Console 从自身的 `SessionReadOnlySnapshot`
     观测及 `console_embed_events` 推送的会话快照（`snapshot`）派生并展示
     `dirty`（`Unsaved` 标签）与最新 `confirmedCid` 徽章；对非 Open / `exec`
     会话仅展示通用 `status`，不呈现 Open 专用保存徽章；
   - 提供显式工具按钮：「刷新」、「独立窗口打开」（当
     `handle.uiKind !== "none"` 时打开 `handle.webUrl`）与「全屏展开」（切换
     `displayMode: "fullscreen"`）。
4. **多视口实时同步**：外部 Agent（`session_call`）或独立浏览器标签页修改该 Session 时，`console_embed_events`
   推送最新会话快照与状态事件，一方面更新抽屉头部的会话状态（对 Open 会话同步刷新
   `dirty` / `confirmedCid` /
   `checkpoints`），另一方面将同步通知送入子 iframe，使嵌入式视图实时反映外部变化。
5. **切换与卸载行为**：切换选中另一 Session 或点击关闭抽屉时，React
   cleanup 立即调用 `console_embed_detach({ embedId })`（同时递增 `openGenRef`
   取消在途打开），**绝不关闭或终止原 Session**。

#### 7.3 落点二：Files / Bundles 详情面板（`FileExplorerView.tsx` 与 `FileInspector.tsx`）

核查 `FileInspector.tsx:180-210` 与 `FileExplorerView.tsx:752, 830`：当前
`FileInspector` 在选中 `kind === "bundle"` 且 `available === true`
时提供「复制内容链接」与「进入内部文件（`onEnterBundle`）」。

本设计新增：

1. **显式主操作按钮**：在 `FileInspector` 的 `.inspector-actions`
   区域新增「在面板中打开应用」按钮（调用
   `onOpenEmbeddedBundle(effectiveEntry)`），并将「进入内部文件」保留为浏览 Bundle 内部目录的辅助操作。
2. **调用路径**：触发
   `console_embed_open({ kind: "target", target: bundleTargetUri, swarm: activeSwarmSelector })`：
   - 若返回 `attachMode === "attach"`，展示徽章
     `已复用运行中会话 · 关闭面板不影响原会话`；
   - 若返回 `attachMode === "ephemeral_spawn"`，展示徽章
     `临时会话 · 关闭面板自动回收`；
   - 若返回 `EMBED_NO_APP_BOUND` 或
     `uiKind === "none"`，在预览区内展示清晰引导（「该 Bundle 未绑定默认应用，可点击『进入内部文件』浏览内容」）。
3. **局部面板与宽屏布局**：在 `FileInspector`
   下半部或展开的模态/右侧大面板中渲染 `<EmbeddedSessionFrame>`，默认使用
   `sizing: { mode: "fixed", height: 520 }`（或在抽屉弹性区域采用 `auto-height`
   限高
   `maxHeight: 720`），支持一键「独立窗口打开」并自动触发该子会话从临时态升级为持久化受管会话。
4. **Open 脏编辑关闭保护**：仅当临时 Spawn 的子会话支持 Open 保存且从
   `SessionReadOnlySnapshot` / `console_embed_events`
   会话快照观测到未保存修改（`dirty === true`）时，切换其它条目或关闭面板前弹出轻量确认条：「保存并关闭 / 丢弃修改并关闭 / 保留在后台」；非 Open
   / `exec` 临时会话直接干净关闭，不触发 Open 保存提示。

#### 7.4 与并行 Idea 的清晰衔接边界

| 并行 Idea                                     | 边界划分与衔接方式                                                                                                                                                                                                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2026121401209187`（`artifact-card-preview`） | 列表/网格视图中的高密度声明式卡片由 `artifact-card-preview` 负责（零 iframe、纯声明式元数据）；两者的唯一交界为 `FileExplorerView` 暴露的统一回调 `onOpenEmbeddedBundle(entry: ConsoleFsEntry)`——卡片双击或点击「打开完整应用」时直接调用同一回调挂载单个 `<EmbeddedSessionFrame>`，不产生代码耦合。 |
| `2026121401347cb2`（`US-04 Sessions UX`）     | 保持 US-04 规划的概览页 IA、分组排序与推迟的列表级批量操作完全不变；嵌入式 Session 渲染面板严格收敛在单条 Session 选中后的详情抽屉内，不修改列表列定义或概览统计结构。                                                                                                                               |

---

### 问题 8：受限外部 MCP Host 降级策略

#### 8.1 结论摘要

严格对齐 `apps/cli/src/daemon-mcp-shell.ts:1283-1350`
已经验证的**基于运行时证据（Evidence-Based）的诊断与降级设计**：绝不通过
`hostInfo.name` 猜测宿主能力，而是统一通过 HTTP(S)
`frameUrl`（`/ui/r/`）挂载并结合 `securitypolicyviolation`
事件与分段超时计时器精确区分「宿主 CSP 阻断」与「加载/握手超时」；当发生阻断或超时时直接进入
`degraded` 降级状态，呈现清晰提示、按需重试按钮与 Daemon Web
UI（`webUrl`）引导（无 `srcdoc` 回退路径）。

#### 8.2 诊断状态机、类型定义与证据分级

`<EmbeddedSessionFrame>` 与 `createEmbeddedSessionHostBridge`
使用严格可辨识联合 `EmbeddedSessionFrameState`
建模整个纯 HTTP(S) 挂载与降级生命周期（6 个阶段：`opening | mounting-http | initializing | ready | degraded | error`，零可选字段包）：

```ts
export type EmbedDegradedReason =
  | {
      readonly kind: "blocked-by-host-csp";
      readonly violatedDirective: string;
      readonly blockedUri: string;
    }
  | {
      readonly kind: "mount-timeout";
      readonly elapsedMs: number;
    }
  | {
      readonly kind: "init-timeout";
      readonly elapsedMs: number;
    }
  | {
      readonly kind: "web-app-only";
      readonly webUrl: string;
    }
  | {
      readonly kind: "no-ui";
    }
  | {
      readonly kind: "child-crashed";
      readonly status: SessionStatus;
      readonly reason: SessionStatusReason | null;
    };

export type EmbeddedSessionFrameState =
  | {
      readonly phase: "opening";
      readonly generation: number;
    }
  | {
      readonly phase: "mounting-http";
      readonly generation: number;
      readonly handle: EmbedMcpAppSessionHandle;
      readonly frameUrl: string;
    }
  | {
      readonly phase: "initializing";
      readonly generation: number;
      readonly handle: EmbedMcpAppSessionHandle;
    }
  | {
      readonly phase: "ready";
      readonly generation: number;
      readonly handle: EmbedMcpAppSessionHandle;
      readonly appliedHeightPx: number;
    }
  | {
      readonly phase: "degraded";
      readonly generation: number;
      readonly handle: EmbedSessionHandle;
      readonly reason: EmbedDegradedReason;
    }
  | {
      readonly phase: "error";
      readonly generation: number;
      readonly code: EmbedErrorCode;
      readonly message: string;
      readonly handle: EmbedSessionHandle | null;
    };
```

基于 `handle.uiKind` 的确定性状态转移如下：

```text
  [opening] (调用 embed_open)
      │
      ▼ 成功拿到 handle
  ┌───┴───────────────────────────────────────────────────────────────┐
  │ handle.uiKind === "web-app"                                       │
  │   ──▶ [degraded({ kind: "web-app-only", webUrl: handle.webUrl })] │
  │ handle.uiKind === "none"                                          │
  │   ──▶ [degraded({ kind: "no-ui" })]                               │
  └───────────────────────────────────────────────────────────────────┘
      │ handle.uiKind === "mcp-app"（所有 MCP App 均具备 HTTP(S) /ui/r/ frameUrl）
      ▼
  [mounting-http]  (启动 httpMountTimer = limits.httpMountTimeoutMs；监听 securitypolicyviolation)
      │
      ├── 收到 securitypolicyviolation 且匹配 (frame-src | child-src | default-src)
      │   且 blockedURI 命中 handle.frameUrl 或 127.0.0.1/localhost
      │     ──▶ 直接进入 [degraded({ kind: "blocked-by-host-csp", violatedDirective, blockedUri })]
      │
      ├── iframe 触发 load 或收到首个来自子 iframe 的 JSON-RPC 消息
      │     ──▶ 清除 httpMountTimer，进入 [initializing]
      │         (启动 initTimer = limits.initHandshakeTimeoutMs)
      │           • 收到 ui/initialize + 完成响应 ──▶ 清除 initTimer，进入 [ready]
      │           • initTimer 到期 ──▶ [degraded({ kind: "init-timeout", elapsedMs })]
      │
      └── httpMountTimer 到期且未观察到 CSP 违规事件
            ──▶ 直接进入 [degraded({ kind: "mount-timeout", elapsedMs })]
                （严禁在无 CSP 违规证据时武断声称「被宿主 CSP 拦截」！）
```

#### 8.3 降级卡片 UI 与用户引导规范

当无法在当前宿主内完成内联渲染时，`<EmbeddedSessionFrame>`
按 `EmbedDegradedReason["kind"]` 渲染统一的局部降级卡片（不破坏父 App 页面）：

| 诊断码（`reason.kind`） | 展示文案要点                                                                                             | 提供操作                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `blocked-by-host-csp`   | 明确提示「当前 MCP 宿主的安全策略阻止加载本地多文件应用帧（`127.0.0.1`），请前往 Daemon Web UI 打开」。  | 「在 Daemon Web UI 中打开」（`handle.webUrl`）+「复制链接」 |
| `mount-timeout`         | 客观提示「应用视图在 3 秒内未完成加载（可能受宿主网络限制或应用启动较慢）」，**不**声称必然为 CSP 拦截。 | 「重试嵌入」+「在 Daemon Web UI 中打开」+「复制链接」       |
| `init-timeout`          | 提示「应用静态资源已加载，但未在 8 秒内完成 MCP Apps 协议握手」。                                        | 「重试嵌入」+「在 Daemon Web UI 中打开」                    |
| `web-app-only`          | 提示「该应用使用独立 Web App 协议，请在新窗口打开完整视图」。                                            | 「在 Daemon Web UI 中打开」（`reason.webUrl`）+「复制链接」 |
| `no-ui`                 | 提示「该 Session 为无界面后台/工具应用，无可视化 UI」。                                                  | 「查看工具与日志」（Console 内）                            |
| `child-crashed`         | 提示「子应用进程已异常退出（附 `reason.code` / `exitCode`）」。                                          | 「重新打开」（仅 target 模式）+「查看日志」（Console 内）   |

> **关键约束**：绝不读取或匹配
> `hostInfo.name`（如硬编码判断某款 IDE/桌面客户端名称）来预判是否降级；一切降级决策均以实测的
> `securitypolicyviolation` 或超时事件为唯一依据。

---

## 实现文件改动清单（供 `implementation` 阶段对齐）

| 模块 / 文件                                                                                     | 改动类型  | 核心职责                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/daemon-embed-session.ts`                                                          | 新建      | `EmbedSessionManager`、全必填规范契约与 `Partial` 边界规范化函数（`normalizeEmbedSessionOpenRequest`、`resolveEmbedDetachRequest`、`resolveEmbedEventsRequest`、`resolveEmbedLimitsConfig`）、错误码、环路/深度校验、内联 HTML 视图向 `/ui/r/<viewHtmlCid>/index.html` 的只读物化、单作用域 `EmbedSurfaceTokenState` 管理 |
| `apps/cli/src/daemon-session-registry.ts`                                                       | 修改      | `InternalSession` 扩展（`embeddedViewports`、`childEmbedIds`、`ephemeralLifecycle: EphemeralSessionLifecycle`、`embedDepth`）、空闲计时器适配、外部升级钩子、Open 脏编辑保护与宽限回收、`isEmbedCapableAssetBundleCid`                                                                                                    |
| `apps/cli/src/daemon-static-assets.ts`                                                          | 修改      | `StaticAssetCspPolicy`、`resolveStaticAssetCspPolicy`、`buildStaticAssetCsp` 按 `isEmbedCapableAssetBundleCid` 精确放行 `frame-src ${origin}/ui/r/` 及缓存头调整                                                                                                                                                          |
| `apps/cli/src/daemon-browser-host.ts`                                                           | 修改      | Surface B 路由 `GET /ui/sessions/:id/embed`、`.../embed/events`、`.../embed/rpc`、`ipab:embed/v1` 严格消息信封与无 Chrome 壳模板                                                                                                                                                                                          |
| `apps/cli/src/system-console.ts`                                                                | 修改      | `ConsolePermission` 增加 `"embed-session"`，对接 `EmbedSessionManager`                                                                                                                                                                                                                                                    |
| `apps/cli/src/ipc.ts` & `apps/cli/src/daemon-api.ts`                                            | 修改      | `ContextConsoleHandlers` 扩展 4 个 embed 方法；注册 `"ipab.embed/v1"` KernelChannel（`requiredCapability: "session.embed"`）                                                                                                                                                                                              |
| `packages/mcp-apps-sdk/src/view.ts`、`embedded-session-host.ts` & `embedded-view*.ts`           | 修改/新建 | 增量扩展 `McpAppHostContext`；导出 `EmbedControlParams` / `resolveEmbedControlParams` / `EmbeddedHostContextPayload` / `EmbeddedSessionFrameState` / `createEmbeddedSessionHostBridge`；为旧版单文件 `EmbeddedView` 添加 JSDoc `@deprecated` 标注                                                                         |
| `bundles/system-console/src/server/host.ts` & `app.ts`                                          | 修改      | `SystemConsoleHostPort` 与 4 个 `console_embed_*` App-Only 工具                                                                                                                                                                                                                                                           |
| `bundles/system-console/src/shared/EmbeddedSessionFrame.tsx`                                    | 新建      | 统一嵌入式渲染组件（基于 `EmbeddedSessionFrameState`、防震荡自适应高度、CSP/超时降级、脏编辑关闭确认）                                                                                                                                                                                                                    |
| `bundles/system-console/src/shared/ConsoleApp.tsx`、`FileExplorerView.tsx`、`FileInspector.tsx` | 修改      | Active Sessions 详情抽屉与 Bundle 详情面板接入 `<EmbeddedSessionFrame>`                                                                                                                                                                                                                                                   |

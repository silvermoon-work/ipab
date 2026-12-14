# 测试范围：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 本文按 BDD 树形结构列出「实现测试（自动化）」与「部署测试（端到端／手工）」的用例清单与简短描述；具体前置条件、步骤与预期结果在
> `test-spec` 阶段按单用例文件展开。

## 实现测试（自动化）

- **Daemon 嵌入会话管理与 Attach-or-Spawn（`EmbedSessionManager` /
  `SessionRegistry`）**
  - **入口规范化与 Attach-or-Spawn 解析**
    - `TC-E01`：验证
      `normalizeEmbedSessionOpenRequest`、`resolveEmbedControlParams`、`resolveEmbedDetachRequest`、`resolveEmbedEventsRequest`、`resolveEmbedLimitsConfig`
      与 `resolveStaticAssetCspPolicy` 将 `Partial`
      边界入参正确补全为全必填规范结构。
    - `TC-E02`：验证特权父会话按 `kind: "session"` 直接 Attach 到运行中的 `open`
      / `exec` Active Session，返回 `attachMode: "attach"`、不含 Open 专用
      `dirty`/`confirmedCid` 字段的纯粹 `EmbedSessionHandleBase` 及包含必填
      `frameUrl` 的
      `uiKind: "mcp-app"`
      判别句柄（无多文件资产目录的旧式内联 HTML 视图同样物化为只读
      `/ui/r/<viewHtmlCid>/index.html`）。
    - `TC-E03`：验证按 `kind: "target"` 打开未运行的 Artifact
      Bundle 时按 TID 绑定（或显式
      `appCid`）自动 Spawn 临时子 Session（`attachMode: "ephemeral_spawn"`），再次打开同一目标命中
      `reuseKey` 复用为 `"attach"`。
    - `TC-E04`：验证 `newSession: true`
      跳过复用与并发合并独立 Spawn，而默认并发打开同一目标命中
      `inFlightOpenByKey` 仅启动单个子进程。
    - `TC-E05`：验证未绑定默认 App 的 Bundle 前置返回 `EMBED_NO_APP_BOUND`
      且不启进程；无 UI 的 Headless App 返回 `EMBED_NO_UI`
      并回收临时进程；`web-app-sdk` 目标返回 `uiKind: "web-app"`
      句柄而不误发 MCP JSON-RPC。
  - **生命周期、外部升级与回收策略**
    - `TC-E06`：验证存在活跃 `embeddedViewports`
      时阻止子 Session 触发空闲回收，Attach 附着卸载（`detachEmbed`）仅移除视口绝不终止原 Session，且无其他客户端时回落常规
      `detached` 空闲流程。
    - `TC-E07`：验证临时 Spawn 的干净子 Session 卸载后按
      `ephemeralCleanupGraceMs`
      宽限期自动优雅关闭（`reason.code === "embed_parent_cleanup"`），宽限期内同父重新附着则取消回收并瞬时复用。
    - `TC-E08`：验证临时 Spawn 子 Session 在父会话关闭或崩溃时以 `graceMs = 0`
      立即回收。
    - `TC-E09`：验证临时 Spawn 子 Session 一旦被外部 MCP
      viewport、独立浏览器标签页或另一父会话附着，`ephemeralLifecycle`
      永久升级为 `"managed"`，不再随原父面板关闭被回收。
    - `TC-E10`：验证脏编辑关闭保护仅对满足 `supportsOpenSave && dirty`
      的 Open 临时子 Session 生效（默认
      `dirtyPolicy: "keep-detached"` 下不静默丢弃而是升级保留为后台
      `detached`，显式 `"save"` 与 `"discard"` 策略生效）；无 Open 保存概念的
      `exec` / 非 Open 临时子 Session 直接干净关闭，且 `EmbedDetachOutcome` 的
      `{ kind: "closed" }` 不含 `confirmedCid`。
  - **权限隔离、环路与嵌套深度防护**
    - `TC-E11`：验证未授权 `"session.embed"` 的普通 App 打开 `"ipab.embed/v1"`
      KernelChannel 被拒；已授权普通容器 App 调用 `kind: "session"` 恒返回
      `EMBED_FORBIDDEN`，仅允许访问授权作用域内的 `kind: "target"`。
    - `TC-E12`：验证跨父会话使用他人 `embedId` 调用
      `rpc`/`events`/`detach` 一律返回 `EMBED_FORBIDDEN`。
    - `TC-E13`：验证直接自嵌套（`EMBED_CYCLE_DETECTED`）、`builtin://console`
      自递归（`EMBED_SELF_APP_FORBIDDEN`）、祖先环路、超最大深度（默认
      `MAX_EMBED_DEPTH = 1`，`EMBED_MAX_DEPTH_EXCEEDED`）及 Attach 已含子嵌入的会话均被阻断。
    - `TC-E14`：验证单父会话并发嵌入超过 `maxEmbedsPerParent` 返回
      `EMBED_QUOTA_EXCEEDED`，且新 Spawn 受全局 `maxSessions` 容量上限约束。
    - `TC-E15`：验证 `readOnly: true` 附着在 Daemon
      RPC 层拦截保存与非只读工具并返回 `EMBED_READ_ONLY`，同时放行只读查询工具与
      `resources/read`，且不篡改原外部会话可写状态。
- **Daemon 静态资产 CSP 与无 Chrome 嵌入壳（Surface A & Surface B）**
  - **静态资产精确 `frame-src` 门禁**
    - `TC-E16`：验证普通 App 与深度 ≥ 1 子 App 的 `/ui/r/<cid>/` 响应保持
      `frame-src 'none'`；仅当 CID 绑定活跃的可嵌入父会话时放行
      `frame-src http://127.0.0.1:<port>/ui/r/` 且切换缓存头为
      `private, no-cache`。
    - `TC-E17`：验证未注册或已回收资产 CID 在 `/ui/r/`
      仍被 404 拒绝，既有路径收紧 CSP 基线零回归。
  - **Surface B 无 Chrome 嵌入端点与单作用域 Token**
    - `TC-E18`：验证 `GET /ui/sessions/:id/embed` 渲染无
      `<header class="host-bar">` 的无 Chrome 壳，强制响应
      `frame-ancestors 'self'`、`X-Frame-Options: SAMEORIGIN`、`Cache-Control: no-store`，且内联脚本通过
      `history.replaceState` 剥离 `?embedToken=`。
    - `TC-E19`：验证 `embedToken` 仅对绑定 `sessionId` 的
      `/embed`、`/embed/events`、`/embed/rpc` 有效，无法访问独立
      `/ui/sessions/:id` 或
      `/close`；detach 或父/子关闭后立即吊销并关闭 SSE 流。
    - `TC-E20`：验证 `/embed/events` SSE 支持 `Last-Event-ID`
      断线重连状态补齐，且 `/embed` 路由对违背深度/环路或已吊销附着返回 403。
- **MCP Apps SDK 嵌入式宿主桥接（`@ipab/mcp-apps-sdk`）**
  - **控制参数投影、尺寸防震荡与局部故障隔离**
    - `TC-E21`：验证 `createEmbeddedSessionHostBridge` 校验
      `event.source === iframe.contentWindow`，在 `ui/initialize` 注入全必填
      `EmbeddedHostContextPayload`，并在参数变化时浅 diff 推送
      `ui/notifications/host-context-changed`。
    - `TC-E22`：验证 `auto-height` 模式下 `ui/notifications/size-changed`
      执行有限正值校验、`[minHeight, maxHeight]` 裁剪、`<2px`
      死区与 50ms 防抖且不反向触发 `host-context-changed` 震荡；`fixed`
      模式锁定高度。
    - `TC-E23`：验证子 iframe 的
      `tools/call`、`resources/read`、`ui/update-model-context` 经 `embed_rpc`
      正确转发与回传，且外部状态变更经 `embed_events` 实时同步到桥接状态。
    - `TC-E24`：验证纯 HTTP(S) 挂载下基于运行时证据的降级状态机（无 `srcdoc`
      回退）：捕获 `securitypolicyviolation`
      直接进入 `degraded(blocked-by-host-csp)`，3s 加载无响应直接进入
      `degraded(mount-timeout)`（不误报 CSP 拦截），8s 未握手进入
      `degraded(init-timeout)`，并保持局部错误隔离与「在 Daemon Web
      UI 中打开」（`webUrl`）引导。
    - `TC-E25`：验证既有单文件 `srcdoc` `EmbeddedView`（`embedded-view.ts` 与
      `embedded-view-host.ts`）已通过 JSDoc 显式标记
      `@deprecated`，同时其既有运行时行为与测试套件以及 `packages/web-app-sdk`
      测试套件均保持零回归。
- **System Console 宿主端口与前端嵌入式渲染面板（`bundles/system-console`）**
  - **Console 后端工具与前端双落点集成**
    - `TC-E26`：验证 Console 服务端注册的 4 个 `console_embed_*`
      工具（`open`/`detach`/`rpc`/`events`）声明为
      `visibility: ["app"]` 并正确委托至 `SystemConsoleHostPort`。
    - `TC-E27`：验证 Active
      Sessions 详情抽屉嵌入运行中 Session 后展示「已附着」徽章，仅在目标会话支持 Open 保存时从自身
      `SessionReadOnlySnapshot` 与 `console_embed_events` 会话快照（而非
      `EmbedSessionHandle`）派生并实时同步
      `dirty`/`confirmedCid` 变更；关闭或切换抽屉仅调用 `detach`
      且通过代际号取消过期异步打开。
    - `TC-E28`：验证 Files /
      Bundles 详情面板（`FileInspector`）点击「在面板中打开应用」或触发
      `onOpenEmbeddedBundle`
      回调时自动 Attach-or-Spawn 嵌入渲染，正确区分复用与临时会话徽章，并在支持 Open 保存的临时会话
      `dirty: true`（由会话快照观测）关闭时弹出保存/丢弃/保留后台选择。
    - `TC-E29`：验证受限宿主降级卡片清晰呈现诊断原因、重试按钮与「在 Daemon Web
      UI 中打开」（`webUrl`）引导，且子 App 崩溃或加载失败严格收敛在面板内，不影响 Console 其余页面交互。

## 部署测试（端到端／手工）

- **Daemon Web UI 真实浏览器端到端验证**
  - **Active Session 附着与多视口同步**
    - `E2E-01`：在真实浏览器打开 System Console，选中已由外部 CLI/Agent 打开的
      `open-note` Active Session，验证无重复外层 Chrome 嵌入式渲染、外部
      `session_call` 修改后嵌入视图实时同步，以及关闭预览抽屉后原 `open-note`
      Session 持续存活。
  - **按 Bundle 自动 Spawn / 复用与回收**
    - `E2E-02`：在 System Console Files 面板选中尚未打开的 `open-note` Artifact
      Bundle 并点击「在面板中打开应用」，验证按 TID 自动 Spawn 多文件 App 并正常加载
      `/ui/r/`
      静态资产与交互，再次打开复用会话，关闭干净的临时面板后子 Session 自动回收。
  - **控制参数适配、防自嵌套与脏编辑保护**
    - `E2E-03`：在 System
      Console 嵌入式面板中切换主题与视口尺寸、验证 Console 禁止自嵌套拦截，并验证临时子 Session 产生未保存修改后关闭面板触发脏编辑保护选择。
- **受限外部 MCP Host 降级与仓库全量门禁**
  - **受限宿主降级引导**
    - `E2E-04`：在阻断 `127.0.0.1` HTTP iframe 的受限外部 MCP
      Host 环境中打开 System
      Console 嵌入多文件子 App，验证面板明确展示降级提示卡片并可通过「在 Daemon
      Web UI 中打开」正常打开目标会话。
  - **仓库全量质量门禁**
    - `E2E-05`：运行仓库完整
      `pnpm check`（format-check、build、lint-package、typecheck、eslint、全量 test-ci），验证全部通过零回归。

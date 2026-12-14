# 测试规格：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 本文按 [test-scope/Spec.md](../test-scope/Spec.md) 的 BDD 树形结构，索引
> `cases/` 目录下的 34 个独立测试用例规格（29 个自动化实现测试 +
> 5 个端到端部署测试），完整对齐
> [technical-spec/Spec.md](../technical-spec/Spec.md) 与
> [technical-spec/Supplemental.md](../technical-spec/Supplemental.md)
> 的全部架构不变量、安全边界与类型契约。

## 公共测试前提与环境约定

- **运行时与测试框架**：使用仓库根目录 `.node-version` 与 `package.json` 指定的
  `packageManager`（`pnpm`），自动化测试基于 Vitest 单次运行（`pnpm test` 或定向
  `vitest run`），禁止依赖隐式全局状态。
- **核心架构与类型不变量（贯穿全部用例）**：
  - 所有规范领域、配置与运行时状态结构（`EmbedSessionOpenSpec`、`EmbedControlParams`、`EmbedDetachSpec`、`EmbedEventsSpec`、`EmbedLimitsConfig`、`StaticAssetCspPolicy`、`EmbeddedHostContextPayload`）均采用全必填字段，边界入口通过
    `Partial` 覆盖并经纯函数一次性展开；条件依赖字段全部建模为可辨识联合。
  - `EmbedSessionHandle` 按
    `uiKind`（`"mcp-app" | "web-app" | "none"`）严格判别；`EmbedSessionHandleBase`
    **不含** Open 协议专用的 `dirty` 与 `confirmedCid`；`EmbedDetachOutcome` 的
    `{ kind: "closed" }` 分支同样**不含** `confirmedCid`。
  - 全部 `uiKind: "mcp-app"` 子视图统一经 HTTP(S) `frameUrl`
    挂载（多文件资产目录直连
    `/ui/r/<childAssetsCid>/<entry>`，无多文件资产目录的旧式内联 HTML 视图由 Daemon 物化为内容寻址只读资产
    `/ui/r/<viewHtmlCid>/index.html`）；Embedded App Session **零 `srcdoc`
    回退**、**零 `embed_fetch_html` 接口**。
  - 全部父/子 App iframe 均锁定 `sandbox="allow-scripts allow-forms"`（严禁
    `allow-same-origin`）；任何 HTTP 响应均不返回 `frame-ancestors *`。
  - 既有单文件 `srcdoc` `EmbeddedView`（`embedded-view.ts` 与
    `embedded-view-host.ts`）通过 JSDoc 显式标记
    `@deprecated`，并保持零回归；`packages/web-app-sdk` 原样不动。
- **标准测试夹具（Fixtures）**：
  - 隔离临时 `stateDir` 与随机环回端口 `http://127.0.0.1:<port>` 启动
    `SessionRegistry` + `EmbedSessionManager` + `DaemonHttpServer`。
  - 特权父会话 `builtin://console`，其 `ConsoleGrant.permissions` 包含
    `["observe", "close-session", "embed-session"]`。
  - 代表性子目标 App：多文件 Open MCP
    App（`open-note`，`supportsOpenSave: true`）、独立 `exec` MCP
    App（无 Open 保存概念）、无多文件资产目录的内联 HTML MCP App、`web-app-sdk`
    独立 Web App、无 UI 的 Headless CLI App，以及未绑定默认 Open
    App 的普通 Artifact Bundle。
  - 前端与 SDK 单测使用 jsdom / happy-dom，搭配可控
    `MessageEvent`、`ResizeObserver`、`SecurityPolicyViolationEvent`
    与 Vitest 假时钟（`vi.useFakeTimers()`）。

## 实现测试（自动化）

- **Daemon 嵌入会话管理与 Attach-or-Spawn（`EmbedSessionManager` /
  `SessionRegistry`）**
  - **入口规范化与 Attach-or-Spawn 解析**
    - [TC-E01：边界入参规范化函数与默认配置展开](./cases/TC-E01.md)
    - [TC-E02：特权父会话按 sessionId 直接 Attach 运行中 open/exec 会话与纯 HTTP(S) 句柄返回](./cases/TC-E02.md)
    - [TC-E03：按 kind="target" 自动 Spawn 临时子 Session 与 reuseKey 复用](./cases/TC-E03.md)
    - [TC-E04：newSession=true 独立 Spawn 与默认并发 inFlightOpenByKey 合并](./cases/TC-E04.md)
    - [TC-E05：跨类型目标分派（EMBED_NO_APP_BOUND、EMBED_NO_UI 与 web-app 句柄）](./cases/TC-E05.md)
  - **生命周期、外部升级与回收策略**
    - [TC-E06：embeddedViewports 阻止空闲回收与 Attach 卸载绝不终止原会话](./cases/TC-E06.md)
    - [TC-E07：临时 Spawn 干净子 Session 宽限期回收与宽限期内瞬时复用](./cases/TC-E07.md)
    - [TC-E08：父会话关闭或崩溃时临时子 Session 立即零宽限回收](./cases/TC-E08.md)
    - [TC-E09：外部客户端附着触发临时子 Session 永久升级为 managed](./cases/TC-E09.md)
    - [TC-E10：Open 临时子 Session 脏编辑关闭保护与非 Open/exec 会话直接干净关闭](./cases/TC-E10.md)
  - **权限隔离、环路与嵌套深度防护**
    - [TC-E11：Layer 2 "ipab.embed/v1" KernelChannel 能力门禁与普通容器 App 最小权限约束](./cases/TC-E11.md)
    - [TC-E12：跨父会话盗用他人 embedId 一律拒绝并返回 EMBED_FORBIDDEN](./cases/TC-E12.md)
    - [TC-E13：直接自嵌套、Console 自递归、间接环路、最大深度与复合会话子树高度拦截](./cases/TC-E13.md)
    - [TC-E14：单父会话 maxEmbedsPerParent 配额与全局 maxSessions 容量上限约束](./cases/TC-E14.md)
    - [TC-E15：readOnly=true 附着在 Daemon RPC 层拦截写工具并保持原会话可写态不变](./cases/TC-E15.md)
- **Daemon 静态资产 CSP 与无 Chrome 嵌入壳（Surface A & Surface B）**
  - **静态资产精确 `frame-src` 门禁**
    - [TC-E16：/ui/r/<cid>/ 静态资产精确 frame-src 按需放行、深度限制与缓存头切换](./cases/TC-E16.md)
    - [TC-E17：未注册或已回收资产 CID 404 拒绝与既有路径收紧 CSP 基线零回归](./cases/TC-E17.md)
  - **Surface B 无 Chrome 嵌入端点与单作用域 Token**
    - [TC-E18：GET /ui/sessions/:id/embed 无 Chrome 壳、强安全响应头与 replaceState 剥离](./cases/TC-E18.md)
    - [TC-E19：Surface B 单作用域 embedToken 严格路径隔离与即时吊销关闭 SSE](./cases/TC-E19.md)
    - [TC-E20：/embed/events SSE Last-Event-ID 断线补齐与 /embed 路由二次深度环路校验](./cases/TC-E20.md)
- **MCP Apps SDK 嵌入式宿主桥接（`@ipab/mcp-apps-sdk`）**
  - **控制参数投影、尺寸防震荡与局部故障隔离**
    - [TC-E21：createEmbeddedSessionHostBridge 来源校验、ui/initialize 注入与浅 diff 推送](./cases/TC-E21.md)
    - [TC-E22：auto-height 合法性校验、裁剪、死区防抖不震荡与 fixed 模式锁定高度](./cases/TC-E22.md)
    - [TC-E23：子 iframe JSON-RPC 经 embed_rpc 转发回传与 embed_events 外部状态实时同步](./cases/TC-E23.md)
    - [TC-E24：纯 HTTP(S) 挂载降级状态机（CSP 违规、加载超时、握手超时与局部故障隔离）](./cases/TC-E24.md)
    - [TC-E25：既有单文件 EmbeddedView @deprecated 标注及零回归与 web-app-sdk 零回归](./cases/TC-E25.md)
- **System Console 宿主端口与前端嵌入式渲染面板（`bundles/system-console`）**
  - **Console 后端工具与前端双落点集成**
    - [TC-E26：Console 服务端 4 个 console_embed_* App-Only 工具注册与 HostPort 委托](./cases/TC-E26.md)
    - [TC-E27：Active Sessions 详情抽屉嵌入渲染、Open 快照派生徽章与代际号防串台](./cases/TC-E27.md)
    - [TC-E28：Files / Bundles 详情面板 Attach-or-Spawn 嵌入与 Open 脏编辑关闭确认](./cases/TC-E28.md)
    - [TC-E29：受限宿主降级卡片清晰引导与子 App 崩溃/故障局部隔离](./cases/TC-E29.md)

## 部署测试（端到端／手工）

- **Daemon Web UI 真实浏览器端到端验证**
  - **Active Session 附着与多视口同步**
    - [E2E-01：真实浏览器附着外部 Active Session、多视口实时同步与卸载保活](./cases/E2E-01.md)
  - **按 Bundle 自动 Spawn / 复用与回收**
    - [E2E-02：Files 面板按 Bundle TID 自动 Spawn 多文件 App、复用命中与干净自动回收](./cases/E2E-02.md)
  - **控制参数适配、防自嵌套与脏编辑保护**
    - [E2E-03：主题与视口控制参数适配、Console 防自嵌套拦截与 Open 脏编辑关闭保护](./cases/E2E-03.md)
- **受限外部 MCP Host 降级与仓库全量门禁**
  - **受限宿主降级引导**
    - [E2E-04：阻断 127.0.0.1 HTTP iframe 的受限外部 MCP Host 降级卡片与 Web UI 引导](./cases/E2E-04.md)
  - **仓库全量质量门禁**
    - [E2E-05：仓库完整 pnpm check 全量质量门禁与零回归验证](./cases/E2E-05.md)

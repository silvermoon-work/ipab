# 需求规格：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 协作关系：与高密度声明式卡片预览元数据 Idea
> `2026121401209187`（`artifact-card-preview`）正交互补，两者可并行推进并在「卡片双击展开完整 App」处轻量衔接。

## 问题背景

在 IPAB 中，当容器型或管理型 App（App A，例如 System
Console、通用容器 App）需要在自身界面内呈现另一个 App（App B）或某个 Artifact
Bundle 的完整交互视图时，曾考虑过扩展单文件 `srcdoc`
`EmbeddedView`（`2026121202149c3f`），由 App A 读取并动态放行 App
B 的多文件静态前端资产。

进一步审视后，该路径存在根本性的抽象错位：

1. **职责越界**：App A 不应该去持有、理解或代理 App
   B 的内部前端目录结构与静态资产；
2. **能力残缺与重复建设**：多文件 App 往往不仅包含前端静态资源，还依赖自身后端工具、解码逻辑、保存生命周期与标准 MCP
   Apps 协议；在 `EmbeddedView` 上再造一套 `/ui/r/`
   动态授权与撤销链路，会与主 App 已经成熟的 `/ui/r/<assetsBundleCid>/`
   静态托管重复建设；
3. **与 MCP Host 渲染模型割裂**：在外部 MCP Host 中渲染一个 MCP
   App 卡片，本质上就是运行目标 App Session，并以受控 `<iframe>`
   呈现其 UI、传入区域尺寸与展示控制参数。App A 嵌入 App
   B 应当采用完全同构的模型。

典型场景：用户在 System Console 中浏览到某个 Artifact
Bundle 并选择打开查看，或从 Active
Sessions 列表中选中一个正在运行的 Session，应当由 Daemon 复用已有 Session 或主动 Spawn 对应 App
Bundle 成为运行中的 Session，再将其以无重复外层 Chrome 的受控 `<iframe>`
嵌入到 Console 面板中渲染。

## 目标与预期结果

1. **统一的 Attach-or-Spawn 嵌入入口**：
   - 支持直接 Attach 到指定的运行中 Active Session；
   - 支持按目标 Artifact Bundle（CID 或 Swarm
     URI）自动查找可复用 Session；若无匹配 Session，则按 TID 注册绑定（或显式
     `appCid`）主动 Spawn 新的 App Session 并返回可嵌入句柄。
2. **无重复 Chrome 的嵌入式 Session 视图（Embed Mode）**：
   - Daemon 为运行中的 Session 提供面向嵌入场景的视图端点/模式（隐藏独立浏览器标签页的外层顶栏与会话 Chrome），完整复用主 App 已有的
     `/ui/r/<assetsBundleCid>/` 多文件前端资产托管与多视口实时同步（SSE /
     long-poll）。
3. **极简控制参数适配**：
   - 父容器仅需向嵌入的 App
     B 传递必要的适配控制参数（如渲染区域尺寸/自适应高度策略、`displayMode`、主题、可选只读态等），由嵌入壳桥接为标准 MCP
     Apps `hostContext` 与 `ui/size-changed` / `ready` / `error` 通信，无需 App
     B 为嵌入态重写业务协议。
4. **清晰的生命周期、权限与安全边界**：
   - **生命周期区分**：Attach 到已有外部 Session 时，卸载或切换嵌入式 iframe 仅 detach 当前 viewport，不终止原 Session；由父 App 临时 Spawn 且无其他外部客户端附着的子 Session，支持随父面板卸载或父 Session 关闭自动清理回收。
   - **权限分层**：特权系统 App（如 System Console）可查看全局 Active
     Sessions 并按需打开任意目标；普通容器型 App 遵循最小权限原则，仅可针对自身有权限访问的目标请求嵌入子 Session，不可列举或接管无关全局 Session。
   - **安全与防套娃**：保持受控 `frame-ancestors`、作用域绑定 token、无
     `allow-same-origin`
     隔离基线，并强制检测循环嵌套与限制最大嵌套深度（默认禁止递归套娃）。
   - **受限宿主降级**：在禁止 `127.0.0.1` iframe 的外部 MCP
     Host 环境中可明确识别并引导用户在 Daemon Web UI 中打开。
5. **首个真实消费端落地**：
   - System Console 率先接入，支持在面板内直接嵌入查看已有 Active
     Session，以及点击 Bundle 列表条目自动复用或 Spawn 对应 App 并嵌入渲染。

## 范围与非目标

### 本次范围

- Daemon 嵌入式 Session 视图模式（无 Chrome 壳、作用域鉴权、受控
  `frame-ancestors`、父子控制参数桥接）；
- Daemon /
  SessionRegistry 层的嵌入式 viewport 附着语义、子 Session 归属与清理策略、环路与嵌套深度防护；
- System Console 宿主端口扩展（Attach /
  Spawn 嵌入能力）与前端嵌入式渲染面板落地；
- 面向通用容器 App 的最小权限嵌入能力契约设计（与 Console 复用同一底层 Embed 视图协议，按权限分层开放）；
- 自动化集成测试与真实端到端验证。

### 明确非目标

- **不负责单屏数十至上百个 Artifact 的高密度内联展示**：高密度预览由独立 Idea
  `2026121401209187`（声明式卡片元数据，零 iframe）承接；本能力负责在用户展开/双击详情时提供完整的运行中 App 嵌入渲染。
- **不为旧单文件 `EmbeddedView` 叠加 `/ui/r/` 多文件动态授权**：既有
  `packages/mcp-apps-sdk` 单文件 `srcdoc` `EmbeddedView`
  保持向后兼容，不在此方向继续扩张复杂度。
- **不破坏既有安全隔离基线**：不为 App 视图增加
  `allow-same-origin`，不开放任意跨站
  `frame-ancestors *`，不把无作用域限制的全局 Session 控制权暴露给普通第三方 App。

## 验收标准

1. **Active Session 直接嵌入与同步**：在 System
   Console 中选择任一正在运行的 Active
   Session，可直接在面板内以无重复 Chrome 的嵌入式 iframe 渲染其 UI；外部修改该 Session 状态时嵌入视图实时同步；关闭/切换 Console 预览面板仅 detach 嵌入视口，原 Session 保持正常运行。
2. **按 Bundle 自动 Spawn / 复用并嵌入**：在 System
   Console 中点击尚未打开的 Artifact
   Bundle，Daemon 按 TID 绑定自动 Spawn 对应多文件 App
   Session 并嵌入渲染；再次打开同一目标时按复用规则附着；卸载/关闭父会话时无外部附着的临时子 Session 被正确清理。
3. **控制参数与区域适配**：父容器传入的尺寸/自适应高度策略、`displayMode`
   与主题能准确生效于子 App（通过标准 MCP Apps `hostContext` /
   `ui/size-changed`），子 App 崩溃或加载超时仅在局部面板报错，不影响父 App。
4. **权限隔离与防循环嵌套**：禁止 Session 嵌套自身（如 Console 嵌入 Console）及超出深度上限的递归嵌入；未获系统特权的普通 App 无法通过嵌入接口枚举或劫持其他无关 Active
   Sessions。
5. **受限宿主降级与质量门禁**：外部受限 MCP Host 阻断本地 HTTP
   iframe 时给出清晰的降级状态与 Open Web
   UI 引导；全部新增与既有自动化测试通过，仓库 `pnpm check` 绿色通过。

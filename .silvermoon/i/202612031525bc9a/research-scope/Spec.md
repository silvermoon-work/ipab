# 调研范围与事实核查：`@ipab/slides-app` 大 Deck 撞穿 `@ipab/web-app` RPC 限制

本文记录围绕 `requirements/Spec.md`
开展的代码调研事实、未决不确定点以及备选架构方案对比，作为进入 `technical-spec`
前的决策依据。

## 1. 核心代码事实核查

### 1.1 `@ipab/web-app` 传输协议与安全边界

1. **统一 JSON 硬上限（请求 / 响应 / 事件）**
   - `packages/web-app/src/protocol.ts`：`MAX_BYTES = 64 * 1024`（64 KiB
     UTF-8 字节），同时强制 `nodes <= 4096`、`depth <= 16`，并拒绝非 plain
     object/array、Symbol 键及原型污染键。
   - 作用路径覆盖全链路：
     - 所有 POST 请求体（`/session`、`/call`、`/poll`、`/cancel`、`/disconnect`，`packages/web-app/src/index.ts:367-378`）；
     - `defineWebAppMethod.invoke()`
       的输入解析与输出校验（`packages/web-app/src/index.ts:31-44`）；
     - 服务端 `reply()` 与 `/poll`
       长轮询事件批次（`packages/web-app/src/index.ts:156-159, 402-418, 450-463`）；
     - 浏览器端 `browser.ts`
       的请求参数校验（`packages/web-app/src/browser.ts:103-145`）。
2. **错误码掩盖**
   - 当 `defineWebAppMethod.invoke()` 或 `reply()` 触发
     `JSON byte limit exceeded` / `JSON limit exceeded` 时，`/call` 层的宽泛
     `catch` 将其统一折叠为
     `{ code: "MethodFailed", message: "MethodFailed" }`（`packages/web-app/src/index.ts:462-476`），客户端与用户无法区分业务异常与负载超限。
3. **静态资源与沙箱下载边界**
   - `/frame/*` 走流式 HTTP（`context.readFile()` 背压输出），不受 64 KiB
     RPC 限制（测试已验证 256,000 字节静态资源，`packages/web-app/test/server.test.ts:580-599`），`renderFrontend`
     仅替换 `/frame/index.html`（上限 8 MiB），但 `/frame/*` 只能读取
     `frontendRoot` 下的静态文件，无法直接读取动态打开的 Deck `session.bundle`
     资源。
   - `packages/web-app/src/host.ts:4` 中 iframe 沙箱为
     `sandbox="allow-scripts allow-forms"`（**不包含
     `allow-downloads`**），仅通过 `MessageChannel` 传递受 `json()`
     约束的 RPC 消息，不提供二进制/文件流通道。
4. **仓库内其他消费方**
   - 直接使用 `@ipab/web-app` 的包包括
     `bundles/weekly-draft-editor`、`bundles/open-note`、`bundles/slide-template-viewer`、`bundles/markdown-reader`、`bundles/swarm-explorer`、`bundles/bug-app`、`bundles/slides-app`，以及
     `packages/bundle-viewer`、`packages/open-sdk`、`templates/web-app`。
   - 现有 `packages/web-app/README.md`
     与单测（`test/protocol.test.ts`、`test/server.test.ts`）将 64
     KiB 视为默认 JSON RPC 契约；改动必须保证其他消费者无破坏性回归。

### 1.2 `@ipab/slides-app` 负载结构与渲染链路

1. **`getDeckState`
   存在显著重复与未消费字段**（`bundles/slides-app/src/web.ts:82-153`、`bundles/slides-app/src/frontend/main.ts:440-453`）：
   - `sectionsHtml`：包含完整渲染后的所有 `<section>` HTML 及全量内联 base64
     data
     URI 图片/SVG，是前端真正写入 DOM（`slidesContainer.innerHTML = state.sectionsHtml`）的数据源。
   - `slides[].html`：**完全冗余**。前端只读取 `slides[]` 中的
     `id`、`sectionId`、`sectionTitle`、`template`、`notes` 与长度，从未消费
     `slides[].html`，却导致整副 Deck HTML 与全部内联图片被序列化两次。
   - `templates`（含各模板完整 JSON
     Schema 与 example）：**完全未消费**。`frontend/main.ts`
     未使用该字段，却在每次 `getDeckState` 中全量下发。
   - `themeCss`、`templateStyles`、`sections`（含大纲/plan）、`description`/`plan`、`revision`/`title`/`reveal`
     为实际渲染与 Author View 所需字段。
2. **前端刷新采用 2 秒轮询 `getDeckState`**
   - `bundles/slides-app/src/frontend/main.ts:633-677` 每 2 秒轮询调用一次全量
     `getDeckState` 对比
     `revision`（并非事件推送），大 Deck 下全量轮询成本极高。
3. **资源读取与离线导出链路**
   - `bundles/slides-app/src/render.ts:119-188` 允许读取最大 4
     MiB 单资源并转为 base64 data URI；`readAsset`（`web.ts:165-180`）同时返回
     `base64` 与 `dataUri` 两份重复内容，且受 64 KiB RPC 限制。
   - `exportHtml`（`web.ts:208-218`）通过单次 RPC 返回完整独立 HTML（含所有样式、脚本与内联 base64 资源），前端在沙箱 iframe 内用
     `Blob` + `<a download>` 触发下载（`frontend/main.ts:575-599`）。

## 2. 备选方案对比

| 方案                               | 核心思路                                                                                                                                                                                                                                                                                                                                                                                                       | 优点                                                                                                           | 局限与风险                                                                                                                                                                        |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. 仅优化 `slides-app` 负载**    | 去掉 `slides[].html` 与 `templates`；拆分轻量 `revision` 轮询；按页/分块拉取 HTML 与资源；导出也拆 chunk 在前端拼接                                                                                                                                                                                                                                                                                            | 不改 `@ipab/web-app` 框架契约，影响面最小                                                                      | 1) 单页含多张图片或大图时单页 HTML 仍可能 > 64 KiB；2) 4 MiB 单资源与数 MiB `exportHtml` 走 JSON 分块实现复杂、序列化开销大；3) 仍无法解决 iframe 无 `allow-downloads` 的下载风险 |
| **B. 仅放宽 `@ipab/web-app` 上限** | 调大 `MAX_BYTES`（如 4 MiB/16 MiB）和节点上限                                                                                                                                                                                                                                                                                                                                                                  | 改动最少、短期立即可用                                                                                         | 1) 不消除 `slides-app` 双倍序列化与每 2 秒全量轮询浪费；2) 全局放宽请求/响应/事件上限会扩大内存与 DoS 风险面；3) 仍需处理导出下载在沙箱下的兼容性                                 |
| **C. 组合方案（推荐）**            | 1) `slides-app` 彻底瘦身去重（移除 `slides[].html` 和未消费 `templates`，`readAsset` 去重，拆分轻量状态/revision 检查或按需拉取）；<br>2) `@ipab/web-app` 保留保守的请求与普通 RPC 默认限制，并区分可诊断错误码（如 `RequestTooLarge` / `ResponseTooLarge`）；<br>3) 为大响应/文件下载与动态资源提供受控能力（如显式 opt-in 更大响应上限 / 会话绑定的只读资源与导出下载通道），并实测/修复 iframe 导出下载体验 | 从根源消除浪费，同时彻底覆盖大 Deck 渲染、大图资源与多 MiB 独立 HTML 导出；兼容所有现有 `@ipab/web-app` 消费者 | 涉及 `packages/web-app` 与 `bundles/slides-app` 两个包，需在 `technical-spec` 中明确安全边界与 API 形态                                                                           |

## 3. 待确认与进一步核实的要点

在进入 `technical-spec` 前，需明确以下决策与实测项：

1. **方案选型**：是否采纳 **方案 C（组合方案）**？
2. **`@ipab/web-app` 扩展形态取舍**（方案 C 内部细节）：
   - **选项 C1（轻量扩展）**：将请求与响应上限分离（请求保持 64
     KiB，允许 method 显式声明更大的 `maxResponseBytes`
     或提供受控的大响应上限，同时保留 `4096`
     节点检查避免深层/巨型对象树攻击），配合 `slides-app` 去重、分离轻量
     `getDeckRevision`/元数据轮询与资源引用优化。
   - **选项 C2（完整资源/下载通道）**：在 C1 基础上，进一步为 `@ipab/web-app`
     增加会话绑定的只读动态资源/文件下载 HTTP 通道（类似 `/frame/*`
     流式输出，不经过 JSON 编码），让 `slides-app` 的图片资源与 `exportHtml`
     走原生流式传输与下载。
3. **沙箱下载实测**：`packages/web-app/src/host.ts` 中 iframe 缺少
   `allow-downloads`，需在真实浏览器中实测 `exportHtml` 的 `<a download>`
   是否被拦截，决定是在 `host.ts` 增加受控下载支持（如 host 代为触发或评估
   `allow-downloads`）还是采用服务端下载响应。
4. **目标 Deck 实测基线**：在技术规格阶段对
   `ipab://shazhou-fleet/documents/silvermoon-sharing-deck`
   实测各字段精确 UTF-8 字节大小（`sectionsHtml`、`slides[].html`、`templates`、`themeCss`、`templateStyles`、`exportHtml`），作为回归测试与预算上限的定量依据。

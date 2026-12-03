# 需求规格：修复 `@ipab/slides-app` 打开较大 Deck 时触发 RPC 64 KB 上限导致白屏

## 1. 问题背景与已定位根因

### 问题现象

使用 `@ipab/slides-app` 通过 `ipab open`
打开稍具规模的正式 Deck（例如包含 21 页幻灯片与 12 张 SVG 的
`ipab://shazhou-fleet/documents/silvermoon-sharing-deck`）时，Web 前端在初始化调用
`getDeckState` 时触发 `MethodFailed`
错误，导致页面白屏无法加载。同时，`exportHtml`（导出独立 HTML）及较大静态资源读取也面临相同的 RPC 负载超限风险。

### 已定位根因

1. **`@ipab/web-app` RPC 字节硬上限与通用错误掩盖**
   - `packages/web-app/src/protocol.ts`
     中对单次 RPC 请求/响应的 JSON 字节数设置了 `MAX_BYTES = 64 * 1024`（64
     KB）硬上限（同时存在 `4096` 节点数与 `16` 层嵌套深度限制）。
   - 超限时服务端在 `packages/web-app/src/index.ts` 中捕获异常并返回通用的
     `{ code: "MethodFailed", message: "MethodFailed" }`，隐藏了真实的超限原因。
2. **`@ipab/slides-app` 的 `getDeckState` 负载过大且存在重复序列化**
   - `bundles/slides-app/src/web.ts` 的 `getDeckState`
     将以下全部内容一次性塞进单次 RPC 响应：
     - 全部幻灯片的 `sectionsHtml`（含全量内联 base64 data URI 图片/SVG）；
     - `slides[]` 数组中再次**重复**携带全部幻灯片的
       `html`（导致所有内联资源与 DOM 被序列化两遍）；
     - 全部模板的完整 JSON Schema 与 example、主题与模板样式，以及全部
       `sections` / `plan`。
   - 21 页 + 12 张约 2 KB SVG 的 Deck 响应体轻松超过 120 KB，直接撞穿 64
     KB 上限。
3. **`exportHtml` 与大资源加载面临同类风险**
   - `exportHtml`
     通过单次 RPC 返回完整的独立 HTML 字符串（内联全部幻灯片、样式与 base64 资源），大 Deck 导出同样会超过 64
     KB 上限。
   - `readAsset` 通过 RPC 返回 base64/data
     URI，面对单张较大图片或矢量资源时亦可能触发限制。

## 2. 预期目标

1. **大 Deck 稳定加载与完整渲染**
   - `@ipab/slides-app`
     能够稳定打开包含大量幻灯片与内联资源（SVG/PNG/JPEG 等）的正式 Deck（包括但不限于 21 页 +
     12 张 SVG 的
     `ipab://shazhou-fleet/documents/silvermoon-sharing-deck`），不再因单次 RPC 负载超限触发
     `MethodFailed` 白屏。
2. **核心视图与导出功能在大 Deck 下均正常工作**
   - **演示主视图**：所有幻灯片与图片/SVG 正常渲染与切换；
   - **Author View**：作者视图（大纲、讲稿备注 Notes、当前页同步、变更后刷新
     `deckUpdated`）正常工作；
   - **Overview**：总览视图正常打开、预览与跳转；
   - **Export HTML**：大 Deck 下能够正常导出完整、可离线打开的独立 HTML 文件；
   - 现有 `checkpoint`、`finish` 等会话控制能力保持正常。
3. **负载结构与传输机制的综合评估与治理**（具体设计方案在调研与技术规格阶段最终确定）
   - **`slides-app` 侧优化**：评估并消除 `getDeckState` 中 `sectionsHtml` 与
     `slides[].html`
     的重复传输；评估拆分元数据/模板信息、按需分页加载幻灯片或按需加载/流式提供图片与导出文件等方案，从源头降低单次 RPC 体积。
   - **`@ipab/web-app` 侧评估**：评估是否需要调整/扩展 `@ipab/web-app`
     的传输机制（例如合理扩展或支持大响应/二进制文件流/下载通道，或改进超限时的错误诊断信息），在保持沙箱安全边界与防滥用约束的同时满足富媒体 Web
     App（如 `slides-app`）的真实传输需求。
4. **新版发布与 Swarm 注册**
   - 完成修复与充分验证后，重新构建并注册新版 `@ipab/slides-app` 到
     `shazhou-fleet`，确保通过 `ipab open` 打开目标 Deck 实际生效。

## 3. 范围边界与非目标

### 范围内

- `bundles/slides-app`：前后端通信协议、Deck 状态负载结构、资源加载与
  `exportHtml` 导出机制及配套测试。
- `packages/web-app`（按调研结论决定是否修改）：RPC 负载上限、传输/文件流扩展机制或错误可观测性改进及配套测试。
- 发布交付：构建新版 `@ipab/slides-app` 并重新注册至 `shazhou-fleet`。

### 非目标

- 不修改 Deck 文档存储格式或破坏现有 `slides-spec` 契约兼容性。
- 不对其他无关 `@ipab/web-app` 应用引入破坏性 API 变更。
- 不进行与本问题无关的 UI 视觉改版或 Reveal.js 引擎替换。

## 4. 验收标准

1. **自动化验证通过**
   - 新增/补充覆盖大 Deck（超过原 64 KB 限制的多页多资源场景）的自动化测试，覆盖
     `getDeckState`（或替代加载链路）、资源加载与 `exportHtml`。
   - 受影响包及仓库要求的
     `typecheck`、`lint`、`format-check`、单元测试与构建全部通过。
2. **目标 Deck 端到端实测通过**
   - 使用修复后的 `@ipab/slides-app` 打开
     `ipab://shazhou-fleet/documents/silvermoon-sharing-deck`：
     - 页面正常打开，无 `MethodFailed` 白屏；
     - 全部 21 页幻灯片及 12 张 SVG 资源正常渲染；
     - **Author View** 正常切换、大纲导航与讲稿 Notes 显示正确；
     - **Overview** 总览模式正常进入、展示与跳转；
     - **Export HTML**
       成功导出完整独立 HTML 文件，且导出文件可离线在浏览器中正常展示。
3. **Swarm 注册完成**
   - 新版 `@ipab/slides-app` 已重新注册到 `shazhou-fleet`，并通过
     `shazhou-fleet` 验证打开目标 Deck 正常。

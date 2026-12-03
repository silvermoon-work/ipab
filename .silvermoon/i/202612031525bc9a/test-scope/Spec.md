# 测试范围：流式资源/下载通道 + RPC 分级上限 + `@ipab/slides-app` 大 Deck 修复

本文界定本 Idea 必须覆盖的测试场景、安全边界、回归风险及验收基线；具体用例清单与断言细节将在
`test-spec` 阶段细化。

## 1. 测试覆盖矩阵

### 1.1 `@ipab/web-app`（`packages/web-app`）

1. **协议分级预算与明确错误码（`protocol.ts` / `index.ts` / `browser.ts`）**
   - 默认预算回归：未配置 `maxResponseBytes`/`maxResponseNodes`
     的方法与请求体仍严格受限于 `64 KiB` / `4096` 节点 / `16` 深度。
   - 显式 opt-in 响应放宽：配置 `maxResponseBytes`（如 `2 MiB` / `8 MiB`）与
     `maxResponseNodes` 的方法可正常返回超过 `64 KiB` 的响应，且浏览器端
     `connectWebApp` 可正常接收不中断连接。
   - 定义期封顶校验：超过 `8 MiB` 或 `65536` 节点、非正整数的配置在
     `defineWebAppMethod` 时立即拒绝。
   - 明确错误码区分：
     - 方法响应超过其允许上限时返回
       `{ code: "ResponseTooLarge", message: "ResponseTooLarge" }`，并调用
       `onDiagnostic` 记录；
     - 请求参数超限时返回 `RequestTooLarge`（或在 HTTP body 层返回 400）；
     - 业务异常继续返回 `MethodFailed`，取消继续返回
       `Cancelled`，不泄露内部异常堆栈。
2. **流式资源通道 `GET /resources/<path>`**
   - 未提供 `readResource` 时返回 `404`，不影响现有 web-app。
   - 提供 `readResource` 时支持
     `ReadableStream<Uint8Array>`（含大块多 chunk 背压流式输出，如 `> 256 KiB`
     图片/媒体）、`Uint8Array`、`string` 三种返回形态；返回 `null`/`undefined`
     时返回 `404`。
   - 支持带 query string（如 `?rev=3`）的请求并仅以 decoded `pathname` 调用
     `readResource`。
   - 支持包含空格与 UTF-8 字符的合法相对路径，同时严格拦截路径穿越（`..`、`.`、绝对路径、反斜杠
     `\`、NUL 与控制字符）并返回 `400`/`403`。
   - 安全响应头验证：`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control`
     默认 `no-store`，非法 `contentType`（含 CR/LF）拒绝。
   - 附件下载头验证：提供 `filename` 时正确下发消毒后的
     `Content-Disposition: attachment; filename="..."`。
   - `/frame/*` CSP 验证：`media-src` 允许 `${origin} blob:`，`img-src` 保持
     `${origin} data: blob:`。
   - 断连取消验证：客户端中止读取流时，上游 `AbortSignal` 被触发并执行 reader
     `cancel()` 清理。
3. **Host 辅助受控下载（`host.ts` / `browser.ts`）**
   - `connection.download("/resources/export.html")`
     向 Host 发送受控下载消息；非法路径（非 `/resources/`
     开头或含控制字符）被拒绝。
   - Host 页面脚本仅对合法 `/resources/` 路径触发同源
     `<a download>`，不放宽外部 URL。

### 1.2 `@ipab/open-sdk`（`packages/open-sdk`）

- `defineOpenApp` / `startOpenApp` 正确将 `web.readResource` 透传至
  `runWebApp`，可通过 `GET /resources/...` 读取资源，且不破坏现有无
  `readResource` 的 Open App。

### 1.3 `@ipab/slides-app`（`bundles/slides-app`）

1. **大 Deck 负载与去重验证**
   - 构造超过原 64 KiB 限制的模拟大 Deck（如 25 页 + 12 张 3 KiB
     SVG，总内联体积 > 120 KiB）：
     - `getDeckState` 正常返回，不再触发 `MethodFailed`；
     - `sectionsHtml` 中图片/SVG 使用 `/resources/bundle/...`
       URL 引用而非内联 base64 data URI；
     - `slides[]` 不再包含冗余 `html` 字段，响应不再包含未消费的 `templates`
       字段。
   - `getDeckRevision` 返回 `{ revision }`，并在 deck 变更后递增。
2. **资源流式直出与离线导出验证**
   - `readResource("bundle/<assetPath>")`
     对存在资源返回可读流与正确 MIME 类型（覆盖 SVG/PNG/JPEG/MP4 等），对缺失或不安全路径返回
     `null`/拒绝。
   - `readResource("export.html")` 返回自包含离线 HTML（含内联 base64 data
     URI、样式与导航脚本，不含 authoring plan）及 `filename`。
   - 兼容保留的 `exportHtml` 与 `readAsset` RPC 在大 Deck / 大单图（> 64
     KiB）下均可成功返回。
3. **前端行为与轮询验证（`frontend.test.ts`）**
   - 初始化渲染、Author View 切换/大纲导航/讲稿 Notes、Overview 切换均正常。
   - 轮询行为：周期性仅调用 `getDeckRevision`；`revision` 不变时不调用
     `getDeckState`；`revision` 变化时才调用 `getDeckState` 并同步 DOM。
   - Export HTML 按钮：存在 `connection.download` 时调用
     `connection.download("/resources/export.html")`，无 `download` 时平滑回退到
     `exportHtml` RPC。

### 1.4 仓库基线与端到端真实环境验证

1. **仓库门禁**：
   - `packages/web-app`、`packages/open-sdk`、`bundles/slides-app` 及受影响包的
     `typecheck`、`lint`、`format-check`、单元测试、覆盖率与构建全部通过。
   - 其他使用 `@ipab/web-app` 的包无回归。
2. **目标 Deck 真实端到端实测（发布注册后）**：
   - 构建并重新注册新版 `@ipab/slides-app` 至 `shazhou-fleet`。
   - 实测打开 `ipab://shazhou-fleet/documents/silvermoon-sharing-deck`：
     - 页面正常打开，无 `MethodFailed` 白屏；
     - 全部 21 页幻灯片与 12 张 SVG 正常加载与显示；
     - Author View（大纲、Notes、切页同步）正常；
     - Overview 总览模式正常；
     - Export
       HTML 成功下载完整离线 HTML，且独立打开后可离线正常浏览全部 21 页与 12 张 SVG。

## 2. 回归风险与重点关注项

- **其他 `@ipab/web-app` 消费方兼容性**：确保未传 `maxResponseBytes` 和
  `readResource` 时行为与 64 KiB 限制完全一致。
- **CSP 与 SVG 安全**：确保 `/resources/*` 返回的 SVG 既能被 `<img>`
  正常加载渲染，又在直接打开时因
  `Content-Security-Policy: default-src 'none'; sandbox` 无法执行脚本。
- **缓存失效**：当 Deck 内的资源被修改且 `revision`
  递增时，`/resources/bundle/...` 的 `?rev=<revision>` 查询参数与
  `Cache-Control: no-store` 确保浏览器立即加载新资源。

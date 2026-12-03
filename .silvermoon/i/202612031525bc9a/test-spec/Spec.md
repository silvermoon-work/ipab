# 测试规格：流式资源/下载通道 + RPC 分级上限 + `@ipab/slides-app` 大 Deck 修复

本规格基于已接受的 `test-scope/Spec.md` 与
`technical-spec/Spec.md`，定义全部可执行自动化用例与端到端实测用例。

## 1. `@ipab/web-app` 测试用例

### 1.1 `packages/web-app/test/protocol.test.ts`

- **TS-WA-01 默认限制向后兼容**：不传 `limits` 调用 `json()` 时，> 64
  KiB 字符串、> 4096 节点、> 16 深度均抛出 `PayloadLimitError`（且
  `instanceof Error`），分别对应 `kind: "bytes" | "nodes" | "depth"`。
- **TS-WA-02 自定义上限生效**：传入 `{ maxBytes: 256 * 1024, maxNodes: 8192 }`
  时，128 KiB 字符串和 5000 节点数组通过校验；超出自定义上限时抛出
  `PayloadLimitError`。

### 1.2 `packages/web-app/test/server.test.ts`

- **TS-WA-03 `defineWebAppMethod`
  封顶校验**：`maxResponseBytes <= 0`、`> 8 MiB`、非整数，或
  `maxResponseNodes <= 0`、`> 65536`、非整数时立即抛错。
- **TS-WA-04 显式 `maxResponseBytes` 放行大响应**：注册
  `maxResponseBytes: 256 * 1024` 的方法返回 120 KiB JSON 字符串，`/call` 返回
  `type: "result"` 且内容完整；未声明该选项的普通方法返回 70 KiB 时返回
  `{ code: "ResponseTooLarge", message: "ResponseTooLarge" }` 并触发
  `onDiagnostic`。
- **TS-WA-05 请求仍严格锁定 64 KiB 与错误码区分**：
  - 超过 64 KiB 的 `/call` HTTP 请求体返回 HTTP 400；
  - 合法封装内触发方法输入 `PayloadLimitError`（如 > 4096 节点或深度 > 16）返回
    `RequestTooLarge`；
  - 业务异常返回 `MethodFailed`，中止返回 `Cancelled`。
- **TS-WA-06 `GET /resources/<path>` 流式与安全契约**：
  - 未配置 `readResource` 时 `GET /resources/anything` 返回 404；
  - 配置 `readResource` 后：
    - 返回 `ReadableStream<Uint8Array>`（> 256 KiB 多 chunk）可完整流式读回；
    - 返回 `Uint8Array` / `string` 正常输出；
    - 返回 `null` / `undefined` 返回 404；
    - 带 `?rev=2` 查询参数时 `readResource` 收到的 `path` 不含 query string；
    - 含空格或 UTF-8 字符的合法路径正常解码；
    - 路径穿越（`..`、`.`、反斜杠、控制字符）返回 400；
    - 响应头包含
      `X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: no-store`；
    - 设置 `filename` 时下发消毒后的
      `Content-Disposition: attachment; filename="..."`；
    - 非法 `contentType`（含 `\r\n`）被拒绝；
    - 客户端断连时上游 `signal.aborted === true` 且 reader 被 cancel。
- **TS-WA-07 `/frame/*` CSP `media-src`**：验证 `/frame/index.html` 的 CSP 包含
  `media-src ${origin} blob:` 且 `img-src ${origin} data: blob:`。

### 1.3 `packages/web-app/test/browser.test.ts`（或既有浏览器端测试）

- **TS-WA-08 浏览器端接收大响应与受控下载**：
  - `connectWebApp` 通过 `MessagePort` 收到 > 64 KiB（如 120 KiB）的合法
    `result` 消息时正常 resolve，不关闭连接；
  - `connection.download("/resources/export.html")` 向 `MessagePort` 发送
    `{ type: "download", path: "/resources/export.html" }`；
  - `connection.download("https://evil.example/x")` 或含 `\r\n` / `..`
    路径被拒绝抛出错误。

## 2. `@ipab/open-sdk` 测试用例

- **TS-SDK-01 `readResource` 透传**：通过 `startOpenApp` 传入
  `web.readResource`，向返回的
  `descriptor.interfaces.web.url + "/resources/test.txt"` 发起 `GET`
  请求，验证返回 200 与预期内容及安全头。

## 3. `@ipab/slides-app` 测试用例

### 3.1 `bundles/slides-app/test/interfaces.test.ts`

- **TS-SL-01 `getDeckState` 去重瘦身与资源 URL 化**：
  - `getDeckState` 响应的 `sectionsHtml` 中图片/SVG 使用
    `/resources/bundle/assets/logo.svg?rev=0`（而非
    `data:image/svg+xml;base64,...`）；
  - `slides[]` 每项不含 `html` 属性；响应顶层不含 `templates` 属性；
  - `getDeckRevision` 返回 `{ revision: 0 }`，修改 deck 后返回
    `{ revision: 1 }`。
- **TS-SL-02 大 Deck（> 120 KiB）通过真实 `runWebApp` 全链路验证**：
  - 构造 25 页幻灯片 + 12 张各约 3 KiB SVG 的测试 Deck，通过真实 `@ipab/web-app`
    HTTP `/call` 与 `/resources/*` 端到端测试：
    - `getDeckState` 成功返回（不触发 `MethodFailed` / `ResponseTooLarge`）；
    - `GET /resources/bundle/assets/diagram-01.svg?rev=0`
      返回 200、`image/svg+xml` 与原始 SVG 字节；
    - `GET /resources/export.html`
      返回 200、`text/html; charset=utf-8`、`Content-Disposition: attachment; filename="..."`，且内容包含全部 25 页与全部 12 张内联 base64
      SVG（总大小 > 100 KiB）；
    - `exportHtml` RPC 与 `readAsset` RPC（针对 > 64 KiB 大资源）均成功返回。
- **TS-SL-03 `readResource` 边界与安全**：
  - 缺失资源返回 `null`（HTTP
    404）；路径穿越（`bundle/../secret.txt`）或未知前缀返回 `null`
    / 拒绝；音视频扩展名（`.mp4`/`.webm`/`.mp3`）返回正确 MIME 类型。

### 3.2 `bundles/slides-app/test/frontend.test.ts`

- **TS-SL-04 轻量轮询**：轮询周期内仅调用 `getDeckRevision`；`revision`
  不变时不调用 `getDeckState`；当 `getDeckRevision` 返回新 revision 时才调用
  `getDeckState` 并更新 DOM 与 Reveal。
- **TS-SL-05 流式导出下载与兼容回退**：
  - 当 `connection.download` 存在时，点击 Export HTML 按钮调用
    `connection.download("/resources/export.html")`（不调用 `exportHtml` RPC）；
  - 当 `connection.download` 缺失时，回退至 `exportHtml` RPC + Blob 下载。
- **TS-SL-06 Author View 与 Overview 回归**：无 `slides[].html` 与 `templates`
  的新 `getDeckState` 结构下，Author
  View（大纲、Notes、切页）与 Overview 全部正常。

## 4. 端到端实测用例（发布与部署阶段）

- **TS-E2E-01 目标 Deck 真机实测**：重新构建并注册新版 `@ipab/slides-app` 至
  `shazhou-fleet`，打开
  `ipab://shazhou-fleet/documents/silvermoon-sharing-deck`，逐项验证 21 页 +
  12 张 SVG 渲染、Author View、Overview、Export HTML 下载及导出文件离线打开。

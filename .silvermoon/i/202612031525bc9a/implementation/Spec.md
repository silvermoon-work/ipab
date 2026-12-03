# 实现交付物：流式资源/下载通道 + RPC 分级上限 + `@ipab/slides-app` 大 Deck 修复

## 1. 实现提交与核心改动

- **实现 Commit**：`3cad5d5eae08159a939438ce6aae5b47ba218c68`（`fix(web-app,slides-app): add streaming resources, host download, and slim deck state`）
- **核心改动清单**：
  1. **`packages/web-app`**
     - `src/protocol.ts`：新增
       `JsonLimits`、`PayloadLimitError`、`MAX_METHOD_RESPONSE_BYTES`（8
       MiB）、`MAX_METHOD_RESPONSE_NODES`（65536）、`hasControlChar` 与
       `safeResourceDownloadPath`，默认仍保持 64 KiB / 4096 节点 / 16 深度。
     - `src/index.ts`：
       - `defineWebAppMethod` 支持按方法显式 opt-in `maxResponseBytes` 与
         `maxResponseNodes`（带定义期封顶校验）；
       - `/call` 明确区分 `RequestTooLarge`、`ResponseTooLarge`（含
         `onDiagnostic` 诊断）、`Cancelled` 与 `MethodFailed`；
       - 新增 opt-in `readResource` 钩子与 `GET /resources/<path>`
         流式背压路由（支持
         `ReadableStream<Uint8Array>`、`Uint8Array`、`string`，query
         string 剥离、严格相对路径校验、`Content-Security-Policy: default-src 'none'; sandbox`、`X-Content-Type-Options: nosniff`、`Content-Disposition: attachment`
         消毒文件名、断连取消清理）；
       - `/frame/*` CSP 将 `media-src` 扩展为 `${origin} blob:`。
     - `src/host.ts`：在非沙箱顶级 Host 页面新增受控 `download`
       消息处理，对校验通过的 `/resources/...` 路径发起同源附件下载。
     - `src/browser.ts`：放行服务端已批准的大响应接收，新增
       `connection.download(resourcePath)`。
     - `README.md`：同步更新传输上限、错误码、`readResource` 与 `download`
       文档。
  2. **`packages/open-sdk`**
     - `src/declarations.ts`、`src/index.ts`：`OpenWebInterface` 与
       `OpenAppOptions.web` 透传 `readResource`。
  3. **`bundles/slides-app`**
     - `src/model.ts`：补充音频 MIME 类型（`mp3`、`ogg`、`wav`）。
     - `src/render.ts`：新增 `encodeBundleResourceUrl` 与
       `resolveDeckAssetUrls`，将 Web 渲染资源映射为
       `/resources/bundle/<encodedPath>?rev=<revision>`。
     - `src/web.ts`：
       - 新增 `readResource`（`bundle/*` 流式直出
         `session.bundle.readFile()`，`export.html`
         服务端按需内联全部资源并下发附件下载）；
       - `getDeckState` 改用 `resolveDeckAssetUrls`，移除冗余 `slides[].html`
         与未消费 `templates`，并配置 `maxResponseBytes: 2 MiB`；
       - 新增轻量 `getDeckRevision` RPC；
       - `exportHtml` 与 `readAsset` RPC 配置 `maxResponseBytes: 8 MiB`
         保持向后兼容。
     - `src/frontend/main.ts`：
       - 轮询改为先查 `getDeckRevision`，仅 `revision` 变化时拉取
         `getDeckState`；
       - `Export HTML` 优先调用 `connection.download("/resources/export.html")`
         走 Host 流式下载，缺失 `download` 时平滑回退 `exportHtml` RPC。

## 2. 新增与修改的测试用例

均包含在 commit `3cad5d5eae08159a939438ce6aae5b47ba218c68` 中：

- **`packages/web-app/test/protocol.test.ts`**（新增）：自定义响应上限、`PayloadLimitError`
  类型、封顶参数校验及 `safeResourceDownloadPath` 合法/非法路径测试。
- **`packages/web-app/test/browser.test.ts`**（新增）：接收 120
  KiB 大响应、`connection.download` 正常发送及非法路径/断连拒绝测试。
- **`packages/web-app/test/server.test.ts`**（修改 + 新增）：更新 `/frame/*` CSP
  `media-src` 断言；新增 per-method `maxResponseBytes` 与 `ResponseTooLarge`
  诊断测试、opt-in `/resources/*` 260
  KiB 多 chunk 流式输出、query 剥离、附件下载头、安全头与编码穿越拦截测试。
- **`packages/open-sdk/test/open.test.ts`**（新增）：`startOpenApp` 透传
  `web.readResource` 至 `/resources/*` 集成测试。
- **`bundles/slides-app/test/interfaces.test.ts`**（修改 + 新增）：更新
  `getDeckState` 断言为流式资源 URL 与去重结构并验证 `getDeckRevision` /
  `readResource`；新增通过真实 `@ipab/web-app` 运行 25 页 + 12 张 3.2 KiB SVG +
  80 KiB 单图大 Deck 的端到端集成测试（覆盖
  `getDeckState`、`/resources/bundle/*`、`/resources/export.html`、`exportHtml`
  RPC 与 `readAsset` RPC）。
- **`bundles/slides-app/test/frontend.test.ts`**（修改 + 新增）：适配去重后的
  `slides` 结构与 `getDeckRevision` 轮询；新增轻量轮询不重复调用 `getDeckState`
  及 Export HTML 优先调用 `connection.download("/resources/export.html")`
  的专项测试。

## 3. 本地验证结果（针对 commit `3cad5d5eae08159a939438ce6aae5b47ba218c68`）

- `pnpm --filter @ipab/web-app typecheck`：PASS
- `pnpm --filter @ipab/open-sdk typecheck`：PASS
- `pnpm --filter @ipab/slides-app typecheck`：PASS
- `pnpm --filter @ipab/web-app test-coverage`：PASS（5 files / 39 tests；Stmts
  96.69% / Branch 91.87% / Funcs 97.05% / Lines 97.82%）
- `pnpm --filter @ipab/open-sdk test-coverage`：PASS（6 files / 51 tests；Stmts
  98.64% / Branch 93.15% / Funcs 95.78% / Lines 99.04%）
- `pnpm --filter @ipab/slides-app test-coverage`：PASS（4 files / 18
  tests；Stmts 98.51% / Branch 93.93% / Funcs 97.88% / Lines 99.48%）
- `pnpm lint`：PASS
- `pnpm format-check`：PASS
- `pnpm --filter @ipab/slides-app build`：PASS（构建产物
  `bundles/slides-app/dist/app.car`，CID
  `bafybeieswyh7unuz5wv2jdzgjhu22ziyvbb3qsrgeucrqlf54y6u3gwm5y`，Entry
  validation: `validated`）

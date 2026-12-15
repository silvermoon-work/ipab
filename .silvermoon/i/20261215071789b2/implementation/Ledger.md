# 实现记录（Ledger）：Bundle Preview `thumbnail` + `snapshots` 演进

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。

## 实现内容（做了哪些东西）

1. **`381dd484` —
   `feat(bundle,preview-ui): add preview snapshots schema, Safe Static SVG validator, and shared renderer`**
   - **`@ipab/bundle`**：
     - 新增零依赖 Safe Static SVG 静态安全校验器
       `packages/bundle/src/svg-validator.ts`（强制 UTF-8、拒绝
       `<!DOCTYPE`/`<!ENTITY`/非法 PI、单 `<svg>`
       根、深度 ≤64、元素数 ≤10,000、严格元素白名单与脚本/SMIL/嵌入/外链黑名单、`on*`
       事件拒绝、仅允许 `#<id>` 片段 `href` 与 `url(#...)` CSS 引用）。
     - 扩展
       `packages/bundle/src/types.ts`、`preview-model.ts`、`bundle.ts`、`preview.ts`、`index.ts`、`data.ts`：新增可选
       `snapshots` 清单 Schema、上限（清单 32 KiB / 128 KiB，快照数 64 /
       128，光栅 1 MiB / 4 MiB，SVG 512 KiB / 2
       MiB）、`readBundleCardPreview(s)` 元数据浅读零字节隔离及
       `SNAPSHOTS_INVALID` 优雅降级、按需单条浅读 API
       `readBundleSnapshot(rootCid, snapshotId, options)`。
     - 更新协议文档 `wiki/artifact-bundle.md`。
   - **`@ipab/bundle-preview-ui`（新增公共组件包）**：
     - 创建独立轻量工作区包
       `packages/bundle-preview-ui/`（零运行时依赖、ESM + 类型导出、`publint --strict`
       通过）。
     - 实现标准 Custom Element `<ipab-bundle-snapshots>`（Shadow DOM +
       `--ipab-snapshot-*` CSS 变量主题，强制仅用
       `<img loading="lazy" decoding="async">` 渲染，支持 `gallery` / `single` /
       `strip` 三模式、按需 `resolveSnapshotSrc`、`thumbnail`
       回退、`missingPolicy` 与单条 `onerror` 重试）及 `./react` 子路径
       `<BundleSnapshotsView />`（可选 `react >=18` peerDependency）。
     - 在 `bundles/system-console/package.json` 与 `pnpm-lock.yaml` 中链接
       `@ipab/bundle-preview-ui`。
2. **`0269b48b` —
   `feat(bundle-builder,open-sdk): support snapshotFiles in preview builder and Open SDK patch`**
   - **`@ipab/bundle-builder`**：扩展
     `BundleCardPreviewInput`、`encodePreviewManifest` 与
     `withBundleCardPreview`（`packages/bundle-builder/src/preview.ts`、`README.md`），支持
     `snapshotFiles` 校验写入及校验原始 `tree` 中已有快照文件。
   - **`@ipab/open-sdk`**：扩展 `CardPreviewPatchInput` 与
     `createCardPreviewPatch`（`packages/open-sdk/src/preview.ts`），支持原子生成包含预览清单、`thumbnail`
     与多条 `snapshotFiles` 的冻结 `OpenFilePatch`。
3. **`f3bd6daf` —
   `feat(cli,system-console): serve preview snapshots with SVG CSP and integrate FileInspector switcher`**
   - **`@ipab/cli`**：
     - `apps/cli/src/daemon-preview-assets.ts`、`daemon-browser-host.ts`、`daemon.ts`、`daemon-api.ts`：新增
       `/ui/preview/snapshot/<bundleCid>/<snapshotId>` 路由与
       `handlePreviewSnapshotRequest`（loopback Host 校验、CID 与
       `isValidSnapshotId` 校验、`PreviewThumbnailRegistry`
       作用域鉴权、SVG 响应头含
       `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`、`nosniff`、`ETag`/`304`
       与 `400`/`403`/`404`/`413`/`422`/`503` 错误映射）。
     - `apps/cli/src/authoring.ts`：扩展 `deriveProtectedPreviewPaths` 保护全部
       `snapshots[*].path`。
     - `apps/cli/src/system-console.ts`、`system-console-fs.ts`：投影
       `cardPreview.snapshots` 元数据与快照 URL（零字节读取）。
   - **`bundles/system-console`**：
     - `bundles/system-console/src/shared/FileInspector.tsx`、`model.ts`、`src/web/style.css`：接入
       `<BundleSnapshotsView mode="gallery" />`
       实现多页/多视图 SVG 与光栅切换及存量 `thumbnail` 回退；`ArtifactCard.tsx`
       保持严格仅读 `thumbnail`。

## 测试用例变更记录

- 新增：
  - `packages/bundle/test/svg-validator.test.ts`（`TC-02`：Safe Static
    SVG 正例与各类脚本/实体/外链/CSS/DoS 负例）
  - `packages/bundle-preview-ui/test/snapshots-view.test.ts`、`packages/bundle-preview-ui/test/react-wrapper.test.tsx`（`TC-07`：Web
    Component 与 React 包装三模式、懒加载、严格 `<img>`、回退与重试，15 个用例）
- 修改：
  - `packages/bundle/test/preview.test.ts`（`TC-01`、`TC-03`：`snapshots`
    Schema 正反例、向后兼容、`strict`/`graceful` 降级、零快照块读取计数断言与
    `readBundleSnapshot`）
  - `packages/bundle-builder/test/preview.test.ts`（`TC-04.1`、`TC-04.2`：`withBundleCardPreview`
    `snapshotFiles` 正反例）
  - `packages/open-sdk/test/preview.test.ts`（`TC-04.3`、`TC-04.4`：`createCardPreviewPatch`
    `snapshotFiles` 正反例）
  - `apps/cli/test/card-preview.test.ts`（`TC-05`、`TC-06`：Daemon
    `/ui/preview/snapshot/<cid>/<id>` 鉴权/响应头/`304`/错误码、`authoring`
    路径保护、`system-console-fs` 投影）
  - `bundles/system-console/test/card-preview.test.tsx`（`TC-08`：`ArtifactCard`
    列表隔离与 `FileInspector` 多快照切换及回退）
- 删除：无
- 提交 commit：`381dd484`、`0269b48b`、`f3bd6daf`

## 验证记录（验了哪些东西）

- `pnpm --filter @ipab/bundle test-coverage`：**PASS**（9 文件，217/217 通过；Stmts
  94.39%, Branch 90.96%, Funcs 96.77%, Lines
  94.71%）；`publint --strict`：**PASS**
- `pnpm --filter @ipab/bundle-preview-ui test-coverage`：**PASS**（2 文件，15/15 通过；Stmts
  98.91%, Branch 90.62%, Funcs 100%, Lines
  99.77%）；`publint --strict`：**PASS**
- `pnpm --filter @ipab/bundle-builder test-coverage`：**PASS**（2 文件，47/47 通过；Stmts
  97.44%, Branch 91.37%, Funcs 98.63%, Lines 97.66%）
- `pnpm --filter @ipab/open-sdk test-coverage`：**PASS**（13 文件，124/124 通过；Stmts
  95.04%, Branch 90.98%, Funcs 96.15%, Lines 95.5%）
- `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/card-preview.test.ts`：**PASS**（16/16 通过）
- `pnpm --filter @ipab/system-console test`：**PASS**（5 文件，94/94 通过）
- 仓库根全量门禁 `pnpm check`（涵盖全仓
  `format-check`、`build`、`check-static`、`lint`、`test-ci`）：**PASS**（40/40 任务全部通过，exit
  code `0`）

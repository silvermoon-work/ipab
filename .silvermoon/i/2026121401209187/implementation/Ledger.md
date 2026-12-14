# 实现记录（Ledger）：Artifact Bundle 声明式卡片预览元数据

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 本台账记录 `implementation`
> 阶段实际交付的代码、文档、测试用例变更及本地全量校验通过事实。

## 实现内容（做了哪些东西）

1. **`@ipab/bundle` 声明式卡片预览核心协议与文档**（commit `9977ae1d`）：
   - `packages/bundle/src/types.ts`、`parsing.ts`、`bundle.ts`、`preview-model.ts`（新增）、`preview.ts`（新增）、`index.ts`、`data.ts`：
     - 在 `.bundle.yaml` 增加可选 `preview?: string` 字段并纳入
       `[entry, type, preview?, ".bundle.yaml", ".bundle-ignore"]`
       互斥冲突校验；严格遵守**显式引用原则**（不导出任何隐式默认文件名常量，未声明
       `manifest.preview` 时绝不探测或加载根目录 `.bundle-preview.yaml`）；
     - 实现对齐 Open Graph / Twitter Cards /
       oEmbed 的预览元数据校验（`title`/`description`/`layout`/`thumbnail` 含
       `alt`/`width`/`height` 成对约束，严格拒绝未知键如 `caption` 与 `null`）；
     - 实现纯 TS 静态光栅缩略图安全边界（MIME 白名单
       `image/png`、`image/jpeg`、`image/webp`、`image/avif`，排除 SVG/GIF/HTML/动画 AVIF
       `avis`，文件头魔数与扩展名双一致校验，路径防穿越与禁隐藏点段、允许复用合法图片类
       `manifest.entry`，默认限制 `.bundle-preview.yaml` ≤ 16 KiB、缩略图 ≤ 512
       KiB）；
     - 实现免子进程浅层读取 `readBundleCardPreview`（跳过 `manifest.entry`
       解析，支持 `graceful` 11 类精确 `degradedReason` 与 `strict`
       模式）、批量去重并发 `readBundleCardPreviews`、严格单图读取
       `readBundleThumbnail`，以及非 shallow
       `openBundle`/`validateContentBundle` 的 fail-closed 严格校验；
   - `wiki/artifact-bundle.md`：文档化可选 `preview`
     字段、显式引用原则、预览字段模型、安全边界与 TID 不变量。
2. **`@ipab/bundle-builder` 显式路径构建辅助**（commit `3fcb76d8`）：
   - `packages/bundle-builder/src/preview.ts`（新增）、`index.ts`、`README.md`：新增
     `encodePreviewManifest` 与要求显式 `previewPath` 的
     `withBundleCardPreview`，同步更新 `.bundle.yaml` 的 `preview` 引用并在
     `encodeBundleCar` 期自动执行严格校验。
3. **`@ipab/app-sdk` 与 `@ipab/open-sdk` 保存期预览补丁与受控
   `previewPath`**（commits `75b238a1`、`c4ca5fa9`）：
   - `packages/app-sdk/src/types.ts`：`IpabOpenSessionExtension.deriveBundle`
     增加可选 `previewPath?: string`；
   - `packages/open-sdk/src/preview.ts`（新增）、`declarations.ts`、`session.ts`、`host.ts`、`index.ts`、`editor/index.ts`：新增显式
     `previewPath` 的 `createCardPreviewPatch`、`OpenSavePatch` 与
     `isOpenSavePatch`；参数化 `BundleCodec<Model, SaveResult = OpenFilePatch>`
     保持下游 100% 源码兼容；继续严禁 Codec 直接改写 `.bundle.yaml` 与
     `manifest.type`。
4. **System Console 声明式卡片网格视图与并行 Idea 解耦衔接**（commit
   `f9775d25`）：
   - `bundles/system-console/src/shared/model.ts`、`ArtifactCard.tsx`（新增）、`FileExplorerView.tsx`、`FileInspector.tsx`、`ConsoleApp.tsx`、`src/web/style.css`：
     - 新增纯声明式 `<ArtifactCard>`（`large`/`compact` 版式、零 `<iframe>`、零
       `dangerouslySetInnerHTML`、严格消费接口显式 `thumbnail.url`、原生懒加载
       `<img>` + `onError` 优雅回退）；
     - 在 `FileExplorerView` 新增「列表 / 卡片」视图切换，并暴露可选回调
       `onOpenEmbeddedBundle?: (entry: ConsoleFsEntry) => void` 与并行 Idea
       `20261214012076fc` 零耦合衔接；
     - 在 `FileInspector` 顶部展示静态缩略图与温和 `degradedReason` 提示。
5. **CLI 构建保护、Daemon 只读缩略图端点、批量查询、缓存与 System Console
   FS**（commits `3f8b8591`、`f92fafc3`、`abff71f6`）：
   - `apps/cli/src/authoring.ts`：在 `selectedTree` 与 `buildBundle` 中保护
     `manifest.preview` 及所引用的 `thumbnail.path` 不被 `.bundle-ignore`
     误过滤或被 `--output`（含 `--replace`）覆盖；
   - `apps/cli/src/space.ts`、`context.ts`、`ipc.ts`：`deriveBundle`
     严禁直接覆盖 `.bundle.yaml`/`manifest.type`，并支持 Host 受控写入
     `options.previewPath` 后经 `openBundle` + `schemaKey`（TID）全量复验；
   - `apps/cli/src/daemon-preview-assets.ts`（新增）：实现
     `PreviewThumbnailRegistry`（按会话作用域授权与退出回收）、`BundleCardPreviewCache`（LRU
     512 不可变 CID 缓存，不缓存瞬时缺块错误）与
     `GET|HEAD|OPTIONS /ui/preview/thumbnail/<bundleCid>`（无路径参数、Loopback
     Host 校验、魔数与白名单复验、`nosniff`/`default-src 'none'; sandbox`/`immutable`/`304`/`no-store`
     错误头）；
   - `apps/cli/src/daemon-static-assets.ts`：`buildStaticAssetCsp` 仅在
     `img-src` 精准放行
     `${origin}/ui/preview/thumbnail/`（`Host: localhost:<port>` 同时放行
     `127.0.0.1:<port>` 缩略图前缀），其余指令零放宽；
   - `apps/cli/src/daemon.ts`、`daemon-browser-host.ts`、`daemon-session-registry.ts`、`cli-daemon.ts`、`swarm.ts`、`daemon-api.ts`：挂载缩略图端点（保持冷路径零静态
     `@ipab/bundle` 导入）、新增
     `POST /v1/bundles/card-previews`（单次 ≤100 条）、丰富 MCP
     `fs_stat`/`fs_get` 的可选 `cardPreview`、支持 Remote Hub `hub-cache`
     预览与缩略图解析；
   - `apps/cli/src/system-console.ts`、`system-console-fs.ts`：`ConsoleFsEntry`
     内联 `cardPreview` 并注册会话缩略图授权；迭代提交 `a75d68fa` 移除了
     `readBundleHiddenInternalPaths` 与 `hiddenInternalPaths` 过滤逻辑，使进入
     Bundle 内部目录（`isInsideBundle`）时透明展示
     `.bundle.yaml`、`manifest.type`、`manifest.preview`
     等全部真实内部文件，不再为过滤隐藏文件额外读取 `.bundle.yaml`。

## 测试用例变更记录

- **新增**：
  - `packages/bundle/test/preview.test.ts`：覆盖
    `TC-C01`–`TC-C13`（存量兼容与 TID 不变性、显式 `preview`
    校验与冲突、显式引用不变量、字段与回退、PNG/JPEG/WebP/AVIF 魔数与复用
    `entry`、路径穿越/点段拒绝、SVG/GIF/HTML/avis/多态伪装拒绝、16 KiB / 512
    KiB 上限、`readBundleCardPreview` 跳过 `entry` 与 11 类
    `degradedReason`、`readBundleCardPreviews`
    60+ 批量去重与并发隔离、非 shallow `openBundle` 严格校验）。
  - `packages/bundle-builder/test/preview.test.ts`：覆盖
    `TC-C14`（`encodePreviewManifest`、`withBundleCardPreview` 显式路径同步更新
    `.bundle.yaml`、`encodeBundleCar` 成功与违规 fail-closed）。
  - `packages/open-sdk/test/preview.test.ts`：覆盖
    `TC-C16`、`TC-C17`（未适配存量 App 保留预览、`createCardPreviewPatch`
    更新已有预览、`OpenSavePatch` 显式 `previewPath` 首次附带预览及安全拒绝）。
  - `apps/cli/test/card-preview.test.ts`：覆盖 `TC-C15`–`TC-C22`（`authoring`
    ignore/output 保护、`deriveBundle` 双场景与防改
    `.bundle.yaml`、`/ui/preview/thumbnail/<bundleCid>`
    全状态码与安全头/304/Host/作用域回收、`buildStaticAssetCsp`、`POST /v1/bundles/card-previews` +
    `hub-cache`、MCP
    `fs_stat`/`fs_get`、`BundleCardPreviewCache`、`system-console-fs` 内联
    `cardPreview` 与动态控制文件隐藏）。
  - `bundles/system-console/test/card-preview.test.tsx`：覆盖
    `TC-C23`、`TC-C24`（列表/卡片切换、43 条目零 `<iframe>`
    渲染、显式 URL 不变量、`onError` 回退与 URL 变化重置、`FileInspector`
    缩略图与降级提示、双击/回车 `onOpenEmbeddedBundle` 衔接与无回调回退）。
- **修改**：
  - `packages/app-sdk/test/legacy-adapter.test.ts`：补充 `deriveBundle`
    `previewPath` 参数透传验证。
  - `packages/open-sdk/test/host.test.ts`：补充 `createHostStorage`
    `previewPath` 透传与缺省保持 `{}` 验证。
  - `apps/cli/test/daemon-static-assets.test.ts`：更新并补充 `img-src` 放行
    `/ui/preview/thumbnail/`（含 `127.0.0.1` 与
    `localhost`）且其他 CSP 指令不变的断言。
  - `apps/cli/test/card-preview.test.ts`、`apps/cli/test/system-console-fs.test.ts`、`apps/cli/test/system-console.test.ts`（commit
    `a75d68fa`）：更新 `TC-C22` 及 `listV7ConsoleFs`/`fsLs` 内部目录断言，验证
    `isInsideBundle` 时透明展示
    `.bundle.yaml`、`manifest.type`、`manifest.preview` 及未引用
    `.bundle-preview.yaml`
    等全部真实内部文件，同时普通目录浏览仍按单卡片渲染且不隐式加载未引用文件。
- **删除**：无。
- **提交 commits**：`9977ae1d`、`3fcb76d8`、`f9775d25`、`75b238a1`、`3f8b8591`、`8b123f7b`（merge
  `origin/main`）、`c4ca5fa9`、`f92fafc3`、`abff71f6`、`a75d68fa`（Bundle 内部文件透明展示迭代）。

## 验证记录（验了哪些东西）

以下均为包含全部实现提交（至 `abff71f6`）后的真实本地命令与通过结果：

1. **分包覆盖率验证（全部满足 4 项 ≥ 90% 阈值）**：
   - `pnpm --filter @ipab/bundle run test-coverage`：8 文件 / 209 tests PASS —
     Statements `96.54%`, Branches `93.46%`, Functions `96.83%`, Lines
     `96.89%`。
   - `pnpm --filter @ipab/bundle-builder run test-coverage`：2 文件 / 42 tests
     PASS — Statements `98.25%`, Branches `92.54%`, Functions `98.59%`, Lines
     `98.37%`。
   - `pnpm --filter @ipab/app-sdk run test-coverage`：4 文件 / 22 tests PASS —
     Statements `100%`, Branches `99.4%`, Functions `100%`, Lines `100%`。
   - `pnpm --filter @ipab/open-sdk run test-coverage`：13 文件 / 106 tests PASS
     — Statements `96.34%`, Branches `92.15%`, Functions `95.41%`, Lines
     `96.77%`。
   - `pnpm --filter @ipab/system-console run test-coverage`：4 文件 / 40 tests
     PASS — Statements `94.03%`, Branches `91.01%`, Functions `98.34%`, Lines
     `96.13%`。
2. **只读代码评审（`code-review` sub-agent）**：
   - 审阅全分支 diff，识别并修复 2 项问题（Remote Hub `hub-cache`
     缩略图/卡片解析缺失、`Host: localhost:<port>` 下 `img-src` 缺 `127.0.0.1`
     缩略图前缀），补齐对应单测（commits `f92fafc3`、`abff71f6`）。
3. **根仓全量门禁 `pnpm check`（含 `abff71f6`）**：
   - `format-check`（Prettier）：PASS；
   - `build`（19/19 packages，含
     `@ipab/cli`、`@ipab/system-console`、`@ipab/open-note`
     等内置 Bundle）：PASS；
   - `lint-package`（20/20，`publint --strict`）：PASS；
   - `typecheck`（31/31）：PASS；
   - `lint-workspace`（ESLint `--max-warnings=0`）：PASS（0 errors, 0
     warnings）；
   - `test-ci`（38/38 tasks，含 `@ipab/cli` 全部单测与 mock 测试及 `swarm-list`
     冷路径守卫）：PASS（退出码 0）。
4. **迭代提交 `a75d68fa` 后真实本地验证**：
   - 靶向单测
     `pnpm exec vitest run --root apps/cli --config "$(pwd)/vitest.config.ts" test/card-preview.test.ts test/system-console-fs.test.ts test/system-console.test.ts`：3/3 文件、58/58 用例 PASS（退出码 0）。
   - 根仓全量门禁 `pnpm check`（含
     `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）：38/38
     Turbo 任务 PASS，其中 `@ipab/cli:test-ci` 78 passed | 14 skipped（92
     files）、786 passed | 412 skipped（1198 tests），退出码 0。

# TC-C09：预览 YAML（16 KiB）与缩略图（0 B / 512 KiB）体积上限边界及自定义 `BundleLimits`

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 3、验收标准 4（强制单图字节上限与防炸弹）。
- **覆盖规格**：`technical-spec/Spec.md` 问题 3（3.3 体积上限纳入
  `BundleLimits`）、问题 5 错误映射表。
- **目标模块**：`packages/bundle`（`bundleLimits`、`resolveBundleLimits`、`openBundle`、`readBundleCardPreview`、`readBundleThumbnail`）。

## 前置条件与测试数据

1. **预览 YAML 体积边界样本**：
   - 恰好 `16_384` B（16 KiB）的合法预览 YAML（合法注释/填充文本在长度约束内）；
   - `16_385` B（16 KiB + 1 B）的超限预览 YAML；
   - `32_768` B（32 KiB）的合法预览 YAML（用于自定义 `previewManifestBytes`
     测试）。
2. **缩略图体积边界样本**：
   - `0` B 空文件 `preview/empty.png`；
   - 恰好 `524_288` B（512 KiB）的合法 PNG（合法 PNG 头部 + 填充字节）；
   - `524_289` B（512 KiB + 1 B）的超限 PNG；
   - `1_048_576` B（1 MiB）的合法 PNG（用于自定义 `previewThumbnailBytes`
     测试）。

## 操作步骤

1. 断言默认 `bundleLimits.previewManifestBytes === 16_384` 与
   `bundleLimits.previewThumbnailBytes === 524_288`。
2. 校验 `resolveBundleLimits` 对自定义上限的合法与非法边界：
   - 合法：`{ previewManifestBytes: 65_536, previewThumbnailBytes: 2 * 1024 * 1024 }`；
   - 非法：`{ previewManifestBytes: 65_537 }`（> 64
     KiB）、`{ previewThumbnailBytes: 2 * 1024 * 1024 + 1 }`（> 2
     MiB）、`{ previewManifestBytes: 0 }`、`{ previewThumbnailBytes: -1 }`、`{ previewThumbnailBytes: Number.NaN }`。
3. 使用默认上限，依次对 16 KiB / 16 KiB+1 预览 YAML、0 B / 512 KiB / 512
   KiB+1 缩略图 Bundle 运行 `openBundle`（非 shallow）、`readBundleThumbnail` 与
   `readBundleCardPreview(..., { mode: "graceful" })`。
4. 使用自定义上限
   `{ previewManifestBytes: 65_536, previewThumbnailBytes: 2 * 1024 * 1024 }`
   对 32 KiB 预览 YAML 与 1 MiB 缩略图 Bundle 运行 `readBundleCardPreview` 与
   `readBundleThumbnail`。

## 预期结果

1. 默认 `bundleLimits` 精确匹配 `16_384` 与 `524_288`。
2. `resolveBundleLimits` 放行 ≤ 64 KiB 的 `previewManifestBytes` 与 ≤ 2 MiB 的
   `previewThumbnailBytes`；超最大允许上限、≤ 0 或非整数值均抛出
   `ContentBundleError`（`error.code === "OPTIONS_INVALID"`）。
3. 默认上限下：
   - 恰好 `16_384` B 预览 YAML 与恰好 `524_288` B PNG **均通过**；
   - `16_385` B 预览 YAML：严格模式抛
     `ContentBundleError("LIMIT_EXCEEDED")`，`graceful` 模式回退 `.bundle.yaml`
     且 `degradedReason === "PREVIEW_MANIFEST_TOO_LARGE"`；
   - `0` B 缩略图：严格模式抛
     `ContentBundleError("CONTENT_INVALID")`，`graceful` 模式保留文本且
     `thumbnail === null`、`degradedReason === "THUMBNAIL_EMPTY"`；
   - `524_289` B 缩略图：严格模式抛
     `ContentBundleError("LIMIT_EXCEEDED")`，`graceful` 模式保留文本且
     `thumbnail === null`、`degradedReason === "THUMBNAIL_TOO_LARGE"`。
4. 传入合法自定义上限时，32 KiB 预览 YAML 与 1
   MiB 合法 PNG 均正常通过校验并返回预期结果。

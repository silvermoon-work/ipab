# TC-C06：合法静态光栅缩略图（PNG/JPEG/WebP/AVIF）双一致校验与复用图片类 `manifest.entry`

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 1、目标 3、验收标准 2。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 3（3.1 安全静态图片 MIME 白名单、3.2 第 4 条允许复用 `manifest.entry`）。
- **目标模块**：`packages/bundle`（`detectSafeThumbnailMime`、`validateBundleThumbnailPath`、`readBundleCardPreview`、`readBundleThumbnail`）。

## 前置条件与测试数据

1. 4 份确定性最小合法静态图像字节：
   - `preview/cover.png`（魔数 `89 50 4E 47 0D 0A 1A 0A`）及大写后缀变体
     `preview/COVER.PNG`；
   - `preview/photo.jpg` 与 `preview/photo.jpeg`（魔数 `FF D8 FF`，总长 ≥ 4
     B）；
   - `preview/card.webp`（字节 `0..3 = RIFF`，`8..11 = WEBP`）；
   - `preview/hero.avif`（字节 `4..7 = ftyp`，`major_brand` 或
     `compatible_brands` 含 `avif` 且不含 `avis`）。
2. **图片类 Artifact 复用 `manifest.entry` 样本**：
   - `.bundle.yaml`：`entry: "diagram.png"`, `type: ".bundle-type.yaml"`,
     `preview: ".bundle-preview.yaml"`；
   - `.bundle-type.yaml`：`contentType: "image/png"`；
   - `.bundle-preview.yaml`：`thumbnail: { path: "diagram.png", alt: "架构图" }`；
   - `diagram.png`：合法 1×1 PNG（单份存储，无重复图片文件）。

## 操作步骤

1. 对 4 种格式（含 `.JPG`/`.JPEG`/`.PNG` 大小写后缀变体）分别调用
   `detectSafeThumbnailMime(path, bytes)`，断言返回精确 MIME。
2. 分别将 4 种格式封装为合法 Bundle，调用
   `readBundleCardPreview(rootCid, { resolveCid })` 与
   `readBundleThumbnail(rootCid, { resolveCid })`。
3. 对「图片类 Artifact 复用 `manifest.entry`」样本依次调用
   `validateBundleThumbnailPath("diagram.png", manifest)`、`openBundle(rootCid, { resolveCid })`、`readBundleCardPreview`
   与 `readBundleThumbnail`。

## 预期结果

1. `detectSafeThumbnailMime` 对 5 种合法扩展名（`.png` / `.jpg` / `.jpeg` /
   `.webp` / `.avif`，大小写不敏感）均返回对应的
   `SafeThumbnailMimeType`（`image/png`、`image/jpeg`、`image/webp`、`image/avif`）。
2. 4 组 Bundle 的 `readBundleCardPreview` 均返回
   `source === "preview-file"`、`degradedReason === null`、`layout === "large"`，且
   `thumbnail.mimeType` 与 `thumbnail.bytes === bytes.byteLength`
   精确一致；`readBundleThumbnail` 返回的 `bytes` 与原始图像字节逐字节一致。
3. `validateBundleThumbnailPath("diagram.png", manifest)` 放行（允许
   `thumbnail.path === manifest.entry`）；`openBundle`、`readBundleCardPreview`、`readBundleThumbnail`
   均成功返回该 `diagram.png`，Bundle 内文件列表仅含一份
   `diagram.png`，无字节重复。

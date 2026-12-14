# TC-C08：非白名单格式（SVG/GIF/HTML/动画 AVIF）与扩展名/魔数伪装载荷拒绝

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 3、明确非目标（零自定义代码执行）、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md`
  核心设计不变量 2、问题 3（3.1 安全静态图片 MIME 白名单）、问题 5；`technical-spec/Supplemental.md`
  补充问题 12。
- **目标模块**：`packages/bundle`（`ALLOWED_THUMBNAIL_MIME_TYPES`、`detectSafeThumbnailMime`、`readBundleThumbnail`、`readBundleCardPreview`）。

## 前置条件与测试数据

准备以下反例文件（均在合法相对路径 `preview/...` 下）：

1. **非白名单扩展名 / MIME**：
   - `preview/icon.svg`：`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`；
   - `preview/anim.gif`：合法 `GIF89a` 文件头；
   - `preview/page.html`：`<!doctype html><script>alert(1)</script>`；
   - `preview/app.js`、`preview/doc.pdf`、`preview/fav.ico`、`preview/raw.bmp`、`preview/noext`（无扩展名）。
2. **扩展名白名单但魔数不匹配 / 多态伪装**：
   - `preview/fake-html.png`：扩展名 `.png`，内容为
     `<html><script>alert(1)</script></html>`；
   - `preview/fake-svg.png`：扩展名 `.png`，内容为 `<svg onload="alert(1)"/>`；
   - `preview/png-as-jpg.jpg`：扩展名
     `.jpg`，实际字节为合法 PNG（跨白名单错配）；
   - `preview/jpg-as-webp.webp`：扩展名 `.webp`，实际字节为合法 JPEG；
   - `preview/truncated.png`：仅含前 4 字节 `89 50 4E 47`（魔数不完整）；
   - `preview/truncated.jpg`：仅含 3 字节 `FF D8 FF`（总长 < 4）。
3. **动画 AVIF 排除**：
   - `preview/animated.avif`：ISOBMFF `ftyp` 盒包含 `avis` 品牌（含同时包含
     `avis` 与 `avif` 的兼容品牌列表）。

## 操作步骤

1. 校验 `ALLOWED_THUMBNAIL_MIME_TYPES` 精确集合仅包含
   `image/png`、`image/jpeg`、`image/webp`、`image/avif`，不含 `image/svg+xml`
   与 `image/gif`。
2. 逐条调用 `detectSafeThumbnailMime(path, bytes)` 验证拒绝逻辑。
3. 将每组代表性反例封装为 Bundle，分别执行：
   - `readBundleThumbnail(rootCid, { resolveCid })` 与
     `openBundle(rootCid, { resolveCid })`（严格模式）；
   - `readBundleCardPreview(rootCid, { resolveCid, mode: "graceful" })`（优雅降级模式）。

## 预期结果

1. `ALLOWED_THUMBNAIL_MIME_TYPES` 恰好只含 4 种白名单静态光栅 MIME。
2. 严格模式下，所有非白名单格式、多态伪装、跨格式后缀错配、截断头与动画 `avis`
   AVIF 均抛出 `ContentBundleError`，且 `error.code === "CONTENT_INVALID"`。
3. `graceful`
   模式下，文本字段保留，`thumbnail === null`，`layout === "compact"`，且
   `degradedReason` 精确区分：
   - 非白名单扩展名（`.svg`、`.gif`、`.html`、`.js`、`.pdf`、`.ico`、`.bmp`、无扩展名）→
     `"THUMBNAIL_MIME_UNSUPPORTED"`；
   - 白名单扩展名但魔数不符 / 伪装 HTML/SVG / 跨格式错配 / 截断头 / 动画 AVIF
     `avis` → `"THUMBNAIL_MAGIC_MISMATCH"`。

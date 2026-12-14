# TC-C14：`encodePreviewManifest`、`withBundleCardPreview` 与 `encodeBundleCar` 显式路径及打包期 fail-closed

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 4（构建与 App 生态友好）、验收标准 1、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md` 核心设计不变量 1、3、4，问题 7（7.1
  `@ipab/bundle-builder`）。
- **目标模块**：`packages/bundle-builder`（`encodePreviewManifest`、`withBundleCardPreview`、`encodeBundleCar`）。

## 前置条件与测试数据

1. 构造内存基线目录树 `baseTree`（`memoryTree`）：含合法 `.bundle.yaml`（无
   `preview`）、`.bundle-type.yaml`、`note.json`；先用
   `encodeBundleCar(baseTree)` 编码得到基线 `baseResult.schemaCid`（TID）。
2. 合法预览元数据 `validPreview`（含
   `title`、`description`、`layout: "large"`、`thumbnail: { path: "preview/cover.webp", alt: "封面", width: 1200, height: 630 }`）与合法 WebP 字节
   `webpBytes`。
3. 违规数据集合：
   - 缺 `previewPath` / 空字符串 / 非法路径（`"../bad.yaml"`、与 `entry`
     冲突）调用 `withBundleCardPreview`；
   - 含未知键（`caption`）或单边 `width` 的对象调用 `encodePreviewManifest`；
   - 含 `.svg` 缩略图、`.png` 伪装 HTML 或 `524_289` B 超限缩略图的目录树传入
     `encodeBundleCar`。

## 操作步骤

1. 调用
   `encodePreviewManifest(validPreview)`，检查返回字节为规范 UTF-8 单文档 YAML（LF 结尾，无
   `\r\n`），再用 `parseBundlePreview` 回读核对往返一致。
2. 对非法预览对象调用 `encodePreviewManifest`，验证前置拦截。
3. 分别以显式 `previewPath: ".bundle-preview.yaml"` 与自定义
   `previewPath: "meta/card.yaml"` 调用
   `withBundleCardPreview(baseTree, { previewPath, preview: validPreview, thumbnailBytes: webpBytes })`。
4. 验证原 `baseTree` 未被就地修改（不可变包装），且新树包含更新后的
   `.bundle.yaml`（完整保留原 `title`/`description`/`entry`/`type` 并新增
   `preview: <previewPath>`）、预览 YAML 文件与 `preview/cover.webp`。
5. 对新树调用 `encodeBundleCar(tree)` 产出 CAR，解码后用
   `openBundle`（非 shallow）与 `readBundleCardPreview` 验证。
6. 对缺 `previewPath` 的调用与 3 类违规缩略图目录树调用 `withBundleCardPreview`
   / `encodeBundleCar`。

## 预期结果

1. `encodePreviewManifest` 输出单文档 LF 结尾 UTF-8 YAML，经
   `parseBundlePreview` 往返完全等价；非法输入抛出
   `ContentBundleError("MANIFEST_INVALID")`。
2. `withBundleCardPreview` 不修改原始 `baseTree`，且要求显式合法
   `previewPath`（省略或非法时抛 `ContentBundleError`，不做隐式
   `.bundle-preview.yaml` 回退）。
3. 两种显式 `previewPath` 经 `encodeBundleCar` 均产出合法 CAR，重新 `openBundle`
   后 `bundle.manifest.preview === previewPath`、`bundle.preview` 匹配预期，且
   **`schemaCid`（TID）与基线 `baseResult.schemaCid` 100% 一致**。
4. 违规缩略图（`.svg`、魔数伪装 HTML、>512 KiB、路径穿越或引用缺失）在
   `encodeBundleCar` 阶段即 **fail-closed 中止**并抛出对应
   `ContentBundleError`（`CONTENT_INVALID` / `LIMIT_EXCEEDED` / `PATH_INVALID` /
   `REFERENCE_INVALID`），不产出损坏 CAR。

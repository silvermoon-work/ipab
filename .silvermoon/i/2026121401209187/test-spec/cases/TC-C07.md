# TC-C07：`validateBundleThumbnailPath` 路径穿越、绝对路径、隐藏点段与控制文件冲突拒绝

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 3、验收标准 4（防路径穿越、隐藏控制文件）。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 3（3.2 路径安全与隐藏控制文件约束）、问题 5 错误映射表。
- **目标模块**：`packages/bundle`（`validateBundleThumbnailPath`、`readBundleThumbnail`、`openBundle`）。

## 前置条件与测试数据

基础
`BundleManifest`：`{ title: "Doc", description: "", entry: "doc.json", type: "schemas/type.yaml", preview: "meta/card.yaml" }`。准备以下非法缩略图路径集合：

1. **路径穿越与特殊字符（`safePath` 拦截）**：
   - `"../secret.png"`、`"preview/../../etc/passwd"`、`"./cover.png"`；
   - `"/etc/passwd"`、`"preview/cover.png/"`、`""`、`"preview//cover.png"`；
   - `"preview\\cover.png"`、`"https://evil.example/cover.png"`、`"data:image/png;base64,iVBOR"`；
   - `"preview/a?b.png"`、`"preview/a#b.png"`、`"preview/a%2fb.png"`、`"preview/a\u0000b.png"`、超 1024 字符路径。
2. **隐藏点路径段**：
   - `".bundle.yaml"`、`".bundle-type.yaml"`、`".bundle-preview.yaml"`、`".bundle-ignore"`、`".env"`；
   - `"assets/.hidden.png"`、`".cache/cover.png"`、`"preview/.sub/cover.png"`。
3. **与 `manifest.type` / `manifest.preview`
   冲突（含大小写折叠与父子目录重叠）**：
   - `"schemas/type.yaml"`、`"SCHEMAS/TYPE.YAML"`、`"schemas"`、`"schemas/type.yaml/extra.png"`；
   - `"meta/card.yaml"`、`"META/CARD.YAML"`、`"meta"`、`"meta/card.yaml/extra.png"`。

## 操作步骤

1. 逐条调用
   `validateBundleThumbnailPath(badPath, manifest)`，断言抛出的异常类型与
   `error.code`。
2. 选取代表性非法路径（`"../escape.png"`、`"/abs/cover.png"`、`"assets/.hidden.png"`、`"meta/card.yaml"`）写入 Bundle 的预览文件，分别调用
   `openBundle`（非 shallow）与 `readBundleThumbnail` 验证严格拒绝，并调用
   `readBundleCardPreview(..., { mode: "graceful" })` 验证优雅降级。

## 预期结果

1. 上述全部 3 类非法路径调用 `validateBundleThumbnailPath` 时均抛出
   `ContentBundleError`，且 `error.code === "PATH_INVALID"`。
2. 写入 Bundle 后，`openBundle`（非 shallow）与 `readBundleThumbnail` 均抛出
   `ContentBundleError`，`error.code === "PATH_INVALID"`。
3. `readBundleCardPreview(..., { mode: "graceful" })`
   不抛异常，保留有效文本字段，输出
   `thumbnail === null`、`layout === "compact"`、`degradedReason === "THUMBNAIL_PATH_INVALID"`。

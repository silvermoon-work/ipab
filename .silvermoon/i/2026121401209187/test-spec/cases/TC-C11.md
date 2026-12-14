# TC-C11：`readBundleCardPreview`（`graceful`）11 类异常场景的优雅回退与精确 `degradedReason`

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 2、验收标准 3、验收标准 4（异常安全降级，永不崩溃）。
- **覆盖规格**：`technical-spec/Spec.md`
  核心设计不变量 4、问题 2（`CardPreviewDegradedReason`
  11 项联合类型）、问题 5 降级语义总表。
- **目标模块**：`packages/bundle`（`readBundleCardPreview`）。

## 前置条件与测试数据

在统一基础 `.bundle.yaml`（`title: "Base Title"`, `description: "Base Desc"`,
`preview: ".bundle-preview.yaml"`）之上，构造完整覆盖全部 **11 种**
`CardPreviewDegradedReason` 的独立测试夹具（后 7 项预览 YAML 均包含有效
`title: "Custom Title"`、`description: "Custom Desc"` 与 `layout: "large"`）：

1. `PREVIEW_MANIFEST_MISSING`：`manifest.preview` 指向的文件在目录中不存在。
2. `PREVIEW_MANIFEST_INVALID`：预览 YAML 含语法错误 / 未知键 / 仅填 `width` 缺
   `height`。
3. `PREVIEW_MANIFEST_TOO_LARGE`：预览 YAML 超过 16 KiB（`16_385` B）。
4. `PREVIEW_UNAVAILABLE`：`manifest.preview` 存在目录链接，但 `resolveCid`
   读取该文件块时抛出缺块/不可用错误。
5. `THUMBNAIL_PATH_INVALID`：`thumbnail.path` 为 `"../escape.png"` 或
   `"assets/.hidden.png"`。
6. `THUMBNAIL_MISSING`：`thumbnail.path` 为
   `"preview/missing.png"`（文件不存在）。
7. `THUMBNAIL_EMPTY`：`thumbnail.path` 指向 0 字节文件。
8. `THUMBNAIL_TOO_LARGE`：`thumbnail.path` 指向 `524_289` B 文件。
9. `THUMBNAIL_MIME_UNSUPPORTED`：`thumbnail.path` 为 `"preview/icon.svg"`。
10. `THUMBNAIL_MAGIC_MISMATCH`：`thumbnail.path` 为
    `"preview/cover.png"`，但字节为 `<html>...</html>`。
11. `THUMBNAIL_UNAVAILABLE`：`thumbnail.path` 存在目录链接，但 `resolveCid`
    读取缩略图块时抛出缺块/不可用错误。

## 操作步骤

1. 依次对上述 11 个夹具调用
   `readBundleCardPreview(rootCid, { resolveCid })`（默认 `mode: "graceful"`）。
2. 同时对每个夹具调用
   `readBundleCardPreview(rootCid, { resolveCid, mode: "strict" })`
   核对严格模式行为。

## 预期结果

1. **`graceful` 模式全部 11 项均正常返回（绝不抛错）**，且：
   - 前 4 项（预览文件本身异常）：回退 `.bundle.yaml`，满足
     `source === "manifest-fallback"`、`title === "Base Title"`、`description === "Base Desc"`、`layout === "compact"`、`thumbnail === null`，且
     `degradedReason` 分别精确等于
     `"PREVIEW_MANIFEST_MISSING"`、`"PREVIEW_MANIFEST_INVALID"`、`"PREVIEW_MANIFEST_TOO_LARGE"`、`"PREVIEW_UNAVAILABLE"`。
   - 后 7 项（缩略图异常）：**保留预览文件的有效文本**，满足
     `source === "preview-file"`、`title === "Custom Title"`、`description === "Custom Desc"`、`thumbnail === null`、`layout === "compact"`（因无有效缩略图降级或无图回退），且
     `degradedReason` 分别精确等于
     `"THUMBNAIL_PATH_INVALID"`、`"THUMBNAIL_MISSING"`、`"THUMBNAIL_EMPTY"`、`"THUMBNAIL_TOO_LARGE"`、`"THUMBNAIL_MIME_UNSUPPORTED"`、`"THUMBNAIL_MAGIC_MISMATCH"`、`"THUMBNAIL_UNAVAILABLE"`。
2. **`strict` 模式全部 11 项均 fail-closed 抛出
   `ContentBundleError`**，错误码严格匹配规格问题 5 映射表（`REFERENCE_INVALID`
   / `MANIFEST_INVALID` / `LIMIT_EXCEEDED` / `CONTENT_UNAVAILABLE` /
   `PATH_INVALID` / `CONTENT_INVALID`）。

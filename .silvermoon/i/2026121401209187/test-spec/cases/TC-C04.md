# TC-C04：`parseBundlePreview` 与 `normalizeBundlePreview` 字段模型、范围与严格未知键校验

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 1（对齐 Open Graph / Twitter Cards /
  oEmbed，避免冗余字段）、验收标准 1、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md` 问题 2（2.1–2.3）。
- **目标模块**：`packages/bundle`（`parseBundlePreview`、`normalizeBundlePreview`）。

## 前置条件与测试数据

1. **完整正例 YAML**：
   ```yaml
   title: Q2 产品里程碑计划
   description: 覆盖 M4 交付物、跨设备同步验证与发布窗口安排
   layout: large
   thumbnail:
     path: preview/cover.webp
     alt: Q2 里程碑甘特图缩略图
     width: 1200
     height: 630
   ```
2. **边界正例**：
   - 空对象 `{}`（全部字段均可选）；
   - `title` 长度恰好 200 字符、`description` 长度恰好 1000 字符（含空字符串
     `""`）、`thumbnail.alt` 长度恰好 256 字符；
   - `thumbnail.width: 1, thumbnail.height: 1` 与
     `thumbnail.width: 16384, thumbnail.height: 16384`；
   - `layout: "compact"` 与 `layout: "large"`；
   - `thumbnail` 仅含 `{ path: "cover.png" }`（省略 `alt`/`width`/`height`）。
3. **反例集合**：
   - 顶层未知键：`caption: "redundant"`、`type: "article"`、`site_name: "ipab"`；
   - `thumbnail`
     未知键：`{ path: "cover.png", url: "https://example.com/a.png" }`、`{ path: "cover.png", mimeType: "image/png" }`；
   - `null`
     值：`title: null`、`description: null`、`layout: null`、`thumbnail: null`、`thumbnail.alt: null`、`thumbnail.width: null`、`thumbnail.height: null`；
   - 长度与空白违规：`title: "   "`（trim 后为空）、`title`
     201 字符、`description` 1001 字符、`thumbnail.alt` 257 字符；
   - 枚举与数值违规：`layout: "summary"`、`layout: "grid"`；`width: 0`、`width: -10`、`width: 1.5`、`width: 16385`、`height: 16385`；
   - **`width` / `height` 成对约束违规**：仅提供 `width: 1200` 缺
     `height`；仅提供 `height: 630` 缺 `width`；
   - 缺失 `thumbnail.path`：`thumbnail: { alt: "x" }`；
   - YAML 结构违规：顶层为数组/标量、多文档 YAML（`---`）、语法损坏、无效 UTF-8 字节。

## 操作步骤

1. 对完整正例与全部边界正例分别调用 `parseBundlePreview(yamlBytes)` 与
   `normalizeBundlePreview(obj)`，断言归一化输出结构与类型。
2. 逐条对反例集合调用 `parseBundlePreview` /
   `normalizeBundlePreview`，断言抛出的 `ContentBundleError` 及其 `code`。

## 预期结果

1. 完整正例返回精确结构：
   `{ title: "Q2 产品里程碑计划", description: "覆盖 M4 交付物、跨设备同步验证与发布窗口安排", layout: "large", thumbnail: { path: "preview/cover.webp", alt: "Q2 里程碑甘特图缩略图", width: 1200, height: 630 } }`。
2. 仅含 `{ path: "cover.png" }` 的 `thumbnail` 归一化为
   `{ path: "cover.png", alt: "", width: null, height: null }`；空对象 `{}`
   合法通过；200/1000/256 字符与 `1..16384` 上下界均通过。
3. 所有未知键（含 `caption`）、`null` 值、空白/超长字符串、非法
   `layout`、越界或非整数宽高、**仅填 `width` 或仅填 `height`
   的不成对声明**、缺失 `thumbnail.path` 以及非法 YAML 结构均抛出
   `ContentBundleError`，且 `error.code === "MANIFEST_INVALID"`。

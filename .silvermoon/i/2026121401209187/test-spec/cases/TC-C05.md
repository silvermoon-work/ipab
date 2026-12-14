# TC-C05：预览元数据缺省字段的覆盖与回退优先级（`title`/`description`/`layout`/`alt`）

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 1、目标 2、验收标准 3。
- **覆盖规格**：`technical-spec/Spec.md` 问题 2（2.2 标准对齐映射表）。
- **目标模块**：`packages/bundle`（`readBundleCardPreview`）。

## 前置条件与测试数据

固定 `.bundle.yaml` 基础内容：`title: "Manifest Title"`,
`description: "Manifest Desc"`, `entry: "doc.json"`,
`type: ".bundle-type.yaml"`,
`preview: ".bundle-preview.yaml"`（另准备一份省略或空 `description` 的
`.bundle.yaml`），配合合法 1×1 PNG `preview/cover.png`，构造 5 组预览 YAML：

- **案例 1（全覆盖）**：`title: "Card Title"`, `description: "Card Desc"`,
  `layout: "compact"`,
  `thumbnail: { path: "preview/cover.png", alt: "Cover Alt", width: 800, height: 450 }`。
- **案例 2（省略 `title` 与 `description`，有有效缩略图，省略 `layout` 与
  `alt`）**：`thumbnail: { path: "preview/cover.png" }`。
- **案例 3（省略 `thumbnail` 与 `layout`，覆盖
  `title`）**：`title: "Text Only Card"`。
- **案例 4（空预览 YAML `{}`）**：无任何字段，且 `.bundle.yaml` 含
  `title`/`description`。
- **案例 5（显式空字符串
  `description: ""`）**：`description: ""`（验证显式空字符串与省略字段的区分或归一化行为符合规格：若预览显式声明
  `description: ""`，覆盖而非回退，且不会报错）。

## 操作步骤

1. 将上述 5 组夹具分别构建为内存 UnixFS Bundle。
2. 依次调用 `readBundleCardPreview(rootCid, { resolveCid })`。
3. 断言返回对象的
   `title`、`description`、`layout`、`thumbnail`、`thumbnail?.alt`、`source` 与
   `degradedReason`。

## 预期结果

1. 全部 5 组返回 `source === "preview-file"` 且 `degradedReason === null`。
2. **案例 1**：`title === "Card Title"`，`description === "Card Desc"`，`layout === "compact"`（尊重显式指定的 compact），`thumbnail.alt === "Cover Alt"`，`thumbnail.width === 800`，`thumbnail.height === 450`。
3. **案例 2**：`title === "Manifest Title"`（回退），`description === "Manifest Desc"`（回退），**有有效缩略图且省略
   `layout` 时解析为
   `layout === "large"`**，`thumbnail.alt === ""`，`thumbnail.width === null`，`thumbnail.height === null`。
4. **案例 3**：`title === "Text Only Card"`，`description === "Manifest Desc"`，**无缩略图且省略
   `layout` 时解析为 `layout === "compact"`**，`thumbnail === null`。
5. **案例 4**：`title === "Manifest Title"`，`description === "Manifest Desc"`，`layout === "compact"`，`thumbnail === null`。
6. **案例 5**：`description === ""`（显式空字符串生效，不抛错）；当
   `.bundle.yaml` 自身 `description` 为空且预览省略 `description`
   时，`description === ""`。

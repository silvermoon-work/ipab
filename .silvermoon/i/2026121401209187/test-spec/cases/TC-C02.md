# TC-C02：`.bundle.yaml` 显式 `preview` 字段规范化、非法值与路径冲突拒绝

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 1、验收标准 1、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md` 问题 1（1.3 `.bundle.yaml`
  校验与控制路径规则更新）、设计不变量 1。
- **目标模块**：`packages/bundle`（`parseBundleManifest` /
  `normalizeBundleManifest`）。

## 前置条件与测试数据

准备基础合法 `.bundle.yaml` 模板（`title: "Plan"`, `description: "Q2"`,
`entry: "plan.json"`, `type: ".bundle-type.yaml"`），以及以下变体：

- **正例**：
  - `preview: ".bundle-preview.yaml"`（默认命名惯例）；
  - `preview: "meta/card.yaml"`（自定义嵌套相对路径）。
- **类型/未知键反例**：
  - `preview: null`、`preview: 123`、`preview: true`、`preview: []`、`preview: {}`；
  - 顶层携带未定义键（如
    `card: ".bundle-preview.yaml"`、`thumbnail: "cover.png"`）。
- **非法路径反例**：
  - `preview: ""`、`preview: "   "`；
  - `preview: "../escape.yaml"`、`preview: "/etc/passwd"`、`preview: "meta\\card.yaml"`、`preview: "meta/a?b.yaml"`、`preview: "meta/\u0000card.yaml"`。
- **控制路径与互斥冲突反例**（含大小写折叠）：
  - `preview: ".bundle.yaml"`、`preview: ".BUNDLE.YAML"`；
  - `preview: ".bundle-ignore"`、`preview: ".Bundle-Ignore"`；
  - `preview: ".bundle-type.yaml"`（与 `type` 相等）或
    `preview: ".BUNDLE-TYPE.YAML"`；
  - `preview: "plan.json"`（与 `entry` 相等）；
  - 当 `entry: "docs/index.html"` 时，`preview: "docs"` 或
    `preview: "docs/index.html/sub.yaml"`（父子路径重叠）；
  - 当 `type: "schemas/type.yaml"` 时，`preview: "schemas"` 或
    `preview: "schemas/type.yaml/card.yaml"`。

## 操作步骤

1. 对两条正例调用 `parseBundleManifest(bytes)`，校验返回对象及
   `manifest.preview` 字段值。
2. 逐条对类型反例、未知键反例、非法路径反例与互斥冲突反例调用
   `parseBundleManifest(bytes)`，捕获抛出的异常并断言错误类型与 `error.code`。

## 预期结果

1. 两条正例均解析成功，分别返回 `manifest.preview === ".bundle-preview.yaml"` 与
   `manifest.preview === "meta/card.yaml"`，其余字段保持不变。
2. 所有类型反例（含 `preview: null`）与未知键反例均抛出 `ContentBundleError`，且
   `error.code === "MANIFEST_INVALID"`。
3. 所有非法路径反例均抛出 `ContentBundleError`，且
   `error.code === "PATH_INVALID"`。
4. 所有与 `.bundle.yaml`、`.bundle-ignore`、`entry`、`type`
   相等或存在父子重叠（含大小写折叠）的冲突反例均抛出
   `ContentBundleError`（`error.code` 为 `"MANIFEST_INVALID"` 或
   `"PATH_INVALID"`，按既有互斥冲突约定保持与 `entry`/`type` 冲突一致）。

# TC-C01：存量无 `preview` 字段的 `.bundle.yaml` 解析、校验与 TID 不变性

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 2、验收标准 1（存量兼容与 TID 不变）。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 1（1.1–1.3）、设计不变量 3；`technical-spec/Supplemental.md`
  补充问题 12。
- **目标模块**：`packages/bundle`（`parseBundleManifest`、`openBundle`、`validateContentBundle`）。

## 前置条件与测试数据

1. 存量合法 `.bundle.yaml` UTF-8 字节（仅含
   `title`、`description`、`entry`、`type`，不含 `preview` 键）：
   ```yaml
   title: Legacy Note
   description: Existing artifact without preview
   entry: note.json
   type: .bundle-type.yaml
   ```
2. 配套 `.bundle-type.yaml`（`contentType: application/json` + JSON
   Schema）与合法 `note.json`，通过 `encodeBundleCar` 编码并加载到内存块解析器
   `resolveCid`。
3. 仓库既有内置目录 `bundles/open-note/content` 与
   `bundles/open-note/content-v2` 作为回归对照样本，记录基线
   `schemaKey`（TID）与根 CID。

## 操作步骤

1. 调用 `parseBundleManifest(manifestBytes)` 解析上述存量 `.bundle.yaml`。
2. 断言返回对象的自有键集合（`Object.keys(manifest)`）及是否存在 `"preview"`
   属性（`Object.prototype.hasOwnProperty.call(manifest, "preview")`）。
3. 对存量 Bundle 调用
   `openBundle(rootCid, { resolveCid })`（默认非 shallow 模式）与
   `validateContentBundle(rootCid, { resolveCid })`。
4. 构造另一份 `.bundle-type.yaml` 完全一致但 `.bundle.yaml` 声明了合法
   `preview: .bundle-preview.yaml` 的新 Bundle，调用 `openBundle` 获取其
   `schemaKey` 与 `schema.cid.toString()`。
5. 对 `bundles/open-note/content` 与 `bundles/open-note/content-v2` 打包后运行
   `openBundle`，比对 `cid`、`schemaKey` 与既有基线。

## 预期结果

1. `parseBundleManifest` 成功返回
   `{ title: "Legacy Note", description: "Existing artifact without preview", entry: "note.json", type: ".bundle-type.yaml" }`，且**不包含**
   `preview` 自有属性（`hasOwnProperty("preview") === false`）。
2. `openBundle`（非 shallow）与 `validateContentBundle` 均成功通过，返回
   `bundle.preview === null`，`bundle.validation.status === "validated"`。
3. 存量无 `preview` Bundle 与带 `preview` Bundle 的 `bundle.schemaKey` 及
   `bundle.schema.cid.toString()` **100% 字节一致**（TID 不受 `.bundle.yaml` 的
   `preview` 字段影响）。
4. 内置样本 `bundles/open-note/content` 与 `bundles/open-note/content-v2`
   的根 CID 与 `schemaKey` 与改动前基线完全一致，无回归。

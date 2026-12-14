# TC-C03：显式引用原则——未声明 `manifest.preview` 时绝不隐式加载根目录 `.bundle-preview.yaml`

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 1、目标 2、验收标准 1、验收标准 3。
- **覆盖规格**：`technical-spec/Spec.md`
  核心设计不变量 1（显式引用原则）、问题 1（1.2）、问题 2（2.3 注释）。
- **目标模块**：`packages/bundle`（`readBundleCardPreview`、`readBundleThumbnail`、`openBundle`）。

## 前置条件与测试数据

1. 构造内存 Bundle（目录型 UnixFS），包含以下 5 个文件：
   - `.bundle.yaml`：`title: "Manifest Title"`, `description: "Manifest Desc"`,
     `entry: "note.json"`, `type: ".bundle-type.yaml"`（**刻意省略 `preview`
     字段**）；
   - `.bundle-type.yaml`：合法 JSON Schema 类型定义；
   - `note.json`：合法入口文件；
   - `.bundle-preview.yaml`（根目录存在但未被 `.bundle.yaml` 引用）：包含
     `title: "Shadow Preview Title"`, `description: "Should Not Load"`,
     `layout: large`, `thumbnail: { path: "cover.png" }`；
   - `cover.png`：合法 1×1 PNG 缩略图字节。
2. 另构造变体 B：同上，但 `.bundle-preview.yaml`
   内容为**损坏 YAML**（`":::invalid:::\n\t["`），用于验证协议层根本不读取该文件。
3. 包装 `resolveCid` 计数器，记录每次块解析访问的 CID 集合。

## 操作步骤

1. 对变体 A 调用 `readBundleCardPreview(rootCid, { resolveCid })`（默认
   `graceful` 模式）以及 `mode: "strict"` 模式。
2. 对变体 A 调用 `openBundle(rootCid, { resolveCid })`（非 shallow 模式）与
   `readBundleThumbnail(rootCid, { resolveCid })`。
3. 对变体 B（根目录存在损坏 `.bundle-preview.yaml` 且未在 `.bundle.yaml`
   引用）分别调用 `openBundle(rootCid, { resolveCid })` 与
   `readBundleCardPreview(rootCid, { resolveCid })`。
4. 检查 `@ipab/bundle` 模块导出键，核实不导出隐式默认预览文件名常量。

## 预期结果

1. 变体 A 的 `readBundleCardPreview`（`graceful` 与 `strict` 均一致）返回：
   - `source === "manifest-fallback"`；
   - `title === "Manifest Title"`（绝非 `"Shadow Preview Title"`）；
   - `description === "Manifest Desc"`；
   - `layout === "compact"`；
   - `thumbnail === null`；
   - `degradedReason === null`；
   - `resolveCid` 访问记录不包含 `.bundle-preview.yaml` 与 `cover.png`
     对应块 CID。
2. 变体 A 的 `openBundle` 成功返回
   `bundle.preview === null`；`readBundleThumbnail` 拒绝并抛出
   `ContentBundleError`（`error.code === "REFERENCE_INVALID"`，表示未声明缩略图）。
3. 变体 B 的 `openBundle` 与 `readBundleCardPreview`
   均**正常通过且无降级**（`bundle.preview === null`、`degradedReason === null`），证明未被引用的
   `.bundle-preview.yaml` 被视为普通不透明文件，既不隐式加载也不会引发校验失败。
4. `@ipab/bundle`
   顶层导出不包含任何默认预览文件名常量（严格遵守显式引用不变量）。

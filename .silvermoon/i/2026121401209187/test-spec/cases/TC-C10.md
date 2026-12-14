# TC-C10：`readBundleCardPreview`（`graceful`）跳过 `manifest.entry` 浅层读取与存量最小块预算

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 2、目标 3、验收标准 2、验收标准 3（免子进程、轻量浅层读取）。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 4（4.1）；`technical-spec/Supplemental.md`
  补充问题 8（8.1–8.2 最小块读取路径）。
- **目标模块**：`packages/bundle`（`readBundleCardPreview`）。

## 前置条件与测试数据

1. **存量无 `preview` Bundle**：
   - `.bundle.yaml`（无 `preview`）、`.bundle-type.yaml`（带 JSON
     Schema）、大体积或故意指向缺块/违背 Schema 的 `manifest.entry`（例如
     `entry: "payload.json"` 对应的块在 `resolveCid`
     中缺失或内容破坏，或包含一个数 MiB 的分片大文件）。
2. **带 `preview` 且带缩略图 Bundle**：
   - `.bundle.yaml` 声明 `preview: ".bundle-preview.yaml"`，缩略图
     `preview/cover.png`（1×1 PNG），同样将 `manifest.entry` 对应块从
     `resolveCid` 中移除（模拟仅同步元数据与缩略图块）。
3. **带观测计数器的
   `resolveCid`**：记录每次调用的 CID 与总读取块数（去重统计）。

## 操作步骤

1. 对存量无 `preview` Bundle 调用
   `readBundleCardPreview(rootCid, { resolveCid })`。
2. 检查 `resolveCid` 捕获的块读取记录，核对块数及是否读取了 `manifest.entry`。
3. 对带 `preview` + 缩略图（但 `manifest.entry` 块缺失）的 Bundle 调用
   `readBundleCardPreview(rootCid, { resolveCid })`。
4. 核对块读取记录及返回结果。

## 预期结果

1. 存量无 `preview` Bundle 成功返回
   `source === "manifest-fallback"`、`degradedReason === null`、`layout === "compact"`、`thumbnail === null`，且
   `schemaCid` 与 `contentType` 为 `.bundle-type.yaml` 计算的真实值。
2. 存量无 `preview` Bundle 仅触发 **3 次最小块读取**（UnixFS 根目录块 +
   `.bundle.yaml` + `manifest.type`），**绝不读取** `manifest.entry`
   块，也不做任何 `.bundle-preview.yaml` 目录探测。
3. 带 `preview` + 缩略图 Bundle 即使 `manifest.entry` 块完全缺失，仍成功返回
   `source === "preview-file"`、`degradedReason === null` 与完整 `thumbnail`
   元数据，仅读取根目录块 + `.bundle.yaml` + `manifest.type` +
   `manifest.preview` + 缩略图块（无 `entry` 读取或 JSON Schema 校验开销）。

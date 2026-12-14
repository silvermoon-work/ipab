# TC-C16：未适配预览的存量 App 执行 `OpenSession.save` 时 `deriveBundle` 完整保留既有预览与缩略图

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 2、目标 4、验收标准 1。
- **覆盖规格**：`technical-spec/Supplemental.md`
  补充问题 10（10.1–10.2 第 1 条未感知预览元数据的存量 App）。
- **目标模块**：`packages/open-sdk`（`OpenSession`）、`apps/cli/src/space.ts`（`deriveBundle`）。

## 前置条件与测试数据

1. 在本地临时 `IpfsStore`
   中导入一个包含完整卡片预览的输入 Bundle（`inputCid`）：
   - `.bundle.yaml` 声明 `preview: "meta/card.yaml"`；
   - `meta/card.yaml`（含 `title: "Saved Card"`,
     `thumbnail: { path: "preview/cover.png", alt: "原始封面" }`）与合法 1×1 PNG
     `preview/cover.png`；
   - `note.json`：`{ "text": "v1" }`。
2. 构造一个**未感知预览元数据**的存量 `BundleCodec`：其 `save(model)` 仅返回
   `{ "note.json": encodeJson({ text: "v2" }) }`，不返回任何预览或缩略图补丁。

## 操作步骤

1. 使用该存量 `BundleCodec` 启动 `OpenSession`（或经 `OpenStorage` 桥接至
   `deriveBundle`），修改模型为 `{ text: "v2" }` 并执行保存（`save()` /
   `deriveBundle`），获取新生成的 `derivedCid`。
2. 对 `derivedCid` 调用 `openBundle`（非 shallow）、`readBundleCardPreview` 与
   `readBundleThumbnail`。
3. 对比 `derivedCid` 与原 `inputCid` 的
   `.bundle.yaml`、`meta/card.yaml`、`preview/cover.png`
   字节、`schemaKey`（TID）及入口 `note.json` 内容。

## 预期结果

1. 保存成功并返回新的 `derivedCid`（`derivedCid !== inputCid`）。
2. 新快照中 `note.json` 已更新为 `{ "text": "v2" }`。
3. 新快照**完整保留**原有 `.bundle.yaml`（含
   `preview: "meta/card.yaml"`）、`meta/card.yaml` 与
   `preview/cover.png`（字节逐一相等），未误删也未清空封面。
4. `readBundleCardPreview(derivedCid)` 返回
   `source === "preview-file"`、`title === "Saved Card"`、`thumbnail.mimeType === "image/png"`、`degradedReason === null`。
5. `derived.schemaKey === original.schemaKey`（TID 100% 不变）。

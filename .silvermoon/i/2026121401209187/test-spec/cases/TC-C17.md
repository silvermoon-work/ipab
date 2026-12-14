# TC-C17：支持预览的 App 通过 `createCardPreviewPatch` 更新已有预览及通过受控 `previewPath` 首次新增预览

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 4、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md` 问题 7（7.2 `@ipab/open-sdk`
  场景 A 与场景 B）；`technical-spec/Supplemental.md`
  补充问题 10（10.2 第 2–3 条）。
- **目标模块**：`packages/open-sdk`（`createCardPreviewPatch`、`OpenSession`）、`apps/cli/src/space.ts`（`deriveBundle`）。

## 前置条件与测试数据

1. **场景 A 夹具（原 Bundle 已有 `manifest.preview`）**：`inputCidA` 的
   `.bundle.yaml` 声明 `preview: "meta/card.yaml"`，原缩略图位于
   `preview/cover.png`（字节 A）。准备更新后的预览对象与新合法 PNG 字节 B（复用同一显式
   `thumbnail.path: "preview/cover.png"`）。
2. **场景 B 夹具（存量 Bundle 原无 `preview` 字段）**：`inputCidB` 的
   `.bundle.yaml` 仅含 `title`/`description`/`entry`/`type`（无
   `preview`）。准备首次附带的显式
   `previewPath: ".bundle-preview.yaml"`、合法预览对象与合法 WebP 字节。
3. **安全反例**：
   - Codec 尝试在补丁中直接修改 `.bundle.yaml` 或 `bundle.manifest.type`；
   - 调用 `createCardPreviewPatch` 漏传 `previewPath`、传 `thumbnailBytes` 但
     `preview.thumbnail` 缺失、或传入 `.svg` / 魔数伪装 / >512 KiB 缩略图；
   - 场景 B 传入 `previewPath: ".bundle-preview.yaml"` 但 `files`
     中未包含该路径，或 `previewPath` 与 `entry`/`type` 冲突。

## 操作步骤

1. **场景 A**：Codec 调用
   `createCardPreviewPatch({ previewPath: ctx.bundle.manifest.preview, preview: updatedPreview, thumbnailBytes: pngBytesB })`
   与入口文件补丁合并返回，经 `OpenSession.save` → `deriveBundle` 保存，得到
   `derivedCidA`。
2. **场景 B**：Codec 返回
   `{ files: { "note.json": newEntryBytes, ...createCardPreviewPatch({ previewPath: ".bundle-preview.yaml", preview: firstPreview, thumbnailBytes: webpBytes }) }, previewPath: ".bundle-preview.yaml" }`，经
   `OpenSession.save` → `deriveBundle` 保存，得到 `derivedCidB`。
3. 分别对上述 3 类安全反例调用 `createCardPreviewPatch`、`OpenSession.save` 与
   `deriveBundle`。

## 预期结果

1. **场景 A**：`derivedCidA` 保存成功，`.bundle.yaml`
   保持原样未改写，`meta/card.yaml` 与 `preview/cover.png`
   更新为新内容（原地覆盖无孤儿旧图），`readBundleCardPreview(derivedCidA)`
   返回新标题与新缩略图字节，`schemaKey`（TID）不变。
2. **场景 B**：Host 侧 `deriveBundle` 原子写入 `.bundle.yaml`（完整保留原
   `title`/`description`/`entry`/`type` 并受控新增
   `preview: ".bundle-preview.yaml"`）、`.bundle-preview.yaml`
   与 WebP 缩略图；`openBundle(derivedCidB)`
   严格校验通过，`readBundleCardPreview(derivedCidB)` 返回
   `source === "preview-file"` 且
   `thumbnail.mimeType === "image/webp"`，`schemaKey`（TID）不变。
3. **安全反例均 fail-closed 拒绝**：
   - Codec 直接修改 `.bundle.yaml` 或 `manifest.type` 时 `OpenSession.save`
     抛出错误拒绝；
   - `createCardPreviewPatch` 对缺失/非法
     `previewPath`、SVG/魔数伪装/空字节/超 512 KiB 缩略图在客户端即前置报错；
   - 即使绕过客户端直接调用 `deriveBundle` 写入违规预览/缩略图或 `previewPath`
     未在 `files` 中提供，`deriveBundle` 服务端通过 `openBundle`
     二次 fail-closed 拒绝，不产生新 Checkpoint。

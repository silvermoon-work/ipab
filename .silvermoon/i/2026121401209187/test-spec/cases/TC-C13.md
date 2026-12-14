# TC-C13：`openBundle`（非 shallow）/ `validateContentBundle` 严格校验与 `shallow: true` 轻量边界

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 2、验收标准 1、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md` 问题 5（`openBundle` 默认路径 vs
  `shallow: true` 模式）。
- **目标模块**：`packages/bundle`（`openBundle`、`validateContentBundle`）。

## 前置条件与测试数据

1. **合法带预览 Bundle**：`.bundle.yaml` 声明
   `preview: "meta/card.yaml"`，`meta/card.yaml` 引用合法 PNG
   `assets/thumb.png`。
2. **存量无 `preview` Bundle**：无 `preview` 字段。
3. **带非法缩略图 Bundle**：`.bundle.yaml` 声明
   `preview: ".bundle-preview.yaml"`，但 `.bundle-preview.yaml` 引用 `.svg`
   或损坏魔数的 `.png`（且 `manifest.entry` 合法）。
4. **带缺失缩略图块 Bundle**：`manifest.preview` 与 `assets/thumb.png` 块在
   `resolveCid` 中缺失，但 `.bundle.yaml`、`manifest.type`、`manifest.entry`
   均存在。

## 操作步骤

1. 对样本 1（合法带预览）调用 `openBundle(cid, { resolveCid })`（默认
   `shallow: false`）与 `validateContentBundle(cid, { resolveCid })`。
2. 对样本 2（存量无 `preview`）调用 `openBundle(cid, { resolveCid })`。
3. 对样本 3（带非法缩略图）调用 `openBundle(cid, { resolveCid })` 与
   `validateContentBundle(cid, { resolveCid })`。
4. 对样本 4（缺失预览/缩略图块）调用
   `openBundle(cid, { resolveCid, shallow: true })`，并统计 `resolveCid`
   读取的块集合。

## 预期结果

1. 样本 1 在非 shallow 模式下通过校验，返回对象挂载 `bundle.preview`（非
   `null`，包含规范化后的 `title`/`description`/`layout`/`thumbnail`），且
   `bundle.manifest.preview === "meta/card.yaml"`。
2. 样本 2 通过校验，`bundle.preview === null`，行为与改动前 100% 一致。
3. 样本 3 在 `openBundle`（非 shallow）与 `validateContentBundle` 下均
   **fail-closed** 抛出
   `ContentBundleError`（`error.code === "CONTENT_INVALID"`）。
4. 样本 4 在 `openBundle(..., { shallow: true })`
   下**不强制读取缩略图大块**，保持轻量返回（`resolveCid` 未访问缩略图块），确认
   `shallow: true` 与 `readBundleCardPreview` 的职责边界清晰分离。

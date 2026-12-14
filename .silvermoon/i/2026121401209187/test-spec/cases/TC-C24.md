# TC-C24：单击更新 `FileInspector`（缩略图与降级提示）及双击/回车触发 `onOpenEmbeddedBundle` 衔接与无回调回退

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 4、验收标准 5（卡片双击/展开衔接完整 App Session 闭环）。
- **覆盖规格**：`technical-spec/Spec.md` 问题 6（6.1 `FileExplorerView` /
  `FileInspector`、6.2 与 `20261214012076fc` 解耦契约 `onOpenEmbeddedBundle`）。
- **目标模块**：`bundles/system-console/src/shared/`（`FileExplorerView.tsx`、`FileInspector.tsx`、`ArtifactCard.tsx`）。

## 前置条件与测试数据

准备 3 个目录条目：

1. `bundleWithThumb`：`kind: "bundle"`，含完整 `cardPreview` 与有效
   `thumbnail.url`（`degradedReason: null`）；
2. `bundleDegraded`：`kind: "bundle"`，`cardPreview.thumbnail === null`，`degradedReason: "THUMBNAIL_MIME_UNSUPPORTED"`；
3. `subDir`：`kind: "dir"`，路径 `docs`。

## 操作步骤

1. 传入 `onOpenEmbeddedBundle = vi.fn()` 渲染 `<FileExplorerView>`
   并切换至卡片视图。
2. **单击测试**：单击 `bundleWithThumb` 卡片，检查右侧 `FileInspector`
   渲染内容与 `onOpenEmbeddedBundle` 调用次数；再触发 `FileInspector` 顶部预览
   `<img>` 的 `onError` 事件。
3. **降级提示测试**：单击 `bundleDegraded` 卡片，检查 `FileInspector`
   折叠元信息区中的温和降级提示。
4. **双击与键盘 `Enter` 展开测试**：
   - 双击 `bundleWithThumb` 卡片；
   - 聚焦 `bundleDegraded` 卡片并按下 `Enter` 键；
   - 双击 `subDir` 目录卡片。
5. **无回调解耦回退测试**：不传 `onOpenEmbeddedBundle`（`undefined`）重新渲染
   `<FileExplorerView>`，在卡片视图中双击 `bundleWithThumb` 卡片并按 `Enter`。

## 预期结果

1. 单击 `bundleWithThumb` **绝不调用** `onOpenEmbeddedBundle`（调用次数为
   `0`），仅选中条目并在右侧 `FileInspector` 顶部展示静态缩略图
   `<img src={thumbnail.url}>`；触发该 `<img>` `onError`
   后回退隐藏/占位，不出现破图，不崩溃。
2. 单击 `bundleDegraded` 时，`FileInspector`
   正常展示标题/描述/CID，并在元信息区以温和提示展示
   `THUMBNAIL_MIME_UNSUPPORTED` 降级原因，不阻断浏览。
3. 双击 `bundleWithThumb` 精确触发 `onOpenEmbeddedBundle(bundleWithThumb)`
   1 次；聚焦 `bundleDegraded` 按 `Enter` 精确触发
   `onOpenEmbeddedBundle(bundleDegraded)` 1 次。
4. 双击 `subDir` 目录卡片执行子目录导航（调用 `console_fs_ls` 进入
   `docs`），**不调用** `onOpenEmbeddedBundle`。
5. 当未传入 `onOpenEmbeddedBundle` 时，双击或按 `Enter`
   稳定执行安全回退（选中并在 `FileInspector`
   聚焦或按既有目录导航，不抛任何未捕获异常），证实与并行 Idea
   `20261214012076fc` 独立可合并、零代码耦合。

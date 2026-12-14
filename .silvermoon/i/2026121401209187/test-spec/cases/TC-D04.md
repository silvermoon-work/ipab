# TC-D04：System Console 卡片选中查看 `FileInspector`、内部目录透明展示与双击展开衔接闭环

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 4、验收标准 5（消费端交互闭环、Bundle 内部透明展示与双击展开衔接）。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 1（1.3 第 3 点）、问题 6（6.1–6.2）。
- **测试类型**：部署测试（端到端／手工）。

## 前置条件与测试数据

延续 `TC-D01` 本地 Daemon + System Console 环境，`/demo-cards/` 中已包含：

- 带缩略图且使用自定义 `preview: meta/card.yaml` 的 Bundle `custom-card`；
- 未声明 `manifest.preview` 但根目录包含普通文件 `.bundle-preview.yaml`
  的存量 Bundle `legacy-with-shadow-file`；
- 已注册对应 App 绑定或测试展开回调的带预览 Bundle `expandable-note`。

## 操作步骤

1. 在 System Console `/demo-cards/` 的卡片视图中**单击** `custom-card`
   卡片，检查右侧 `FileInspector` 内容与会话列表（确认未启动子 App）。
2. 进入 `custom-card` 的内部目录浏览（含 `meta/`、`schemas/`
   等子目录），核对全部真实内部文件是否均透明可见。
3. 返回 `/demo-cards/`，进入 `legacy-with-shadow-file` 的内部根目录，核对
   `.bundle.yaml`、`.bundle-type.yaml` 与 `.bundle-preview.yaml` 是否全部可见。
4. 返回 `/demo-cards/`，在卡片视图中**双击** `expandable-note` 卡片（或聚焦后按
   `Enter`），观察展开交互衔接行为：
   - 若当前集成分支已合并 `20261214012076fc` 并接入
     `onOpenEmbeddedBundle`，验证展开进入完整 App Session 视图；
   - 若为本 Idea 独立分支（未传
     `onOpenEmbeddedBundle`），验证稳定回退聚焦/选中且无报错。

## 预期结果

1. 单击 `custom-card` 仅选中条目并在右侧 `FileInspector`
   顶部展示静态缩略图、标题、描述、CID 与类型信息，全程**不启动**任何子 App
   Session。
2. 浏览 `custom-card`
   内部目录时，不隐藏任何内部文件：`.bundle.yaml`、`manifest.type`、自定义路径
   `meta/card.yaml`、入口文件与缩略图图片均按真实目录结构透明可见。
3. 浏览 `legacy-with-shadow-file`
   内部目录时，`.bundle.yaml`、`.bundle-type.yaml`、未被 `.bundle.yaml` 引用的
   `.bundle-preview.yaml` 及入口文件均**全部透明可见**。
4. 双击（或按 `Enter`）`expandable-note` 卡片清晰触发完整应用展开衔接入口（接入
   `20261214012076fc`
   时挂载完整交互 App；独立部署时稳定回退，无白屏、无控制台错误）。

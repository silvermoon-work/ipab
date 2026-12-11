# TC-16-open-note-realtime-save-and-conflict：`bundles/open-note` 实时同步、条件 Save 与冲突交互

## 对应需求/技术规格

- 需求规格：目标一第 3 条；目标三第 2、3 条；验收标准 1、4、6
- 技术规格：`technical-spec/Spec.md`
  Q3 第 4 节、Q5 第 3 节、Q6 第 3 节（`bundles/open-note` 接入
  `subscribeOpenSessionUpdates`、opt-in `save` 工具、`isError: false`
  冲突载荷、视图冲突提示与覆盖保存）

## 前置条件

1. `bundles/open-note` 已构建，处于测试运行环境中。
2. 可分别以「可写 URI 目标（`target.writable === true`，基线
   `baseCid`）」与「不可写/裸 CID 目标（`target === null`）」启动 `open-note`
   会话与视图测试环境。

## 操作步骤

1. 以可写 URI 打开 `open-note`，检查 `tools/list` 是否包含其 opt-in 声明的
   `save` 工具，并检查视图是否渲染 **Save** 按钮及当前基线 CID 展示。
2. 在视图处于非 dirty 状态时，从后端/另一端修改 note 内容并推送
   `ui/notifications/session-updated` 通知；验证视图自动同步最新内容。
3. 在视图表单输入未提交的本地草稿（dirty 状态），再次推送远端 `revision`
   变更通知；验证视图保护本地输入并展示远端更新提示条。
4. 提交修改并触发 `open-note` 的 `save`
   工具（正常无冲突场景），检查返回载荷及视图中展示的最新基线 CID。
5. 模拟外部修改目标 URI 为 `remoteCid`，在 `open-note` 中修改内容并再次触发
   `save`（产出 `localCid`），检查工具返回结果与视图冲突提示条。
6. 在冲突提示条中触发“以远端为基线覆盖保存”（携带 `expectCid: remoteCid`
   重新调用 `save`），验证保存成功并清除冲突提示。
7. 以裸 CID（`target === null`）打开 `open-note`，检查视图中 Save 按钮状态。

## 预期结果

1. 步骤 1：`open-note` 显式暴露 `save` 工具，可写目标下视图渲染可用的 **Save**
   按钮并显示初始 `baseCid`。
2. 步骤 2：非 dirty 状态下，视图免刷新自动更新为远端最新文本与 `revision`。
3. 步骤 3：dirty 状态下，表单中用户输入未被覆盖，视图展示远端更新提示条并提供“载入最新”与“保留本地草稿”操作。
4. 步骤 4：正常 `save` 返回 `isError: false` 及
   `status: "saved"`，视图更新已保存基线 CID，会话保持活跃。
5. 步骤 5：CAS 冲突时，`save` 工具返回 `isError: false` 与结构化载荷
   `{ status: "conflict", baseCid, localCid, remoteCid, ... }`（不作为工具异常崩溃）；视图展示包含
   `baseCid`、`localCid`、`remoteCid`
   的冲突提示条，提供“以远端为基线覆盖保存”或“放弃”选项。
6. 步骤 6：确认以 `remoteCid` 为基线覆盖保存后返回
   `status: "saved"`，冲突提示条消失，基线更新为新保存的 `localCid`。
7. 步骤 7：`target === null` 或 `target.writable === false`
   时，视图不显示或禁用目标 URI Save 按钮。

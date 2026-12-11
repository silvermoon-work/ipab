# TC-12-view-realtime-sync-and-dirty-guard：`@ipab/open-sdk/mcp-apps/view` 实时订阅与 Dirty 输入保护

## 对应需求/技术规格

- 需求规格：目标一第 3 条（免刷新实时同步 + 保护未提交本地输入不被静默覆盖）；验收标准 1
- 技术规格：`technical-spec/Spec.md`
  Q3 第 4 节（`subscribeOpenSessionUpdates(client, options)` 防抖拉取
  `session_state`、`onRemoteUpdate`、`onSessionEnded` 与 `isDirty()` 保护）

## 前置条件

1. 测试环境构造模拟的 MCP Apps View `client`（可派发
   `ui/notifications/session-updated` 通知，并拦截 `session_state`
   工具调用返回受控快照）。
2. 未修改 Layer 1 `@ipab/mcp-apps-sdk`，订阅逻辑完全位于 Layer 2
   `@ipab/open-sdk/mcp-apps/view`。

## 操作步骤

1. 调用
   `subscribeOpenSessionUpdates(client, { onRemoteUpdate, onSessionEnded, ... })`，初始状态
   `revision = 0`、`targetBaseCid = baseCid`、`isDirty = false`。
2. 在短时间内连续派发两条 `ui/notifications/session-updated` 通知（`revision: 1`
   与 `revision: 2`），验证防抖合并与 `session_state` 拉取行为。
3. 派发一条 `revision` 与 `targetBaseCid`
   均未变化的重复通知，验证不会重复触发多余的 `session_state` 请求。
4. 将视图本地表单置为 `dirty` 状态（用户输入了尚未提交的本地草稿文本
   `"local draft"`），派发 `revision: 3`
   的通知，观察视图回调与本地草稿保护行为。
5. 派发 `targetBaseCid` 变为 `localCid`（即使 `revision`
   相同）的通知，验证会拉取并通知保存基线变化。
6. 派发终态通知（`status: "finished"`, `outputCid: "bafy..."`），随后调用
   `unsubscribe()` 清理订阅并再派发一条通知。

## 预期结果

1. 步骤 2 中连续通知被防抖合并，仅触发必要次数的 `session_state` 调用，且
   `onRemoteUpdate` 收到最新 `revision: 2`
   的完整快照；非 dirty 状态下视图内容自动更新。
2. 步骤 3 中无实质变化的通知不触发冗余 `session_state` 调用。
3. 步骤 4 中本地草稿 `"local draft"` **不被静默覆盖**，视图能够收到远端已更新至
   `revision: 3` 的信号以提示用户选择“载入最新”或“保留本地草稿”。
4. 步骤 5 中 `targetBaseCid` 变化同样触发 `session_state` 同步与
   `onRemoteUpdate`。
5. 步骤 6 中 `onSessionEnded` 被准确调用并收到终态信息；`unsubscribe()`
   之后不再响应任何后续通知。

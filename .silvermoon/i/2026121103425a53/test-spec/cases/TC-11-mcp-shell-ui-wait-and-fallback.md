# TC-11-mcp-shell-ui-wait-and-fallback：MCP `session_ui_wait` 长等待推送与自定义 App 兜底广播

## 对应需求/技术规格

- 需求规格：目标一第 3 条（MCP 嵌入式 Apps UI 实时同步）；验收标准 1
- 技术规格：`technical-spec/Spec.md` Q3 第 2、3 节（app-only
  `session_ui_wait({ sessionId, afterSeq, timeoutMs })`、`ui/notifications/session-updated`
  转发、无 `reportOpenSession` 的自定义 Open App 写工具兜底广播）

## 前置条件

1. Daemon MCP 服务与 `SessionRegistry` 已运行。
2. 存在两个活跃 Open Session：
   - `s1`：基于 `@ipab/open-sdk` 的标准 Open App（会上报 `reportOpenSession`）；
   - `s2`：不基于 `@ipab/open-sdk`、不调用 `reportOpenSession` 的自定义 Open
     App（暴露一个非只读工具 `mutate_custom`）。

## 操作步骤

1. 查询 `s1` 当前 `eventSeq`（记为 `seq0`），并发发起
   `session_ui_wait({ sessionId: "s1", afterSeq: seq0, timeoutMs: 5000 })`。
2. 在等待期间，对 `s1` 执行一次写操作使 `revision` 递增，观察 `session_ui_wait`
   返回时机与数据。
3. 再次调用
   `session_ui_wait({ sessionId: "s1", afterSeq: seq0, timeoutMs: 5000 })`（传入落后于当前
   `eventSeq` 的 `afterSeq`），验证立即返回行为。
4. 传入最新 `eventSeq` 与短超时
   `timeoutMs: 150`，在无任何变更时观察超时返回结果（不报错崩溃）。
5. 对自定义 App 会话 `s2` 查询 `seqCustom0`，发起 `session_ui_wait`，随后通过
   `tools/call` 调用 `mutate_custom`，观察事件推送结果。
6. 验证 MCP Shell（`ui://ipab/session-host`）收到 `session_ui_wait`
   事件后向内层 iframe 发送
   `ui/notifications/session-updated`（并在终态或 teardown 时停止循环）。

## 预期结果

1. 步骤 2 中 `session_ui_wait` 在写操作完成后立即解除阻塞返回（远小于
   `timeoutMs`），返回载荷的 `eventSeq > seq0` 且包含最新 `revision` 与
   `status`。
2. 步骤 3 因已有 `eventSeq > afterSeq` 立即返回，不阻塞等待。
3. 步骤 4 超时后正常返回当前状态/无新事件标记，不抛出协议错误。
4. 步骤 5 中即使 `s2` 未调用 `reportOpenSession`，非只读 `tools/call` 完成后
   `SessionRegistry` 仍递增 `eventSeq` 唤醒 `session_ui_wait`（`revision` 可为
   `null`）。
5. 步骤 6 中 MCP Shell 向 iframe 转发格式规范的 JSON-RPC 通知
   `method: "ui/notifications/session-updated"`，并在会话进入终态后终止轮询/等待循环。

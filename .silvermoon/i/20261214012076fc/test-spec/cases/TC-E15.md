# TC-E15：readOnly=true 附着在 Daemon RPC 层拦截写工具并保持原会话可写态不变

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（权限隔离、环路与嵌套深度防护）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon 与特权父会话 `consoleSession`。
2. 存在一个正在运行的外部可写 Open MCP App 会话
   `writableNoteSession`（`session.readOnly === false`），其工具清单包含：
   - `note_get`：声明 `annotations: { readOnlyHint: true }`；
   - `note_update`：声明 `annotations: { readOnlyHint: false }`（或未声明
     `readOnlyHint` 的变更工具）；
   - `note_delete`：声明 `annotations: { destructiveHint: true }`；
   - `open_save`：Open 持久化保存工具；
   - 同时注册一个可读资源 `ui://note/data`。
3. 在模拟子 App 进程侧记录实际收到的工具调用清单 `receivedToolCalls`。

## 测试步骤

1. 以 `readOnly: true` 调用
   `roHandle = await openEmbed(consoleSession.id, { kind: "session", sessionId: writableNoteSession.id, readOnly: true })`。
2. 通过
   `handleEmbedRpc(consoleSession.id, { embedId: roHandle.embedId, payload })`
   依次发送：
   - `tools/call` 调用 `note_get`；
   - `resources/read` 读取 `ui://note/data`；
   - `ui/update-model-context` 更新模型上下文；
   - `tools/call` 调用 `note_update`；
   - `tools/call` 调用 `note_delete`；
   - `tools/call` 调用 `open_save`。
3. 同时，从外部独立客户端直接向 `writableNoteSession` 调用
   `note_update`，验证原外部会话的可写性未被篡改。

## 预期结果

1. `roHandle.readOnly === true`，且 `writableNoteSession.readOnly` 仍为
   `false`（未篡改原外部会话属性）。
2. 通过 `roHandle.embedId` 发出的 `note_get`、`resources/read` 与
   `ui/update-model-context` 均被放行并成功返回结果。
3. 通过 `roHandle.embedId` 发出的 `note_update`、`note_delete` 与 `open_save`
   全部在 Daemon RPC 层直接拒绝：
   - 返回 JSON-RPC 错误且包含应用错误码 `EMBED_READ_ONLY`
     与包含目标工具名的可读错误文案；
   - 子 App 进程的 `receivedToolCalls`
     中**不存在**上述 3 次被拦截的写/保存调用（请求未到达下游进程）。
4. 外部独立客户端直接调用 `writableNoteSession` 的 `note_update`
   依然成功执行，证明只读保护严格收敛于该 `embedId` 作用域。

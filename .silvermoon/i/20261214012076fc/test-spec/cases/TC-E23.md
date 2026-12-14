# TC-E23：子 iframe JSON-RPC 经 embed_rpc 转发回传与 embed_events 外部状态实时同步

> 所属模块：MCP Apps
> SDK 嵌入式宿主桥接（控制参数投影、尺寸防震荡与局部故障隔离）
> 建议测试落点：`packages/mcp-apps-sdk/test/embedded-session-host.test.ts`

## 前置条件

1. 创建 `createEmbeddedSessionHostBridge` 实例，传入可编程 mock
   `transport`（实现 `rpc(req)` 与 `events(req)`）、`onStatusChanged`
   spy、`onClosed` spy，并完成 `ui/initialize` 握手。

## 测试步骤

1. 由子 `iframe.contentWindow` 依次发送三条标准 MCP Apps JSON-RPC 请求：
   - `{ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "note_read", arguments: { id: "1" } } }`
   - `{ jsonrpc: "2.0", id: 11, method: "resources/read", params: { uri: "ui://note/state" } }`
   - `{ jsonrpc: "2.0", id: 12, method: "ui/update-model-context", params: { content: [{ type: "text", text: "summary" }] } }`
2. 模拟 `transport.rpc` 分别返回成功 JSON-RPC 响应（以及对另一请求 `id: 13` 返回
   `EMBED_READ_ONLY` JSON-RPC 错误），检查回传给子 iframe 的消息。
3. 模拟 `transport.events` 长轮询返回外部状态更新：
   - 第一批：`seq: 5`，快照状态 `active`（含更新后的 `dirty: true`），事件
     `[{ kind: "session-state", seq: 5, status: "active" }]`；
   - 第二批：`seq: 6`，快照状态 `finished`，事件
     `[{ kind: "session-state", seq: 6, status: "finished" }]`。
4. 销毁桥接器（`bridge.dispose()`），验证长轮询循环立即中止。

## 预期结果

1. 三类 JSON-RPC 请求全部携带正确的 `handle.embedId` 转发至
   `transport.rpc`，且返回的 JSON-RPC 响应（保持原 `id` 与 `result`/`error`
   结构）原样通过 `iframe.contentWindow.postMessage` 传回子 iframe。
2. 当 `transport.rpc` 返回 `EMBED_READ_ONLY`
   错误时，错误对象被原样作为合法 JSON-RPC
   Error 回传给子 iframe，不会导致桥接器崩溃或抛出未捕获异常。
3. `transport.events` 第一批响应触发
   `onStatusChanged(snapshot)`，并将下一次轮询的 `afterSeq` 推进为
   `5`；子 iframe 收到外部状态同步信号。
4. 第二批响应观测到终态 `finished`，触发 `onClosed` 并停止后续轮询。
5. 调用 `bridge.dispose()` 后移除 `window` 消息监听、断开 `ResizeObserver`、通过
   `AbortController` 中止在途 `embed_events` 轮询，无泄漏定时器或监听。

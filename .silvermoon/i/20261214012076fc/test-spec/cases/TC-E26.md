# TC-E26：Console 服务端 4 个 console_embed_* App-Only 工具注册与 HostPort 委托

> 所属模块：System
> Console 宿主端口与前端嵌入式渲染面板（Console 后端工具与前端双落点集成）
> 建议测试落点：`bundles/system-console/test/server-embed-tools.test.ts`

## 前置条件

1. 导入 `bundles/system-console/src/server/app.ts` 与
   `bundles/system-console/src/server/host.ts`。
2. 构造 mock `SystemConsoleHostPort`，为
   `embedOpen`、`embedDetach`、`embedRpc`、`embedEvents`
   挂载调用 spy 与预期返回值。

## 测试步骤

1. 创建 System Console MCP Server 实例并拉取 `tools/list` 工具定义列表。
2. 检查注册的 `console_embed_*` 工具数量、名称、`inputSchema` 与
   `_meta.ui.visibility` 声明。
3. 依次以 App 视图上下文调用以下 4 个工具并检查对 `hostPort`
   的精确参数透传与返回值：
   - `console_embed_open`（分别测试 `kind: "session"` 与 `kind: "target"`）；
   - `console_embed_detach`；
   - `console_embed_rpc`；
   - `console_embed_events`。
4. 校验服务端未注册任何 `console_embed_fetch_html` 或类似 `srcdoc`
   HTML 拉取工具。

## 预期结果

1. 服务端精确注册 4 个嵌入工具：`console_embed_open`、`console_embed_detach`、`console_embed_rpc`、`console_embed_events`，**不存在**
   `console_embed_fetch_html`。
2. 全部 4 个工具均声明
   `visibility: ["app"]`，在面向外部 LLM 模型的工具过滤视图中不可见。
3. 每次调用均正确委托至对应的 `hostPort.embedOpen` / `embedDetach` / `embedRpc`
   / `embedEvents`（并透传 `options.signal`），返回结构化的 `EmbedSessionHandle`
   / `EmbedDetachResult` / `EmbedRpcResponse` / `EmbedEventsResponse`。
4. 若 `hostPort` 抛出带 `EmbedErrorCode`
   的错误，工具返回保留原始错误码的结构化错误载荷。

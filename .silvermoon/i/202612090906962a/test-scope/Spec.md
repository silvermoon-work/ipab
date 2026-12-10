# 测试范围：Phase 2 — `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化

## 实现测试（自动化）

- **`@ipab/mcp-apps-sdk` 服务端与 IPC Transport**
  - **IPC MCP Transport（`ipab.mcp`）**
    - `TC-01：IpabChannel Transport 双向传输与关闭语义`：验证
      `createIpabChannelTransport` 在 `IpabChannel` 上完成 JSON-RPC
      2.0 双向透传、异常传播与幂等关闭。
  - **服务端定义与资产读取**
    - `TC-02：defineMcpApp 零双轨声明与 Layer 0 资产读取`：验证工具/视图/资源注册、`visibility`
      默认值与校验、CSP 规范化以及基于 `context.get(context.appCid, path)` +
      `readBoundedStream` 的有界资产读取。
    - `TC-03：startMcpApp 零端口启动与版本/取消回滚`：验证通过
      `openChannel("ipab.mcp")` 零 TCP 端口接入、旧运行时 `ABI_UNSUPPORTED` /
      `CHANNEL_UNSUPPORTED` 显式报错以及启动失败或 `AbortSignal`
      取消时自动清理子通道与 `McpServer`。
- **`@ipab/mcp-apps-sdk/view` 纯浏览器视图客户端**
  - **标准 MCP Apps `2026-01-26` 客户端**
    - `TC-04：纯浏览器视图客户端握手、工具/资源调用与卸载`：验证
      `connectMcpAppView` 完成标准 `ui/initialize`、原始工具名
      `tools/call`、`resources/read`、宿主上下文变更与 `ui/resource-teardown`
      确认，且不依赖任何 `node:*` 模块。
- **`IPAB Daemon` `ContextServer` `"ipab.mcp"` 子通道与 `SessionRegistry`**
  - **Daemon 托管发现与并行隔离**
    - `TC-05：Daemon ContextServer ipab.mcp 零端口接入与 stdout 保真`：验证
      `session_exec` 经 `ContextServer` `"ipab.mcp"`
      子通道完成下游 MCP 发现与工具调用，不监听任何 TCP 端口、不污染业务
      `stdout`，且与旧 `OpenDescriptor` 路径互不破坏。
    - `TC-06：并行同名会话隔离与 visibility 双向强制校验`：验证两个并行会话声明同名工具与视图 URI 时互不串用，且
      `session_call`（要求 `"model"`）与 `session_ui_call`（要求
      `"app"`）双向强制执行可见性。
    - `TC-07：extensions 能力字段、工具引用视图发现与普通退出归因`：验证下游扩展能力统一使用
      `capabilities.extensions["io.modelcontextprotocol/ui"]`、合并
      `resources/list` 与 `_meta.ui.resourceUri` 发现视图，以及普通 `exec`
      退出码 0 归因为正常完成（不误标 `crashed`、不默认 `readOnly: true`、拒绝
      `save: true`）。
- **`Session Shell` 协议保真与离线 CSP 边界**
  - **握手、重放与单会话虚拟化隔离**
    - `TC-08：Session Shell 内层握手版本校验与能力交集协商`：验证内层
      `ui/initialize` 校验 `protocolVersion` 并返回真实交集后的
      `hostCapabilities`（不再返回 `{}`），对不支持方法显式返回 JSON-RPC 错误。
    - `TC-09：首次挂载输入/结果有界缓存、解包重放与同视图复用`：验证内层
      `initialized` 前缓存 `tool-input` / `tool-result`
      并在就绪后解包按序重放；同 `(sessionId, viewUri)` 再次收到结果时不重建
      `srcdoc`。
    - `TC-10：_meta 全链路保真与绑定会话内 resources/read 严格隔离`：验证
      `session_ui_fetch` / `session_ui_call` 保真透传 `_meta.ui` 与工具
      `_meta`，`resources/read`
      仅允许读取当前绑定会话已声明资源，严禁访问全局 IPAB
      MCP、Daemon 系统级 MCP 或跨 Session。
    - `TC-11：Session Shell 离线自包含 CSP 边界与渐进增强回退`：验证声明外部网络域、`permissions`
      或 `domain` 的超范围视图被明确拒绝并回退为纯文本
      `session_call`，会话继续存活且不放宽 `SESSION_HOST_CSP`。

## 部署测试（端到端／手工）

- **独立零端口非 Open 示例 App 与全量验证**
  - **端到端与交付校验**
    - `TC-12：零端口非 Open 示例 App 端到端协作与仓库全量检查`：验证仅依赖
      `@ipab/app-sdk` + `@ipab/mcp-apps-sdk` 的独立示例 App 通过统一 `ipab mcp`
      完成 `session_exec` / `session_call` / `session_view` 全流程，并通过
      `@ipab/mcp-apps-sdk` `publint` 与仓库根 `pnpm check`。

# TC-E21：createEmbeddedSessionHostBridge 来源校验、ui/initialize 注入与浅 diff 推送

> 所属模块：MCP Apps
> SDK 嵌入式宿主桥接（控制参数投影、尺寸防震荡与局部故障隔离）
> 建议测试落点：`packages/mcp-apps-sdk/test/embedded-session-host.test.ts`

## 前置条件

1. 在 jsdom / happy-dom 测试环境中创建宿主容器元素、目标子 `<iframe>`（模拟其
   `contentWindow.postMessage` spy）以及一个无关第三方 `otherIframe`。
2. 提供模拟 `window.matchMedia("(prefers-color-scheme: dark)")`（初始
   `matches: true`，支持触发 `change` 事件）与模拟
   `ResizeObserver`（初始实测容器宽度 `640px`）。
3. 准备有效的 `EmbedMcpAppSessionHandle` 与模拟 `EmbeddedSessionTransport`。

## 测试步骤

1. 以初始输入
   `controlParams: { theme: "system", displayMode: "inline", readOnly: true, sizing: { mode: "auto-height", maxHeight: 720 } }`
   调用 `createEmbeddedSessionHostBridge`。
2. 首先由无关 `otherIframe.contentWindow` 发送一条伪造的 `ui/initialize`
   `MessageEvent`，确认被严格丢弃。
3. 由真实子 `iframe.contentWindow` 发送标准 MCP Apps `ui/initialize`
   请求（`jsonrpc: "2.0", id: 1, method: "ui/initialize"`），捕获桥接器回传给
   `iframe.contentWindow.postMessage` 的响应载荷。
4. 调用
   `bridge.updateControlParams({ theme: "system", displayMode: "inline", readOnly: true, sizing: { mode: "auto-height", maxHeight: 720 } })`（语义无变化），检查是否误发通知。
5. 调用
   `bridge.updateControlParams({ displayMode: "fullscreen", readOnly: false })`，再触发系统主题
   `matchMedia` 切换为浅色（`matches: false`），检查推送的
   `ui/notifications/host-context-changed` 通知次数与载荷。
6. 切换尺寸模式为 `{ mode: "fixed", height: 500 }`，检查推送的
   `containerDimensions` 线协议字段。

## 预期结果

1. 来自
   `otherIframe.contentWindow`（`event.source !== iframe.contentWindow`）的消息被完全忽略，不触发任何响应或 RPC 转发。
2. 对真实子 iframe 的 `ui/initialize` 响应严格返回全必填
   `EmbeddedHostContextPayload`：
   - `theme: "dark"`（`"system"` 已解析为明确 `"dark" | "light"`）；
   - `displayMode: "inline"`；
   - `containerDimensions: { width: 640, maxHeight: 720 }`（`auto-height`
     下绝不附带 `height`）；
   - `ipab: { embedded: true, readOnly: true }`；
   - `hostInfo: { name: "ipab-embedded-session-host", version: "0.1.0" }` 与合法
     `protocolVersion`。
3. 步骤 4 浅 diff 结果无差异，发送 `0` 条
   `ui/notifications/host-context-changed` 通知。
4. 步骤 5 中参数变更与系统主题切换各触发 1 条
   `ui/notifications/host-context-changed`，携带更新后的完整必填
   `hostContext`（`displayMode: "fullscreen"`、`ipab.readOnly: false`、`theme: "light"`）。
5. 步骤 6 切换为 `fixed` 模式后，投影的 `containerDimensions` 为
   `{ width: 640, height: 500 }`（不含 `maxHeight`）。

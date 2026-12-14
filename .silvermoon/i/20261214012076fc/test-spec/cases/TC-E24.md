# TC-E24：纯 HTTP(S) 挂载降级状态机（CSP 违规、加载超时、握手超时与局部故障隔离）

> 所属模块：MCP Apps
> SDK 嵌入式宿主桥接（控制参数投影、尺寸防震荡与局部故障隔离）
> 建议测试落点：`packages/mcp-apps-sdk/test/embedded-session-host.test.ts`

## 前置条件

1. 启用 `vi.useFakeTimers()`，默认超时配置
   `httpMountTimeoutMs: 3000`、`initHandshakeTimeoutMs: 8000`。
2. 准备合法
   `EmbedMcpAppSessionHandle`（`frameUrl: "http://127.0.0.1:43210/ui/r/bafy.../index.html"`、`webUrl: "http://127.0.0.1:43210/ui/sessions/s4"`）。
3. 断言 `EmbeddedSessionTransport` 接口中**不存在** `fetchHtml` 或任何 `srcdoc`
   注入逻辑。

## 测试步骤

1. **分支 A — 运行时 CSP 违规证据**：
   - 挂载 iframe 进入 `mounting-http` 态；
   - 在 `500 ms` 时向 `document` 派发
     `SecurityPolicyViolationEvent`（`effectiveDirective: "frame-src"`、`blockedURI: handle.frameUrl`）；
   - 检查状态机转移、iframe 是否写入过 `srcdoc`，以及超时计时器是否已清除。
2. **分支 B — 3s 加载无响应超时**：
   - 重新创建桥接器挂载 iframe 进入 `mounting-http` 态；
   - 不触发 `load`、不收到子消息、也不派发 `securitypolicyviolation`；
   - 推进时钟至 `3000 ms`，检查状态机转移与降级原因。
3. **分支 C — 8s 协议握手超时**：
   - 重新创建桥接器挂载 iframe，在 `200 ms` 时派发 iframe `load` 事件使其进入
     `initializing` 态；
   - 子 iframe 始终不发送 `ui/initialize`；
   - 推进时钟至 `8200 ms`，检查状态机转移与降级原因。
4. **分支 D — 局部错误隔离**：模拟 `transport.rpc` 抛出致命异常或子会话推送
   `crashed` 终态，验证状态收敛在桥接器状态机与 `onError`/`onStateChange`
   中，不产生未捕获全局拒绝。

## 预期结果

1. **零 `srcdoc` 回退断言**：全部 4 个分支中，`iframe.getAttribute("srcdoc")`
   始终为 `null`，从未回退至 `srcdoc` 或调用 `embed_fetch_html`。
2. 分支 A 直接进入
   `{ phase: "degraded", handle, reason: { kind: "blocked-by-host-csp", violatedDirective: "frame-src", blockedUri: handle.frameUrl } }`，状态中保留
   `handle.webUrl` 用于「在 Daemon Web UI 中打开」引导。
3. 分支 B 在 `3000 ms` 直接进入
   `{ phase: "degraded", handle, reason: { kind: "mount-timeout", elapsedMs: 3000 } }`——**绝不**在缺少 CSP 违规证据时误判为
   `blocked-by-host-csp`。
4. 分支 C 在 `load` 后正确从 `mounting-http` 进入
   `initializing`（清除 3s 计时器），并在 8s 到期时进入
   `{ phase: "degraded", handle, reason: { kind: "init-timeout", elapsedMs: 8000 } }`。
5. 分支 D 中子崩溃转为
   `degraded({ kind: "child-crashed", status: "crashed", reason })`，全部错误均被局部状态机捕获，不向上抛出破坏宿主渲染循环。

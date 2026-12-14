# TC-E06：embeddedViewports 阻止空闲回收与 Attach 卸载绝不终止原会话

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（生命周期、外部升级与回收策略）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 使用 Vitest 假时钟（`vi.useFakeTimers()`）或短 `idleTimeoutMs`（如
   `500 ms`）配置隔离测试 Daemon。
2. 已存在外部启动的受管会话 `externalSession`（`origin: "daemon"`，当前处于
   `status: "detached"`，已启动 `idleTimer`，无外部 MCP
   viewport 与浏览器客户端）。
3. 已存在特权父会话 `consoleSession`。

## 测试步骤

1. 调用
   `handle = await openEmbed(consoleSession.id, { kind: "session", sessionId: externalSession.id })`。
2. 推进时钟超过 `idleTimeoutMs * 3`（例如 `1500 ms`），检查 `externalSession`
   状态与存活情况。
3. 调用
   `result = await detachEmbed(consoleSession.id, { embedId: handle.embedId })`，检查返回结果与
   `externalSession` 状态。
4. 在 `detachEmbed` 后推进时钟 `idleTimeoutMs / 2`，确认会话仍处于 `detached`
   存活状态；随后继续推进时钟超过完整
   `idleTimeoutMs`，确认常规空闲回收恢复生效。

## 预期结果

1. Attach 成功后，`externalSession.embeddedViewports.has(handle.embedId) === true`，`hasActiveClients(externalSession) === true`，原
   `idleTimer` 被取消，且 `externalSession.status` 激活为 `"active"`。
2. 在嵌入视口保持活跃期间推进时钟超过 `3 × idleTimeoutMs`，`externalSession`
   **绝不**触发空闲关闭，进程保持存活且 `status === "active"`。
3. 调用 `detachEmbed` 后：
   - 返回
     `{ embedId: handle.embedId, childSessionId: externalSession.id, outcome: { kind: "detached" } }`；
   - `externalSession.embeddedViewports.size === 0`，`consoleSession.childEmbedIds.has(handle.embedId) === false`；
   - **绝不**调用 `closeSession` 或 `killSession`，原会话进程持续存活；
   - 因已无其他活跃客户端且 `origin === "daemon"`，`externalSession.status`
     平滑转回 `"detached"` 并重新启动常规 `idleTimer`。
4. 仅在完整 `idleTimeoutMs` 到期后，`externalSession` 才按常规 `idle_timeout`
   规则回收。

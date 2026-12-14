# TC-E12：跨父会话盗用他人 embedId 一律拒绝并返回 EMBED_FORBIDDEN

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（权限隔离、环路与嵌套深度防护）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon。
2. 存在两个合法且均具备嵌入能力的父会话：`parentA`（如特权 Console）与
   `parentB`（另一授权容器 App 或另一 Console 会话）。
3. `parentA` 已成功打开嵌入句柄
   `handleA`（`embedId = handleA.embedId`，指向活跃子会话 `childSession`）。

## 测试步骤

1. 以 `parentB` 的已鉴权身份，传入 `handleA.embedId` 依次调用：
   - `handleEmbedRpc(parentB.id, { embedId: handleA.embedId, payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "note_read", arguments: {} } } })`
   - `pollEmbedEvents(parentB.id, { embedId: handleA.embedId, afterSeq: 0, timeoutMs: 100 })`
   - `detachEmbed(parentB.id, { embedId: handleA.embedId })`
2. 核查 `handleA.embedId` 在 `EmbedAttachment` 表中的状态，并由 `parentA`
   正常调用一次 `handleEmbedRpc` 验证其业务未受干扰。

## 预期结果

1. `parentB` 对他人 `embedId` 发起的 `rpc`、`events`、`detach`
   三个调用全部被拦截，统一返回错误码 `EMBED_FORBIDDEN`。
2. `parentB` 的越权 `rpc` 未到达 `childSession` 进程；越权 `detach` 未移除
   `handleA.embedId`。
3. `handleA` 保持活跃且归属 `parentA`，`parentA` 后续调用 `handleEmbedRpc`
   仍正常成功返回结果。

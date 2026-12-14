# TC-E04：newSession=true 独立 Spawn 与默认并发 inFlightOpenByKey 合并

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（入口规范化与 Attach-or-Spawn 解析）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon，注册目标 Bundle `noteBundleUri` 及其默认 Open App
   `open-note`。
2. 通过可控延迟钩子使 `prepareRun` / `launchDaemonSession`
   在首次启动时挂起 100ms，并记录实际启动次数 `launchCount`。
3. 已存在特权父会话 `consoleSession`（`maxEmbedsPerParent >= 4`）。

## 测试步骤

1. 重置 `launchCount = 0`，使用 `Promise.all` 同时发起 3 次默认并发打开：
   `openEmbed(consoleSession.id, { kind: "target", target: noteBundleUri })`（`newSession: false`）。
2. 等待全部 3 个 Promise 完成，检查 `launchCount`、3 个句柄的
   `childSessionId`、`embedId` 与 `attachMode`。
3. 在该会话运行中时，再调用一次
   `openEmbed(consoleSession.id, { kind: "target", target: noteBundleUri, newSession: true })`，检查
   `launchCount` 与返回句柄。
4. 同时并发发起两次 `newSession: true` 请求，验证它们不会命中
   `inFlightOpenByKey` 合并。

## 预期结果

1. 步骤 1 的 3 个并发默认请求命中 `SessionRegistry.inFlightOpenByKey` 并发合并：
   - `launchCount === 1`（仅启动 1 个子进程）；
   - 3 个返回句柄指向同一个 `childSessionId`，且各自的 `embedId` 互不相同；
   - 发起首个启动的请求获得
     `attachMode: "ephemeral_spawn"`，后续合并请求复用该会话（同父归属保持
     `ephemeral-active`，不误降级）；
   - 该子会话 `embeddedViewports.size === 3`。
2. 步骤 3 的 `newSession: true` 跳过
   `findReusableSession`，独立启动第 2 个子进程（`launchCount === 2`），返回新的
   `childSessionId` 且 `attachMode === "ephemeral_spawn"`。
3. 步骤 4 的两个并发 `newSession: true` 请求均跳过
   `inFlightOpenByKey`，各自独立 Spawn，`launchCount` 增加 2，返回两个互不相同的
   `childSessionId`。

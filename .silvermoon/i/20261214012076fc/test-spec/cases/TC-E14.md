# TC-E14：单父会话 maxEmbedsPerParent 配额与全局 maxSessions 容量上限约束

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（权限隔离、环路与嵌套深度防护）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 启动测试 Daemon 实例 A：配置
   `limits = resolveEmbedLimitsConfig({ maxEmbedsPerParent: 4 })`、全局
   `maxManagedSessions: 8`，准备 5 个可嵌入运行中子会话 `s1..s5` 与特权父会话
   `consoleSession`。
2. 启动测试 Daemon 实例 B：配置 `maxEmbedsPerParent: 4`、全局
   `maxManagedSessions: 3`（已占用 1 个父会话槽位，剩余 2 个全局进程槽位），准备 3 个互不相同的待 Spawn
   Bundle `b1..b3`。

## 测试步骤

1. 在实例 A 中，由 `consoleSession` 依次 Attach
   `s1`、`s2`、`s3`、`s4`（共 4 个活跃嵌入）。
2. 继续由 `consoleSession` 尝试第 5 个嵌入
   `openEmbed(consoleSession.id, { kind: "session", sessionId: s5.id })`。
3. 卸载其中一个嵌入（`detachEmbed` 释放 `s1` 句柄），再次尝试嵌入 `s5`。
4. 在实例 B 中，由 `consoleSession` 依次按 `kind: "target"` 临时 Spawn
   `b1`、`b2`（占满全局 3 个槽位），随后尝试临时 Spawn `b3`。

## 预期结果

1. 实例 A 中前 4 次嵌入全部成功，`consoleSession.childEmbedIds.size === 4`。
2. 第 5 次嵌入触发单父配额拦截，返回错误码
   `EMBED_QUOTA_EXCEEDED`，且不影响已有 4 个活跃嵌入。
3. 释放 `s1` 的 `embedId` 后配额释放，重新嵌入 `s5` 成功。
4. 实例 B 中 `b1`、`b2` 成功通过 `reserveCapacitySlot()`
   启动；第 3 个新 Spawn（`b3`）触发全局 `maxManagedSessions`
   容量上限保护并被拒绝，绝不突破全局进程上限，也不泄漏预占槽位。

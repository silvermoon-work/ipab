# TC-E07：临时 Spawn 干净子 Session 宽限期回收与宽限期内瞬时复用

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（生命周期、外部升级与回收策略）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 使用可控假时钟或短宽限配置
   `limits = resolveEmbedLimitsConfig({ ephemeralCleanupGraceMs: 1500 })`
   启动隔离测试 Daemon。
2. 已存在特权父会话 `consoleSession` 与绑定 `open-note` 的目标 Bundle
   `noteBundleUri`。

## 测试步骤

1. 调用
   `handle1 = await openEmbed(consoleSession.id, { kind: "target", target: noteBundleUri })`
   触发临时 Spawn（会话保持干净 `dirty: false`，无外部客户端附着）。
2. 调用
   `detachRes1 = await detachEmbed(consoleSession.id, { embedId: handle1.embedId })`（使用默认
   `graceMs = 1500`）。
3. 推进时钟 `500 ms`（宽限期内），验证子会话状态与
   `ephemeralLifecycle`；随后由同一父会话再次调用
   `handle2 = await openEmbed(consoleSession.id, { kind: "target", target: noteBundleUri })`。
4. 再推进时钟
   `2000 ms`（超过原宽限截止时间），验证原回收定时器已被取消且会话存活。
5. 调用
   `detachRes2 = await detachEmbed(consoleSession.id, { embedId: handle2.embedId })`，推进时钟
   `1500 ms` 使宽限期完整到期，检查子会话终态与关闭原因。

## 预期结果

1. 步骤 2 卸载返回
   `outcome: { kind: "grace-scheduled", deadlineMs }`（`deadlineMs`
   大于调用时刻约
   `1500 ms`）；此时子会话尚未终止，`ephemeralLifecycle.kind === "ephemeral-grace-pending"`
   且 `ownerSessionId === consoleSession.id`。
2. 步骤 3 在宽限期内同父重新附着：
   - 瞬时复用原进程（`handle2.childSessionId === handle1.childSessionId`，无二次启动）；
   - 原定时器被 `clearTimeout` 取消，`ephemeralLifecycle` 切回
     `{ kind: "ephemeral-active", ownerSessionId: consoleSession.id }`。
3. 步骤 4 超过原宽限时间后，子会话依然健康活跃（`status === "active"`）。
4. 步骤 5 再次卸载并等待 `1500 ms`
   宽限到期后，Daemon 自动对干净子会话执行优雅关闭：
   - 子会话进入终态 `"finished"`；
   - `reason.code === "embed_parent_cleanup"` 且 `reason.source === "daemon"`；
   - 进程已彻底退出，无僵尸子进程残留。

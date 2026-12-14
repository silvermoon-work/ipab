# TC-E08：父会话关闭或崩溃时临时子 Session 立即零宽限回收

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（生命周期、外部升级与回收策略）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon（默认 `ephemeralCleanupGraceMs: 1500`）。
2. 准备两个独立的特权父会话 `parentForClose` 与
   `parentForCrash`，以及一个已在外部运行的受管会话 `externalSession`。

## 测试步骤

1. 让 `parentForClose` 发起两项嵌入：
   - 按 `kind: "target"` 临时 Spawn 一个干净子会话 `ephemeralChild1`；
   - 按 `kind: "session"` Attach 到既有外部会话 `externalSession`。
2. 优雅关闭 `parentForClose`（`closeSession(parentForClose.id)`），在不等待
   `1500 ms` 宽限期的前提下立即检查 `ephemeralChild1` 与 `externalSession`
   的状态。
3. 让 `parentForCrash` 按 `kind: "target"` 临时 Spawn 一个干净子会话
   `ephemeralChild2`。
4. 模拟 `parentForCrash` 进程异常退出/崩溃（进入 `status: "crashed"`），立即检查
   `ephemeralChild2` 状态及所有关联 `embedId` 吊销情况。

## 预期结果

1. `parentForClose` 关闭时级联清理以 `graceMs = 0` 触发：
   - `ephemeralChild1` **立即**被优雅关闭（不进入
     `ephemeral-grace-pending`），终态为 `"finished"` 且
     `reason.code === "embed_parent_cleanup"`；
   - `externalSession` 仅解绑其 `embeddedViewports` 条目，**继续存活**不被关闭。
2. `parentForCrash` 崩溃时同样以 `graceMs = 0` 级联清理：
   - `ephemeralChild2` 立即优雅关闭且 `reason.code === "embed_parent_cleanup"`；
   - `parentForClose` 与 `parentForCrash` 名下全部 `embedId` 立即从
     `EmbedAttachment` 表清除，后续任何重放调用均返回 `EMBED_REVOKED` 或
     `EMBED_FORBIDDEN`。

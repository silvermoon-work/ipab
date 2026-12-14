# TC-E10：Open 临时子 Session 脏编辑关闭保护与非 Open/exec 会话直接干净关闭

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（生命周期、外部升级与回收策略）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon 与特权父会话 `consoleSession`。
2. 准备两类支持临时 Spawn 的目标：
   - Open 目标 `openNoteBundleUri`（`supportsOpenSave: true`，支持编辑产生
     `dirty: true` 与本地草稿 `pendingDraft`，并支持保存工具确认 Checkpoint）。
   - 非 Open / `exec` 目标（`supportsOpenSave: false`，无 Open 保存协议概念）。

## 测试步骤

1. **默认 `dirtyPolicy: "keep-detached"` 保护**：Spawn
   `openChild1`，通过工具调用写入未保存修改使其满足
   `supportsOpenSave === true && dirty === true`，调用
   `res1 = await detachEmbed(consoleSession.id, { embedId: h1.embedId, graceMs: 0 })`（不传
   `dirtyPolicy`，验证默认 `"keep-detached"`）。
2. **显式 `dirtyPolicy: "save"`**：Spawn `openChild2`，产生 `dirty === true`
   修改，调用
   `res2 = await detachEmbed(consoleSession.id, { embedId: h2.embedId, dirtyPolicy: "save", graceMs: 0 })`。
3. **显式 `dirtyPolicy: "discard"`**：Spawn `openChild3`，产生 `dirty === true`
   修改，调用
   `res3 = await detachEmbed(consoleSession.id, { embedId: h3.embedId, dirtyPolicy: "discard", graceMs: 0 })`。
4. **非 Open / `exec` 临时会话**：Spawn 非 Open 临时子会话
   `execChild`（`supportsOpenSave === false`），调用
   `res4 = await detachEmbed(consoleSession.id, { embedId: h4.embedId, graceMs: 0 })`（默认
   `dirtyPolicy: "keep-detached"`）。

## 预期结果

1. 步骤 1（Open 脏会话默认 `"keep-detached"`）：
   - 返回 `res1.outcome` 为 `{ kind: "kept-dirty-detached" }`；
   - 子会话**未被关闭或丢弃**，保持进程存活且状态转为
     `"detached"`，`ephemeralLifecycle` 升级为
     `{ kind: "managed" }`，未保存修改与 `pendingDraft` 完整保留。
2. 步骤 2（Open 脏会话 `"save"`）：
   - Daemon 先调用 Open 保存工具确认 Checkpoint，再优雅关闭子会话；
   - 返回 `res2.outcome` 严格等于 `{ kind: "closed" }`，**不包含**
     `confirmedCid` 键（`"confirmedCid" in res2.outcome === false`）；
   - 目标会话状态为 `"finished"`，且保存后的新 Checkpoint 已记录在会话历史中。
3. 步骤 3（Open 脏会话 `"discard"`）：
   - 跳过保存直接优雅关闭子会话，`reason.code === "embed_parent_cleanup"`；
   - 返回 `res3.outcome` 严格等于 `{ kind: "closed" }`（不含 `confirmedCid`）。
4. 步骤 4（非 Open / `exec` 临时会话）：
   - 因不满足 `supportsOpenSave && dirty`，无视默认 `"keep-detached"`
     直接干净关闭；
   - 返回 `res4.outcome` 严格等于 `{ kind: "closed" }`（不含
     `confirmedCid`），`reason.code === "embed_parent_cleanup"`。

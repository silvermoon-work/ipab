# TC-E09：外部客户端附着触发临时子 Session 永久升级为 managed

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（生命周期、外部升级与回收策略）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon，`ephemeralCleanupGraceMs: 1000`。
2. 准备两个特权父会话 `parentA` 与 `parentB`，以及三个可按 `kind: "target"`
   临时 Spawn 的 Bundle 目标 `bundle1`、`bundle2`、`bundle3`。

## 测试步骤

1. 由 `parentA` 分别按 `kind: "target"` 临时 Spawn
   `child1`、`child2`、`child3`（三者初始 `ephemeralLifecycle` 均为
   `{ kind: "ephemeral-active", ownerSessionId: parentA.id }`）。
2. 对 `child1` 调用外部 MCP
   viewport 附着（`registry.attachViewport(child1.id, "ext-vp-1")`），随后立即解绑
   `ext-vp-1`。
3. 对 `child2`
   模拟用户点击「独立窗口打开」触发浏览器客户端附着（`registry.attachBrowserClient(child2.id, "browser-1")`），随后关闭该浏览器标签页解绑
   `browser-1`。
4. 先卸载 `parentA` 对 `child3` 的嵌入使其进入
   `ephemeral-grace-pending`，再在宽限期内由另一父会话 `parentB` 对 `child3`
   发起 Attach，随后卸载 `parentB` 的嵌入。
5. 卸载 `parentA` 对 `child1`、`child2` 的嵌入，并关闭 `parentA`；推进时钟超过
   `3000 ms`，检查三个子会话的状态与 `ephemeralLifecycle`。

## 预期结果

1. 三种外部附着路径（外部 MCP
   viewport、独立浏览器客户端、另一父会话 Attach）均立即将对应子会话的
   `ephemeralLifecycle` **永久升级**为 `{ kind: "managed" }`，且
   `SessionReadOnlySnapshot.ephemeralOwnerSessionId` 变为 `null`。
2. `child3` 处于 `ephemeral-grace-pending` 时被 `parentB`
   Attach 后，原宽限回收定时器被立即 `clearTimeout` 取消，并升级为
   `{ kind: "managed" }`。
3. 即使上述外部客户端随后断开，且原创建者 `parentA` 执行 `detachEmbed`
   甚至彻底关闭，`child1`、`child2`、`child3` 均**不会被临时回收**（不触发
   `embed_parent_cleanup`），而是转为常规受管 `detached` 会话并按普通
   `idleTimer` 管理。

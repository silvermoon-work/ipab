# TC-E03：按 kind="target" 自动 Spawn 临时子 Session 与 reuseKey 复用

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（入口规范化与 Attach-or-Spawn 解析）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon，并在本地 Swarm 注册了一个 TID Schema 绑定默认 Open
   App（`open-note`）的 Artifact Bundle
   `noteBundleUri`，当前无任何会话打开该 Bundle。
2. 已另准备一个显式备选 Open App CID `overrideAppCid`（具备 `ui://` 视图）。
3. 已存在特权父会话 `consoleSession`（`embedDepth === 0`）。

## 测试步骤

1. 调用
   `openEmbed(consoleSession.id, { kind: "target", target: noteBundleUri })`（未指定
   `appCid`，`newSession` 默认 `false`），记录返回的 `handle1`。
2. 在 `handle1` 仍活跃时，再次调用
   `openEmbed(consoleSession.id, { kind: "target", target: noteBundleUri })`，记录返回的
   `handle2`。
3. 使用显式 `appCid: overrideAppCid` 调用
   `openEmbed(consoleSession.id, { kind: "target", target: noteBundleUri, appCid: overrideAppCid })`，记录返回的
   `handle3`。
4. 检查 `SessionRegistry` 中子进程数量、`reuseKey` 命中记录以及各子会话的
   `ephemeralLifecycle`。

## 预期结果

1. 第一次打开按 Bundle TID 自动解析默认 Open App 并 Spawn 新子进程：
   - `handle1.attachMode === "ephemeral_spawn"`、`handle1.uiKind === "mcp-app"`；
   - 目标子会话 `ephemeralLifecycle` 为
     `{ kind: "ephemeral-active", ownerSessionId: consoleSession.id }`；
   - 子会话 `embedDepth === 1`，`embeddedViewports` 包含 `handle1.embedId`。
2. 第二次以相同目标打开命中 `findReusableSession(reuseKey)` 复用同一子 Session：
   - `handle2.childSessionId === handle1.childSessionId`；
   - `handle2.embedId !== handle1.embedId`（每次附着独立签发新句柄）；
   - `handle2.attachMode === "attach"`；
   - 未额外启动第二个 `open-note` 进程，且原同父临时会话的 `ephemeralLifecycle`
     归属保持 `ownerSessionId: consoleSession.id`。
3. 显式传入 `appCid: overrideAppCid` 生成不同的
   `reuseKey`，独立 Spawn 备选 App 的子 Session：
   - `handle3.childSessionId !== handle1.childSessionId`；
   - `handle3.attachMode === "ephemeral_spawn"`；
   - 启动的 App CID 精确等于 `overrideAppCid`。

# TC-04-explicit-new-session-and-exec-excluded：显式新建绕过复用与 exec 会话排除复用

## 对应需求/技术规格

- 需求规格：架构归属与核心原则 2（`exec`
  不参与复用）；目标一第 4 条（显式新建独立会话）；验收标准 2、3
- 技术规格：`technical-spec/Supplemental.md` Q1（`newSession: true` 与
  `mode === "exec"` 不参与复用）

## 前置条件

1. 临时本地 Daemon 与 `SessionRegistry` 已初始化。
2. 存在可打开的 URI `ipab://local/demo/note` 与可执行独立 App
   `standaloneAppCid`。

## 操作步骤

1. 调用 `openSession({ target: "ipab://local/demo/note" })` 创建首个活跃 Open
   Session `s1`。
2. 传入 `newSession: true` 再次调用
   `openSession({ target: "ipab://local/demo/note", newSession: true })`，记录结果
   `s2`。
3. 连续两次调用 `execSession({ app: standaloneAppCid })`，分别记录结果 `e1` 与
   `e2`。
4. 检查所有已创建会话的 `sessionId`、`pid` 与 `mode`。

## 预期结果

1. 步骤 2 返回 `s2.reused === false`，且
   `s2.session.sessionId !== s1.session.sessionId`，两者拥有独立子进程与独立内存模型；`s1`
   保持活跃不受影响。
2. 步骤 3 中 `e1` 与 `e2` 的 `sessionId` 不同（均启动新独立进程），且不返回
   `reused: true`，`mode` 均为 `"exec"`。
3. 再次不传 `newSession` 打开 `ipab://local/demo/note` 时，仅匹配活跃的 `open`
   会话，绝不匹配任何 `exec` 会话。

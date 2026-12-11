# TC-01-uri-reuse-normalized：同一规范化 URI 命中活跃 Open Session 并自动复用

## 对应需求/技术规格

- 需求规格：目标一（同目标活跃 Open Session 自动复用 —
  URI 目标匹配规则）；验收标准 1
- 技术规格：`technical-spec/Supplemental.md`
  Q1（`OpenReuseKey`：`uri:${canonicalSwarmUrl}:${canonicalPath}::app:${appCid}`）、`technical-spec/Spec.md`
  Q6（`reused: true` 返回语义）

## 前置条件

1. 临时本地 Daemon 与 `SessionRegistry` 已初始化，本地默认 Swarm 别名 `local`
   指向规范 URL（如 `local://default` 或实际配置的 `canonicalSwarmUrl`）。
2. 目标路径 `/demo/note` 已绑定有效 Content Bundle（初始 CID 为
   `baseCid`），且该 Bundle 的 Schema 已关联默认可执行的 Open App（解析为
   `appCid`）。
3. 当前无任何活跃 Session。

## 操作步骤

1. 首次调用
   `SessionRegistry.openSession({ target: "ipab://local/demo/note" })`（未传
   `newSession`），记录返回的 `sessionId`、`pid`、`reused` 与 `reuseKey`。
2. 保持该 Session 处于 `active` 状态，使用等价别名/带尾随斜杠写法再次调用
   `SessionRegistry.openSession({ target: "ipab://local/demo/note/" })`。
3. 使用显式 `swarm` 参数与规范路径形式再次调用
   `SessionRegistry.openSession({ target: "/demo/note", swarm: "local" })`。
4. 通过 `SessionRegistry.listSessions()` 检查当前活跃会话列表与运行进程数量。

## 预期结果

1. 步骤 1 返回 `reused === false`，成功创建活跃 `open` Session（记录
   `sessionId = s1`），`session.bundleCid === baseCid`、`session.appCid === appCid`。
2. 步骤 2 与步骤 3 均命中 `s1`，返回 `reused === true` 且
   `session.sessionId === s1`。
3. 全程仅启动 1 个子进程（`pid` 不变），`listSessions()`
   中仅存在 1 个活跃 Session `s1`，且 `s1` 的内存状态与 `revision` 未被重置。

# 补充设计：单进程协调、缓存回退与错误兼容

本文档记录 `research-scope` 中由 Agent 补充调研的 2 个问题（Q3、Q8），与
[Spec.md](./Spec.md) 配套。

## Q3：Daemon 内 `HubClient`、`hub-cache` 与诊断数据库单进程协调

### 现状问题

- 多进程 CLI 场景下，各进程独立实例化 `HubClient`，并发读写
  `hub-swarms.json`、`hub-cache` 与
  `console-diagnostics.sqlite`，缺乏跨进程锁协调，容易出现配置覆盖、SQLite
  `SQLITE_BUSY` 锁竞争与缓存块写入冲突。

### 设计方案

1. **Daemon 单进程 `DaemonHubManager`（`apps/cli/src/daemon-hub.ts`）**：
   - 所有常规 Hub 操作收敛至常驻 Daemon 单进程后，进程内统一复用 `KeyedMutex`
     分域协调：
     - **注册表锁（`"hub-registry"`）**：串行化 `hub-swarms.json`
       的所有读-改-写（含 `join`/`connect`/`remove` 与 `onVerifiedHead`
       元数据刷新），配合临时文件原子 `rename`。
     - **缓存域锁（`"hub-cache:<url>\n<owner>"`）**：串行化同一 Hub 的已验证快照落盘与本地块缓存写入，避免并发写入同一缓存路径产生文件竞争。
     - **诊断日志单进程写入**：`console-diagnostics.sqlite`
       由 Daemon 进程集中写入（`recordDiagnosticEvent` /
       `recordHubHealthObservation`），消除多 CLI 进程抢占 SQLite 写锁的问题。
2. **已验证缓存离线只读回退与块桥接**：
   - 保留 `HubClient` 既有的离线只读回退能力：仅当本地存在经签名验证的
     `HubAuthority` + `HubHead` + `HubSnapshot`
     缓存且远端不可达（`HUB_UNAVAILABLE`）时，只读操作（`swarm status`、`fs ls`/`stat`/`cat`、`get`、`open`
     只读）返回缓存结果，并在结果中显式标记 `offline: true`（或既有回退字段）。
   - 任何写操作（`fs set`/`fs rm`/`publish`/`swarm profile`/App
     Session 保存写回）严禁离线降级，直接返回 `HUB_UNAVAILABLE`。
   - 为 `open` / `get` 提供“按需块桥接”：从 `HubClient`
     读取并通过本地 CID 哈希校验的块按需写入 Daemon `IpfsStore`，确保
     `openBundle` / `loadApp` 等组件无需感知底层是本地还是 Remote Hub。

## Q8：错误透传、退出码与既有接口兼容性

### 现状机制

- `daemon-protocol.ts` 定义的 `DaemonErrorPayload` 已包含
  `code`、`message`、`exitCode`、`phase`。
- `hub-cli.ts` 的 `wrapHubError` 将 Hub `409 PATH_CONFLICT` 映射为
  `exitCode = 3` 的 `HostError` 并拼装冲突路径与最新 `headCid`/`seq`。

### 设计方案

1. **结构化错误透传**：
   - 在 `DaemonErrorPayload` 与 `HostError` 上保持
     `code`、`message`、`exitCode`、`phase` 无损透传，并按需附加可选
     `details?: Record<string, unknown>`（向后兼容旧客户端）。
   - 将 `wrapHubError` 抽离为共享辅助函数供 Daemon 与免 Daemon `hub *`
     命令共同使用：
     - `409 PATH_CONFLICT` → HTTP
       `409`，`exitCode: 3`，`code: "PATH_CONFLICT"`，保留冲突摘要与
       `details: { conflicts, headCid, seq }`；
     - `401 UNAUTHORIZED` / `403 FORBIDDEN` → 对应 HTTP 状态码，`exitCode: 1`；
     - `HUB_UNAVAILABLE` → HTTP `503`，`exitCode: 1`；
     - `ALIAS_CONFLICT` → HTTP `409`，`exitCode: 1`。
2. **CLI 与 MCP 输出兼容**：
   - CLI `--json` 输出结构对
     `swarm status`/`members`/`profile`、`fs ls`/`stat`/`cat`/`set`/`rm`、`publish`、`get`
     保持与重构前字段兼容（如
     `mode: "hub"`、`alias`、`url`、`swarmId`、`authorityEpoch`、`seq`、`headCid`、`fsRootCid`
     等），避免破坏现有测试与脚本。
   - MCP Server 捕获 `HostError` 时返回 `isError: true`
     的标准文本/结构化内容，包含错误码、消息与冲突时的最新
     `headCid`/`seq`，便于 Agent 决策重试。

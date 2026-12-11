# 需求规格：由 IPAB Daemon 统一管理 Remote Hub Swarms

## 问题背景

当前客户端对 `local` Swarm 与自托管 Remote Hub Swarms 处于两套割裂的执行路径：

- **CLI 入口直连分叉**：`apps/cli/src/cli.ts` 在入口层直接拦截部分 Hub
  Swarm 命令（`swarm status`/`members`/`profile`、`fs ls`/`stat`/`cat`/`set`/`rm`、`publish`、`get`）走
  `runHubSwarmOperation` 直连远端 Hub 并直接读写本地 `hub-cache` 与
  `console-diagnostics.sqlite`，绕过了本地 `ipab daemon`。
- **Daemon 与 MCP 能力断层**：`ipab daemon`（含 `daemon-api.ts` 与 `ipab mcp`
  Server）目前仅对 Remote Hub 提供 `probeHub`
  健康观测，常规读写、块缓存协调、App 打开（`ipab open`）以及 MCP 工具（`fs_ls`、`fs_cat`、`fs_get`、`fs_set`、`fs_rm`、`swarm_status`、`swarm_members`
  等）尚未通过 Daemon 统一接管 Remote Hub Swarms。
- **维护与一致性隐患**：每新增或演进一个命令都容易在 CLI 白名单与 Daemon
  API 之间漏路由（如此前 `fs cat` 漏接 Hub 分支），且多进程直接并发操作
  `hub-cache` 与诊断数据库缺乏单进程协调。

## 目标与预期结果

1. **Daemon 成为本地与 Remote Hub Swarms 的统一、Swarm 中立运行时宿主**：
   - Daemon 统一管理多 Swarm（`local` 与已注册的 Remote Hub
     Swarms），包括 Remote Hub
     Swarms 的登记/移除、信任链校验、HEAD/块缓存（`hub-cache`）协调、已验证缓存的离线只读回退、常规读写（`fs ls`/`stat`/`cat`/`set`/`rm`、`publish`、`get`、`swarm status`/`members`/`profile`/`meta`/`sync`）及诊断观测，并收敛到 Daemon 回环 API（`/v1/swarms/*`）；
   - **Daemon 本身保持 Swarm 中立，不内置“默认 Swarm”语义**：默认 Swarm 是 CLI 层的概念（由 CLI 结合
     `--swarm`、URI 与当前默认配置解析后显式传给 Daemon），Daemon 仅按显式 Swarm 标识或完整
     `ipab://<swarm>/...` URI 路由操作。
2. **薄 CLI 与完整 MCP / App 覆盖**：
   - `ipab` CLI 回归统一的薄客户端定位，常规 Swarm 命令无论指向 `local`
     还是 Remote Hub，均经由同一套 Daemon
     API 执行，消除 CLI 侧手工维护的命令拦截白名单；
   - `ipab mcp`（Daemon MCP Server）的所有既有 Swarm / FS /
     Session 工具（`swarm_list`、`swarm_status`、`swarm_members`、`swarm_meta`、`swarm_sync`、`fs_ls`、`fs_stat`、`fs_cat`、`fs_get`、`fs_set`、`fs_rm`、`session_open`
     等）能够无缝操作已接入的 Remote Hub Swarms，与 `local`
     Swarm 行为一致；同时按需补充对应的 Swarm 管理 MCP 工具（如 Remote
     Hub 接入/连接/移除等，具体工具清单在 `technical-spec` 定稿）；
   - `ipab open` / App Session 能够基于 Daemon 统一解析、读取并**保存写回**
     Remote Hub Swarm 内容，写回逻辑（包括显式/自动写回与冲突处理语义）与
     `local` Swarm 保持一致，同时保留既有显式联网与本地 CID 自验证安全边界。
3. **保留必要的无状态/免 Daemon 边界**：
   - 明确哪些命令仍保持免 Daemon（如
     `--help`/`--version`、`doctor`、以及无需常驻状态或 Owner 独立本地运维的
     `hub ui` / 显式 `--url --owner` 远程管理命令，具体边界在 `technical-spec`
     定稿）。

## 范围与非目标

### 范围

- 将 Remote Hub Swarm 注册管理、`HubClient` 与 `hub-store` / `hub-cache`
  读写协调纳入
  `ipab daemon`（`daemon-api.ts`、`daemon-client.ts`、`daemon-protocol.ts`），同时保持 Daemon 的 Swarm 中立性（默认 Swarm 仅由 CLI 解析）。
- 统一 `ipab` CLI 对 `local` 与 Remote Hub
  Swarms 的调用路径，移除 CLI 侧重复分叉逻辑。
- 打通 `ipab open` / App Session 对 Remote Hub
  Swarms 的统一读取与写回链路，使其行为与 `local` Swarm 一致。
- 让 `ipab mcp` 既有 Swarm / FS / Session 工具全面支持 Remote Hub
  Swarms，补充对应的 Swarm MCP 工具，并完善 Daemon 状态面板对 Remote
  Hub 的可观测性。
- 补齐单测、集成测试与文档更新。

### 非目标

- 不改变独立 `@ipab/hub`（`ipab-hub`）服务端的 `/v1/*` 线缆协议或部署形态。
- 不在本 Idea 中实现多 Hub P2P 同步与切主（归属
  `backbone-hub-failover`）或服务端检索索引（归属 `hub-fs-api`）。

## 验收标准

1. **Daemon Swarm 中立且 CLI 统一走 Daemon**：Daemon
   API 不依赖隐式默认 Swarm，按显式 Swarm 引用或 `ipab://<swarm>/...`
   URI 路由；CLI 负责解析默认 Swarm，对已接入的 Remote Hub Swarm 执行
   `fs ls`/`stat`/`cat`/`set`/`rm`、`publish`、`get`、`swarm status`/`members`/`profile`
   等均经由 Daemon API 完成，不再依赖 CLI 侧特例分叉。
2. **`ipab open` / App Session 读写一致**：通过 `ipab open` 或 `session_open`
   打开 Remote Hub Swarm 中的内容，能够通过 Daemon 统一读取并在编辑保存后按与
   `local` Swarm 一致的逻辑写回 Remote Hub（含 CID 本地自验证与冲突反馈）。
3. **MCP 工具打通 Remote Hub 并补齐 Swarm 工具**：通过 `ipab mcp` 调用
   `swarm_list`、`swarm_status`、`swarm_members`、`swarm_meta`、`swarm_sync`、`fs_ls`、`fs_stat`、`fs_cat`、`fs_get`、`fs_set`、`fs_rm`、`session_open`
   及新增的对应 Swarm MCP 工具可直接操作 Remote Hub Swarm 并执行本地 CID 校验。
4. **无并发冲突与全仓门禁通过**：Daemon 单进程协调
   `hub-cache`、`hub-swarms.json` 与 `console-diagnostics.sqlite`
   无文件锁/目录校验冲突，保留已验证缓存的离线只读回退能力，且根 `pnpm check`
   全绿通过。

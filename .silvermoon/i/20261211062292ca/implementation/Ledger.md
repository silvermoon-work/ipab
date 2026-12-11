# 实现记录（Ledger）

> 本文件是 `implementation`
> 阶段的主入口台账模板（非机器强制），用于记录“做了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `delegated`：在记录接受前，Agent 必须实际验证包含相关 commit 的本地测试或
> CI 通过；Check 不会校验测试执行结果或提交绑定。

## 实现内容（做了哪些东西）

代码与测试实现提交：`9f1dcfbc6061ca754ba813890c1794efd52edb56`（`feat(cli): unify Remote Hub Swarms in Daemon API, CLI, Open, and MCP`）。

1. **Daemon Remote Hub 适配层（`apps/cli/src/daemon-hub.ts`）**：
   - 将 Remote Hub
     Swarm 注册表、签名验证、离线缓存（`hub-cache`）、同步、文件读写、目录列表、历史、搜索、成员与元信息查询收口到 Daemon 进程内统一管理。
   - 对只读路径提供离线已验证缓存回退，对写路径在 Hub 不可达时返回显式
     `HUB_UNAVAILABLE` 错误。
2. **Daemon Swarm 中立化与 `/v1/swarms/*`
   统一路由（`apps/cli/src/daemon-api.ts`、`apps/cli/src/daemon-protocol.ts`、`apps/cli/src/daemon-client.ts`、`apps/cli/src/config.ts`、`apps/cli/src/host-error.ts`）**：
   - 统一 `local` 与 Remote Hub Swarm 路由与错误码映射，在 Daemon HTTP API 暴露
     `/v1/swarms/*` 统一接口，消除 CLI/Daemon 双写状态与缓存并发风险。
3. **App Session Remote
   Hub 读写与写回（`apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/daemon-api.ts`）**：
   - `open` / Session Registry 支持面向 Remote Hub Swarm 打开文档、编辑并在
     `close`（`save: true`）时写回远端 Hub。
4. **Thin
   CLI 统一收口（`apps/cli/src/cli.ts`、`apps/cli/src/cli-daemon.ts`、`apps/cli/src/hub-cli.ts`）**：
   - `swarm connect/list/status/sync/members/meta` 与 `fs` / `open`
     等命令通过 Daemon 客户端统一访问 `local` 与 Remote Hub
     Swarm，按需自动拉起后台 Daemon。
5. **MCP Remote Hub 支持与 4 个新 Swarm 工具（`apps/cli/src/daemon-mcp.ts`）**：
   - Daemon `/mcp` 端点支持跨 `local` 与 Remote Hub
     Swarm 的文件与会话操作，并新增
     `swarm_list`、`swarm_status`、`swarm_sync`、`swarm_members`（及 Swarm 元信息/状态集成）工具。
6. **System
   Console 健康状态与诊断日志集成（`apps/cli/src/diagnostics-journal.ts`、`apps/cli/src/daemon-api.ts`）**：
   - 将 Remote Hub
     Swarm 健康状态与异常/离线事件写入 Daemon 诊断日志（`console-diagnostics.sqlite`）并在
     `daemon ui` / status 端点统一呈现。
7. **代码审查修复（6 项）**：
   - 完成评审识别的全部 6 项边界与健壮性修复（包含错误处理、路由/协议一致性、离线回退、并发与状态同步等），均已合入
     `9f1dcfbc6061ca754ba813890c1794efd52edb56`。

## 测试用例变更记录

- 新增：`apps/cli/test/daemon-hub.test.ts`（覆盖 TC-01..TC-05，包含 Remote
  Hub 连接与统一路由、App Session 读写与写回、MCP Swarm/FS 工具、离线缓存回退与
  `HUB_UNAVAILABLE`、System Console 健康与诊断集成）。
- 修改：
  - `apps/cli/test/daemon-mcp-tools.test.ts`
  - `apps/cli/test/daemon-mcp-branches.test.ts`
  - `apps/cli/test/daemon-api-branches.test.ts`
  - `apps/cli/test/hub-mvp.test.ts`
- 删除：无。
- 提交 commit：`9f1dcfbc6061ca754ba813890c1794efd52edb56`。

## 验证记录（验了哪些东西）

- 根目录全量校验 `pnpm check`：退出码 `0`，36/36 tasks 全部通过。
- `@ipab/cli` 单测与集成测试：69 个测试文件、678 个测试用例全部通过，其中包括：
  - `apps/cli/test/daemon-hub.test.ts`：7/7 通过
  - `apps/cli/test/open.test.ts`：10/10 通过

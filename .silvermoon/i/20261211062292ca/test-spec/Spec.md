# 测试规格（索引）

## 公共测试环境与前置条件

- Node.js `>=22.20.0`，隔离的临时 `stateDir`（无共享 `~/.ipab` 污染）。
- 测试内使用 `@ipab/hub` 提供的本地内存/临时目录 Hub HTTP 服务（`127.0.0.1`
  随机端口）以及 `DaemonService` / `serveDaemon` 回环实例。

## 实现测试（自动化）

- **Daemon Swarm 中立化与 Hub 注册表协调**
  - [TC-01：Daemon Swarm 中立路由与 Hub 注册表协调](./cases/TC-01.md)
  - [TC-02：Daemon 单进程协调 hub-cache、离线只读回退与错误透传](./cases/TC-02.md)
- **CLI 薄客户端统一路由与免 Daemon 边界**
  - [TC-03：CLI 常规 Hub 命令统一走 Daemon 且保留免 Daemon 边界](./cases/TC-03.md)
- **`ipab open` / App Session Remote Hub 读写与写回**
  - [TC-04：App Session 打开 Remote Hub 内容并保存写回](./cases/TC-04.md)
- **Daemon MCP Server 与 System Console 可观测性**
  - [TC-05：Daemon MCP 工具操作 Remote Hub 及新增 Swarm 管理工具](./cases/TC-05.md)

## 部署测试（端到端／手工）

- **真实 Daemon + 自托管 Hub 端到端闭环**
  - [TC-06：本地真实 Daemon 连接自托管 ipab-hub 端到端联调](./cases/TC-06.md)

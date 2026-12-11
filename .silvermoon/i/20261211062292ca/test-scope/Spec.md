# 测试范围

## 实现测试（自动化）

- **Daemon Swarm 中立化与 Hub 注册表协调**
  - **Swarm 中立路由与注册管理**
    - `TC-01：Daemon Swarm 中立路由与 Hub 注册表协调`：验证 Daemon 不隐式注入默认 Swarm、`GET /v1/swarms`
      统一返回 `local` 与 Remote Hub、以及 `hub/join`、`hub/connect`、`remove`
      的 alias 冲突与单调元数据持久化。
  - **并发读写与离线只读回退**
    - `TC-02：Daemon 单进程协调 hub-cache、离线只读回退与错误透传`：验证多请求并发经 Daemon 读写 Remote
      Hub 无锁冲突、远端不可达时已验证缓存可只读回退而写操作直接拒绝，且
      `PATH_CONFLICT` 透传退出码 `3`。
- **CLI 薄客户端统一路由与免 Daemon 边界**
  - **统一 CLI 命令经 Daemon 执行**
    - `TC-03：CLI 常规 Hub 命令统一走 Daemon 且保留免 Daemon 边界`：验证
      `swarm list/use/status/members/profile`、`fs ls/stat/cat/set/rm`、`publish`、`get`
      统一经 Daemon API 执行，且 `doctor` / `hub ui` / 显式 `--url --owner`
      远程管理不启动 Daemon。
- **`ipab open` / App Session Remote Hub 读写与写回**
  - **打开与保存写回**
    - `TC-04：App Session 打开 Remote Hub 内容并保存写回`：验证
      `POST /v1/sessions/open` 解析并桥接 Remote Hub 块后正常加载，编辑关闭带
      `save: true` 与 `publishTarget` 时按与本地一致语义写回 Remote
      Hub 并正确处理并发冲突。
- **Daemon MCP Server 与 System Console 可观测性**
  - **MCP 工具打通与新增 Swarm 工具**
    - `TC-05：Daemon MCP 工具操作 Remote Hub 及新增 Swarm 管理工具`：验证
      `swarm_list`/`swarm_status`/`swarm_members`/`swarm_meta`/`swarm_sync`、`fs_ls`/`fs_stat`/`fs_cat`/`fs_get`/`fs_set`/`fs_rm`、`session_open`
      及新增 `swarm_join`/`swarm_connect`/`swarm_remove`/`swarm_profile_update`
      与 System Console 健康观测。

## 部署测试（端到端／手工）

- **真实 Daemon + 自托管 Hub 端到端闭环**
  - **CLI + MCP + App Session 联合验收**
    - `TC-06：本地真实 Daemon 连接自托管 ipab-hub 端到端联调`：启动本地
      `ipab-hub serve` 与
      `ipab daemon`，端到端验证 CLI 接入、文件读写、`ipab open`
      编辑写回、`ipab mcp` 工具调用及 Daemon 状态面板观测。

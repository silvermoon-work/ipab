# 调研范围

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                                         |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | 1. **Daemon Swarm 中立化与 CLI 默认 Swarm 解析契约**：Daemon 回环 API（`/v1/swarms/*`、`/v1/open` 等）与 MCP Server 应如何接收显式 Swarm 引用或 `ipab://<swarm>/...` URI，同时让 CLI 统一负责默认 Swarm 解析并兼容既有配置？                                     |
| [x]      | 2. **Remote Hub 注册表与元数据存储收敛**：`hub-swarms.json` 的读写、alias 冲突校验、`knownAuthorityEpoch` 与最新 HEAD（`lastSeq` / `lastHeadCid`）持久化应如何在 Daemon 内统一管理，并与 `swarm list`/`use`/`remove`/`join`/`connect` 协同？                     |
| [ ]      | 3. **Daemon 内 `HubClient`、`hub-cache` 与诊断数据库单进程协调**：Daemon 应如何协调 `HubClient`、`hub-cache`（含已验证缓存的离线只读回退）与 `console-diagnostics.sqlite`，避免并发读写冲突与目录校验问题？                                                      |
| [x]      | 4. **CLI 命令统一路由与免 Daemon 边界划分**：哪些命令应全面收敛至 Daemon API（移除 `cli.ts` 中的 `runHubSwarmOperation` 白名单），哪些命令（如 `--help`/`--version`、`doctor`、`hub ui`、显式 `--url --owner` 远程管理、无状态构建/检查）应保持免 Daemon？       |
| [x]      | 5. **`ipab open` / App Session 对 Remote Hub 的统一读取与写回链路**：App Session 打开 Remote Hub 中的 Bundle/文件，以及保存后通过 `publishTarget` / 自动写回提交到 Remote Hub（含 CID 本地自验证与 `PATH_CONFLICT` 处理）应如何与 `local` Swarm 保持同一套逻辑？ |
| [x]      | 6. **Daemon MCP Server 打通 Remote Hub 与新增 Swarm MCP 工具设计**：既有 MCP 工具（`swarm_*`、`fs_*`、`session_open` 及关联的 `app_*`/`template_*`/`skill_*`）如何无缝支持 Remote Hub Swarm，以及需要新增哪些 Swarm 管理 MCP 工具及其参数与安全边界？            |
| [x]      | 7. **Daemon 状态面板（System Console）与可观测性**：Daemon 状态面板与诊断事件流如何统一展示 `local` 与 Remote Hub Swarms 的健康、缓存/离线回退状态与读写观测？                                                                                                   |
| [ ]      | 8. **错误透传、退出码与既有接口兼容性**：Remote Hub 错误（如 `PATH_CONFLICT` 退出码 3、鉴权失败 `401/403`、离线不可达）经 Daemon API / `daemon-protocol` / CLI / MCP 透传时，如何保持既有退出码、错误码与 `--json` 输出兼容？                                    |

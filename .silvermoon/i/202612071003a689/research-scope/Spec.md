# 调研范围：将 IPAB Daemon 整体作为常驻 MCP Server

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | 7 域静态 MCP 工具接口（`Swarms`、`File System`、`Sessions`、`Profile` 以及 `Apps (Registry)`、`Templates`、`Skills`）的命名规范、职责边界与核心入参／出参契约如何设计？ |
| [x]      | 静态 `Sessions` 元工具（打开、列举、检视、转发调用、唤起视图、显式关闭）如何发现、描述并路由不同 App 的领域工具与参数校验？                                             |
| [x]      | 在保持工具集静态的前提下，MCP Native Frame（`ui://` 资源声明、宿主能力协商与 iframe 交互）如何通过 Daemon 接入不同 Agent Host，并与本地 Web UI 共存及无损降级？         |
| [x]      | Session 显式生命周期协议（`active`／`detached`／异常退出态，以及显式关闭时的 `finish`／`discard` 选择）如何在 MCP 与 CLI 间保持一致？                                   |
| [x]      | 终端 `ipab open` 与 MCP `session_open` 启动的 App 会话如何在 Daemon 内统一注册，并支持跨终端／跨宿主发现与接管？                                                        |
| [ ]      | 薄 stdio 代理（`ipab mcp`）与常驻 Daemon 回环 `/mcp` 之间如何实现按需冷启动、受保护端点与凭据发现，以及 Daemon 重启后的自动重连？                                       |
| [ ]      | Daemon 回环 `/mcp` 端点如何复用并强化 `Host`／`Origin`／`Bearer` 安全边界，以及如何与 Daemon 空闲退出策略协同而不误杀活跃或脱管 Session？                               |
| [ ]      | 如何在保持 `@ipab/open-sdk` 侧 App 零改动的前提下，将 M2 路由层平滑收口至 Daemon Session Registry，并与 M3-b `runtime-session-console` 共享运行态数据源？               |

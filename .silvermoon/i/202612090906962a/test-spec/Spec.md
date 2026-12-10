# 测试规格（索引）：Phase 2 — `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化

## 公共测试环境与前置条件

- Node.js 版本符合根目录 `.node-version`，依赖通过 `pnpm install` 安装；
- Phase 1（`@ipab/app-sdk` 与 `ContextServer` 通用子通道）已合入基线；
- 自动化测试通过 Vitest 单次运行（`pnpm test` /
  `pnpm check`），真实进程 E2E 在隔离临时 `state-dir` 中运行。

## 实现测试（自动化）

- **`@ipab/mcp-apps-sdk` 服务端与 IPC Transport**
  - [TC-01：IpabChannel Transport 双向传输与关闭语义](./cases/TC-01.md)
  - [TC-02：defineMcpApp 零双轨声明与 Layer 0 资产读取](./cases/TC-02.md)
  - [TC-03：startMcpApp 零端口启动与版本/取消回滚](./cases/TC-03.md)
- **`@ipab/mcp-apps-sdk/view` 纯浏览器视图客户端**
  - [TC-04：纯浏览器视图客户端握手、工具/资源调用与卸载](./cases/TC-04.md)
- **`IPAB Daemon` `ContextServer` `"ipab.mcp"` 子通道与 `SessionRegistry`**
  - [TC-05：Daemon ContextServer ipab.mcp 零端口接入与 stdout 保真](./cases/TC-05.md)
  - [TC-06：并行同名会话隔离与 visibility 双向强制校验](./cases/TC-06.md)
  - [TC-07：extensions 能力字段、工具引用视图发现与普通退出归因](./cases/TC-07.md)
- **`Session Shell` 协议保真与离线 CSP 边界**
  - [TC-08：Session Shell 内层握手版本校验与能力交集协商](./cases/TC-08.md)
  - [TC-09：首次挂载输入/结果有界缓存、解包重放与同视图复用](./cases/TC-09.md)
  - [TC-10：_meta 全链路保真与绑定会话内 resources/read 严格隔离](./cases/TC-10.md)
  - [TC-11：Session Shell 离线自包含 CSP 边界与渐进增强回退](./cases/TC-11.md)

## 部署测试（端到端／手工）

- **独立零端口非 Open 示例 App 与全量验证**
  - [TC-12：零端口非 Open 示例 App 端到端协作与仓库全量检查](./cases/TC-12.md)

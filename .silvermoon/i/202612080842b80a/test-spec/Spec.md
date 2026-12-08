# 测试规格（索引）：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。本文件承接
> [test-scope/Spec.md](../test-scope/Spec.md)
> 的分组结构，逐条链接至独立用例规格文件。

## 公共测试环境与前置条件

- Node.js `v26.14.0` 与 `pnpm`
  工作区依赖已安装，测试运行器为 Vitest（前端组件测试使用 `jsdom` 环境）。
- 测试均在隔离夹具或模拟宿主（`McpAppViewClient` /
  `createSessionHostController`）中运行，不发起真实外网请求。
- 手工部署验收（TC-12）需在已配置 IPAB Daemon MCP Server 的真实 VS Code MCP
  App 宿主中执行。

## 实现测试（自动化）

- **焦点上下文格式化（`bundles/swarm-explorer/src/web/focus-context.ts`）**
  - [TC-01：v7 根与子目录无选中项格式化](./cases/TC-01.md)
  - [TC-02：v7 选中 Folder / File / Bundle 格式化](./cases/TC-02.md)
  - [TC-03：本地 Inspect 后的 Artifact 与 Bundle 元数据补充](./cases/TC-03.md)
  - [TC-04：v5–v6 名称选中与未选中格式化](./cases/TC-04.md)
- **共享 UI 焦点状态联动（`Explorer.tsx` 与 `FileBrowser.tsx`）**
  - [TC-05：v7 目录切换、条目选中与再次点击取消选中](./cases/TC-05.md)
  - [TC-06：根快照切换防脏中间态与零网络访问](./cases/TC-06.md)
  - [TC-07：v5–v6 选中/取消选中、本地 Inspect 补充与独立 Web UI 兼容](./cases/TC-07.md)
- **MCP App 入口同步与清理（`bundles/swarm-explorer/src/web/mcp-view.tsx`）**
  - [TC-08：焦点同步调度、同内容去重与宿主拒绝容错](./cases/TC-08.md)
  - [TC-09：组件卸载清理与 teardown 边界](./cases/TC-09.md)
- **Daemon 外壳透传链路（`apps/cli/src/daemon-mcp-shell.ts`）**
  - [TC-10：ui://ipab/session-host 透传 Swarm Explorer 焦点与清空载荷](./cases/TC-10.md)

## 部署测试（端到端／手工）

- **内置 CAR 打包与 CLI 集成验证**
  - [TC-11：重新构建 @ipab/swarm-explorer 与内置 app.swarm-explorer.car 自测](./cases/TC-11.md)
- **VS Code MCP App 真实宿主人工验收**
  - [TC-12：VS Code MCP App 视图中焦点同步与目录/取消选中人工验收](./cases/TC-12.md)

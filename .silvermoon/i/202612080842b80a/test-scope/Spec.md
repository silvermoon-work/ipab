# 测试范围：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。

## 实现测试（自动化）

- **焦点上下文格式化（`bundles/swarm-explorer/src/web/focus-context.ts`）**
  - **v7 UnixFS 视图格式化**
    - `TC-01：v7 根与子目录无选中项格式化`：验证根目录 `/` 与子目录 `/<path>`
      在未选中条目时输出
      `[IPAB Focus Context]`、`rootCid`、`directoryPath`、`directoryCid`、`selectionState: none`
      且不包含选中字段。
    - `TC-02：v7 选中 Folder / File / Bundle 格式化`：验证选中目录、文件与 Bundle 时输出准确的
      `selectionPath`、`selectionName`、`selectionKind`、`selectionCid` 及同构
      `structuredContent`。
    - `TC-03：本地 Inspect 后的 Artifact 与 Bundle 元数据补充`：验证仅在本地已有
      `inspection` 时输出 `selectionKind: artifact`、`artifactPayloadCid` 与
      `bundleTitle`。
  - **v5–v6 扁平 Names 视图格式化**
    - `TC-04：v5–v6 名称选中与未选中格式化`：验证旧版 State 输出
      `stateVersion`、`directoryPath: "/"`、省略 `directoryCid`
      及准确 Name 选中信息。
- **共享 UI 焦点状态联动（`Explorer.tsx` 与 `FileBrowser.tsx`）**
  - **v7 文件浏览器交互**
    - `TC-05：v7 目录切换、条目选中与再次点击取消选中`：验证选中条目、再次点击取消选中、切换目录清空选中项时
      `onFocusChange` 实时更新且无旧选中项残留。
    - `TC-06：根快照切换防脏中间态与零网络访问`：验证切换 `snapshot.cid`（Hub /
      View current State
      / 新 snapshot）当次即重置目录与选中态，且焦点变化全过程不发起任何网络请求。
  - **v5–v6 与独立 Web UI 隔离**
    - `TC-07：v5–v6 选中/取消选中、本地 Inspect 补充与独立 Web UI 兼容`：验证 v5–v6 焦点同步与本地 Inspect 刷新，同时验证未传
      `onFocusChange` 时独立 Web UI 行为不变。
- **MCP App 入口同步与清理（`bundles/swarm-explorer/src/web/mcp-view.tsx`）**
  - **防抖、去重与生命周期清理**
    - `TC-08：焦点同步调度、同内容去重与宿主拒绝容错`：验证 `McpExplorer` 通过
      `scheduleModelContext`
      同步焦点、相同焦点去重跳过、宿主拒绝更新不影响正常浏览。
    - `TC-09：组件卸载清理与 teardown 边界`：验证卸载时先调用
      `updateModelContext(null)` 清空上下文再 `close()`，以及
      `ui/resource-teardown` 时不误发无效请求。
- **Daemon 外壳透传链路（`apps/cli/src/daemon-mcp-shell.ts`）**
  - **Session Host 转发验证**
    - `TC-10：ui://ipab/session-host 透传 Swarm Explorer 焦点与清空载荷`：验证
      `[IPAB Focus Context]` 与 `{ content: [] }`
      清空请求经由外壳完整透传至外层宿主并回传结果。

## 部署测试（端到端／手工）

- **内置 CAR 打包与 CLI 集成验证**
  - **构建与隔离自测**
    - `TC-11：重新构建 @ipab/swarm-explorer 与内置 app.swarm-explorer.car 自测`：验证构建产物与 CLI 内置 Explorer
      App 一致，自动化套件与根 `pnpm check` 全量通过。
- **VS Code MCP App 真实宿主人工验收**
  - **用户端到端交互验收**
    - `TC-12：VS Code MCP App 视图中焦点同步与目录/取消选中人工验收`：在真实 VS
      Code 宿主中打开 Swarm Explorer，操作选中 Folder / File /
      Bundle、切换目录、取消选中并确认 Agent 在下一轮对话中直接感知最新焦点且无旧选中残留。

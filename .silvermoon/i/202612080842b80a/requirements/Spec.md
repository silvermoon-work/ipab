# 需求规格：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。

## 问题背景

Swarm Explorer 已支持在支持 `io.modelcontextprotocol/ui` 的 Agent 宿主（如 VS
Code）中作为原生 MCP App 渲染，且 Daemon 外壳 `ui://ipab/session-host` 已透传
`ui/update-model-context` 通知。但当前 Swarm
Explorer 前端（`bundles/swarm-explorer/src/web/mcp-view.tsx`）仅通过工具调用与主题跟随接入宿主，未将用户当前浏览的目录与选中的 Folder
/ File /
Bundle 条目同步到模型上下文。用户在界面中点击某个 Folder 或文件后，Agent 无法直接感知用户的当前焦点，必须由用户手动口述或复制路径与 CID。

## 目标与预期结果

用户在 Swarm Explorer 的 MCP App 视图中浏览目录或选中条目时，前端自动通过
`ui/update-model-context` 向宿主同步精简、结构化的只读焦点上下文（类似 Open
Note 的 `[IPAB Focus Context]`），使 Agent 能够即时感知：

1. 当前正在浏览的固定根快照信息（应用标识、根 State/Filesystem
   CID、只读标记与当前目录路径）。
2. 当前选中的条目信息（若已选中）：条目相对路径、名称、类型（Folder / File /
   Bundle / Artifact 等）及准确目标 CID（如有）。
3. 切换目录、切换选中项、取消选中或通过显式 Hub 视图切换根快照后，上下文随之更新，不残留过时的路径或 CID。

## 范围与非目标

### 包含

- `bundles/swarm-explorer`
  的共享 UI 组件暴露当前目录与选中条目的只读焦点状态变化。
- `bundles/swarm-explorer` 的 MCP App 入口将焦点状态通过
  `@ipab/open-sdk/mcp-apps/view` 的 `updateModelContext`
  同步给宿主，并做好去重、节流与卸载清理。
- 仅传递当前可见/已加载的只读元数据，保持离线浏览语义。
- 重新构建 `@ipab/swarm-explorer` 与 `@ipab/cli` 内置
  `app.swarm-explorer.car`，补齐单元与宿主链路测试。

### 非目标

- 不因焦点变化自动触发任何远端网络请求、Hub HEAD 检查、内容读取或本地 Pin。
- 不改变 Swarm Explorer 的只读边界或引入写操作。
- 不修改普通浏览器 Web UI（非 MCP Apps 宿主）的交互行为。
- 不在本 Idea 中扩展其他 App（如 Template Viewer / System
  Console）的上下文协议。

## 验收标准

1. 在 MCP App 视图中打开 Swarm
   Explorer 并选中任意 Folder、File 或 Bundle 后，Agent 在下一轮对话中可直接感知当前目录路径以及选中项的名称、路径、类型与 CID。
2. 切换目录或取消选中后，模型上下文同步更新为最新焦点，不出现旧选中项残留。
3. 焦点同步全过程不发起任何网络访问，不影响独立 Web UI 的正常使用。
4. 自动化测试覆盖焦点上下文格式、去重与切换/清空行为，根 `pnpm check`
   通过，并在真实 VS Code MCP App 宿主中完成人工验收。

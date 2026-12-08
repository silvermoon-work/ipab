# 核心设计：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。本文件回应
> [research-scope/Spec.md](../research-scope/Spec.md)
> 中标记为「用户关注」的 4 个核心问题；其余补充设计见
> [Supplemental.md](./Supplemental.md)。

## 用户关注的问题（调研结果）

### 问题 1：焦点上下文的文本格式与结构化载荷设计

参照 `bundles/open-note/src/mcp-view.ts` 的 `[IPAB Focus Context]` 约定与
`@ipab/open-sdk/mcp-apps/view` 的 `McpAppModelContextParams` 契约，Swarm
Explorer 每次焦点同步同时提供人类/模型易读的 `content` 文本块与机器可读的
`structuredContent` 对象。

#### 1.1 文本格式（`content: [{ type: "text", text }]`）

- 始终包含固定头部与当前视图上下文：
  ```text
  [IPAB Focus Context]
  app: ipab-swarm-explorer
  readOnly: true
  stateVersion: 7
  rootCid: <snapshot.cid>
  directoryPath: /notes/2026
  directoryCid: <currentDirectory.cid>
  selectionState: selected
  selectionPath: notes/2026/plan
  selectionName: plan
  selectionKind: bundle
  selectionCid: <targetCid>
  ```
- 字段规则：
  - `app`：固定为 `ipab-swarm-explorer`（与 `connectMcpAppView` 的
    `appInfo.name` 一致）。
  - `readOnly`：固定为 `true`。
  - `stateVersion`：`snapshot.state.v`（`7`、`6` 或 `5`）。
  - `rootCid`：当前固定根快照 `snapshot.cid`（v7 为根 State/Filesystem
    CID，v5–v6 为 State CID）。
  - `directoryPath`：
    - v7 文件浏览器：根目录表示为 `/`；子目录表示为 `/<relativePath>`（如
      `/notes/2026`）。
    - v5–v6 扁平 Names 视图：固定为 `/`。
  - `directoryCid`：仅当 v7 且当前目录 CID 存在时输出。
  - `selectionState`：有选中项时为 `selected`，无选中项时为 `none`。
  - 选中项字段（**仅当 `selectionState: selected`
    时输出，未选中时完全省略，杜绝旧路径或旧 CID 残留**）：
    - `selectionPath`：选中条目的相对路径（如 `notes/2026/plan`）。
    - `selectionName`：选中条目的显示名称（v7 为
      `entry.name`，v5–v6 为路径末段）。
    - `selectionKind`：`folder` | `file` | `bundle` | `artifact` | `name`。
      - 若已本地加载 `inspection` 且含 `artifact` 字段 → `artifact`；
      - 否则若来自 v7 `FileBrowser`：`directory` → `folder`，`bundle` →
        `bundle`，`file` → `file`；
      - 否则若已本地加载 `inspection` → `bundle`；
      - 否则（v5–v6 未 inspect 的 Name）→ `name`。
    - `selectionCid`：当前选中条目的准确目标 CID（`selectedEntry?.cid ?? snapshot.state.names[selected]`）。
    - `artifactPayloadCid`：仅当本地已加载 `inspection` 且
      `inspection.cid !== selectionCid` 时输出。
    - `bundleTitle`：仅当本地已加载 `inspection` 且 `inspection.title.trim()`
      非空时输出。

#### 1.2 结构化载荷（`structuredContent`）

```ts
{
  kind: "ipab-focus-context",
  app: "ipab-swarm-explorer",
  readOnly: true,
  stateVersion: focus.stateVersion,
  rootCid: focus.rootCid,
  directoryPath: focus.directoryPath,
  ...(focus.directoryCid ? { directoryCid: focus.directoryCid } : {}),
  selection: focus.selection
    ? {
        path: focus.selection.path,
        name: focus.selection.name,
        kind: focus.selection.kind,
        cid: focus.selection.cid,
        ...(focus.selection.artifactPayloadCid
          ? { artifactPayloadCid: focus.selection.artifactPayloadCid }
          : {}),
        ...(focus.selection.bundleTitle
          ? { bundleTitle: focus.selection.bundleTitle }
          : {}),
      }
    : null,
}
```

#### 1.3 清空载荷

卸载清理时调用 `client.updateModelContext(null)`，由
`@ipab/open-sdk/mcp-apps/view` 归一化为 `{ content: [] }` 发送给宿主。

---

### 问题 2：共享组件 `Explorer` 与 `FileBrowser` 的只读焦点暴露设计

1. **只读模型定义（`bundles/swarm-explorer/src/shared/model.ts`）**：
   - 新增 `ExplorerSelectionKind`、`ExplorerSelectionFocus`、`ExplorerFocus`
     只读接口。
2. **`FileBrowser`
   扩展（`bundles/swarm-explorer/src/shared/FileBrowser.tsx`）**：
   - 新增可选 prop
     `onDirectoryChange?: (directory: Directory | undefined) => void`。
   - 目录导航 `navigate` 成功后立即调用 `onDirectoryChange?.(next)` 并调用
     `onSelect("")` 清空选中项。
3. **`Explorer` 扩展（`bundles/swarm-explorer/src/shared/Explorer.tsx`）**：
   - 新增可选 prop `onFocusChange?: (focus: ExplorerFocus) => void`。
   - 为避免 `snapshot.cid` 切换（如 Hub 视图切换根快照、点击“View current
     State”或宿主推送新 `snapshot`）在 React effect 清理之前短暂发出“新
     `rootCid` + 旧 `selected`/旧
     `directory`”的脏中间焦点，将当前目录与当前选中项同 `snapshot.cid`
     绑定求值：当状态记录的 `snapshotCid !== snapshot.cid`
     时，本次渲染即刻回退为 `directory = snapshot.directory` 与
     `selection = null`。
   - 通过 `useEffect` 在 `onFocusChange` 存在时推送最新 `ExplorerFocus`；未传
     `onFocusChange` 时不执行任何构建或回调。

---

### 问题 3：`McpExplorer` 的 `updateModelContext` 同步、去重、节流、清理与外壳透传

1. **纯格式化模块（`bundles/swarm-explorer/src/web/focus-context.ts`）**：
   - 导出
     `formatExplorerFocusContext(focus: ExplorerFocus): McpAppModelContextParams`，纯函数无副作用，便于独立单元测试。
2. **MCP App 入口集成（`bundles/swarm-explorer/src/web/mcp-view.tsx`）**：
   - `McpExplorer` 维护 `clientRef`、`latestFocusRef`、`lastSentKeyRef` 与
     `hasSyncedFocusRef`。
   - 收到 `Explorer` 的 `onFocusChange(focus)` 时：
     - 保存到 `latestFocusRef.current`；
     - 若 `clientRef.current` 已连接且未关闭，生成
       `params = formatExplorerFocusContext(focus)`，计算规范键
       `key = JSON.stringify(params)`；
     - **组件层去重**：若 `key === lastSentKeyRef.current`，跳过调度；
     - **SDK 层防抖/节流**：调用 `client.scheduleModelContext(params)`（复用
       `@ipab/open-sdk/mcp-apps/view`
       内置 150ms 防抖与请求去重，吞掉宿主拒绝或 teardown 导致的异步异常，不影响 UI 正常浏览）。
   - `connectMcpAppView` 完成后，若 `latestFocusRef.current`
     已就绪则立即补发一次同步。
   - **卸载清理**：组件卸载 cleanup 时，若 `client`
     尚未关闭且曾经同步过焦点，在调用 `client.close()` 之前立即调用
     `void client.updateModelContext(null).catch(() => {})`，确保向父窗口
     `postMessage` 发送 `{ content: [] }` 清空宿主上下文，再关闭连接。
   - **`ui/resource-teardown` 边界**：`view.ts` 在触发 `onTeardown` 回调前已标记
     `closed = true`，此时不再调用
     `updateModelContext`，仅中止进行中的请求并关闭客户端。
3. **Daemon 外壳透传核查（`apps/cli/src/daemon-mcp-shell.ts`）**：
   - `createSessionHostController`（第 536 行）与内联 HTML 外壳脚本（第 910 行）均已将内层 iframe 的
     `ui/update-model-context`
     JSON-RPC 请求原样转发给外层宿主并回传结果/错误，无需修改协议或外壳代码；补充针对 Swarm
     Explorer 焦点载荷与 `{ content: [] }` 清空载荷的链路测试确认透传无损。

---

### 问题 4：零网络访问、只读边界与独立 Web UI 隔离

1. **零网络访问**：焦点计算与格式化完全依赖前端内存中的
   `snapshot`、`directory`、`selected`、`selectedEntry`、`inspection`，不调用
   `actions.hub`、`actions.check`、`actions.inspect`、`actions.view`、`actions.list`
   或 `fetch`。
2. **只读边界不变**：不新增任何写工具或写操作；所有焦点内容均带
   `readOnly: true`。
3. **独立 Web UI 零影响**：`bundles/swarm-explorer/src/web/main.ts` 渲染
   `<Explorer>` 时不传 `onFocusChange` 且不导入
   `@ipab/open-sdk/mcp-apps/view`，独立浏览器 Web UI 行为与打包依赖保持不变。

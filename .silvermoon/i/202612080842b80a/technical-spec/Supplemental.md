# 补充设计：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。本文件回应
> [research-scope/Spec.md](../research-scope/Spec.md) 中标记为 `[ ]`
> 的 Agent 补充调研问题；核心设计见 [Spec.md](./Spec.md)。

## 其他补充问题（调研结果）

### 补充问题 5：显式取消选中交互与选中态清除

1. **v7 `FileBrowser`（`bundles/swarm-explorer/src/shared/FileBrowser.tsx`）**：
   - 用户单击当前已选中的列表项（`selected === entry.name`）时，切换为取消选中：`setSelected("")`
     并调用 `onSelect("")`（不传 `entry`）。
   - 用户切换目录（面包屑、侧边栏快捷入口、前进/后退/上一级、双击或回车打开文件夹）时，`navigate`
     成功后已有 `setSelected("")` 与 `onSelect("")`，同时触发
     `onDirectoryChange?.(next)`，确保新目录下焦点上下文为
     `selectionState: none`。
   - 保持双击和回车打开文件夹的既有交互：由于双击会先触发两次单击，注意避免第二次单击把刚打开的目录行为干扰——实际上在
     `onDoubleClick` 触发 `open(fullPath)` 后，`navigate`
     成功会重置目录并清空选中；但为了避免单击已选中项再双击时在 `open`
     前闪烁，仅在普通单击切换选中（或按 `Escape`
     键也可取消选中，不过为避免引入额外键盘副作用，采用标准的“再次单击已选中项取消选中”，与
     `open-note` 的分块选中交互一致）。
2. **v5–v6 Names 列表（`bundles/swarm-explorer/src/shared/Explorer.tsx`）**：
   - 单击当前已选中的 Name（`selected === name`）时，切换为取消选中：`setSelected(undefined)`、`setSelectedEntry(undefined)`、`setInspection(undefined)`，焦点上下文同步更新为
     `selectionState: none`。

---

### 补充问题 6：本地已加载 Inspect 元数据的按需补充

- 当用户对已选中的 Bundle 或 Name 显式点击 “Inspect selected target”（或 “Read
  one previous version locally”）后，`Explorer` 已将 `Inspection`
  保存在本地状态中。
- `ExplorerFocus` 在构造 `selection` 时，仅当 `inspection`
  与当前选中目标匹配（`inspection.targetCid === target`
  或在本地读取 previous 链后仍属于当前选中项）时，按需补充：
  - 若 `inspection.artifact` 存在：`kind = "artifact"`，且当
    `inspection.cid !== target` 时补充 `artifactPayloadCid = inspection.cid`；
  - 若 `inspection.title.trim()` 非空：补充
    `bundleTitle = inspection.title.trim()`。
- 整个过程只读取本地状态，不触发任何网络请求或
  `actions.inspect`；切换选中项、取消选中、切换目录或切换根快照时 `inspection`
  立即清空，不会残留到下一个焦点。

---

### 补充问题 7：构建产物联动与自动化测试覆盖策略

1. **构建链路**：
   - 修改 `bundles/swarm-explorer` 后，执行
     `pnpm --filter @ipab/swarm-explorer build` 重新生成
     `bundles/swarm-explorer/dist/`（包含 Vite 打包的 `mcp-view` 与 Web
     UI 静态资源及服务端产物）。
   - 执行 `pnpm --filter @ipab/cli build`，触发 `apps/cli/scripts/build.mjs`
     重新打包内置 `app.swarm-explorer.car`。
2. **自动化测试覆盖**：
   - `bundles/swarm-explorer/test/focus-context.test.ts`：覆盖
     `formatExplorerFocusContext` 在 v7 目录/文件/Bundle/Artifact/未选中、v5–v6
     Name/未选中等所有分支下的文本与 `structuredContent` 输出。
   - `bundles/swarm-explorer/test/browser.test.tsx`：覆盖 `Explorer` +
     `FileBrowser` 的 `onFocusChange`
     触发、再次点击取消选中、切换目录清空选中、Hub 切换根快照无旧选中残留、Inspect 后只读补充、以及全过程零网络访问。
   - `bundles/swarm-explorer/test/mcp-view.test.tsx`：覆盖 `McpExplorer` 调用
     `scheduleModelContext`、同焦点去重、连续变化防抖合并、卸载调用
     `updateModelContext(null)`、teardown 不误调、以及 `scheduleModelContext`
     失败不影响浏览。
   - `apps/cli/test/daemon-mcp-shell.test.ts`：覆盖 Swarm Explorer
     `[IPAB Focus Context]` 载荷与 `{ content: [] }` 清空载荷经
     `ui://ipab/session-host` 透传至外层宿主。
   - 最终运行 `@ipab/swarm-explorer` / `@ipab/cli` 定向测试、覆盖率检查及仓库根
     `pnpm check`。

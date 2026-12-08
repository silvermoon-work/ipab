# 实现记录（Ledger）：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。

## 实现内容（做了哪些东西）

- **`bundles/swarm-explorer/src/shared/model.ts`**（commit
  `29a3fef`）：新增只读焦点模型类型
  `ExplorerSelectionKind`、`ExplorerSelectionFocus` 与 `ExplorerFocus`。
- **`bundles/swarm-explorer/src/shared/FileBrowser.tsx`**（commit `29a3fef`）：
  - 新增可选回调
    `onDirectoryChange?: (directory: Directory | undefined) => void`，在目录切换成功后同步最新目录；
  - 支持再次单击已选中行取消选中，同步清空选中态。
- **`bundles/swarm-explorer/src/shared/Explorer.tsx`**（commit `29a3fef`）：
  - 新增可选 prop `onFocusChange?: (focus: ExplorerFocus) => void`；
  - 将当前目录、选中项与本地 `inspection` 状态同 `snapshot.cid`
    绑定求值，确保切换根快照当次渲染即重置目录与选中态、无旧选中项与新根错配的脏中间态；
  - 支持 v5–v6 Names 列表再次单击已选中项取消选中，并在本地已加载 `inspection`
    时按需补充 `artifact` / `artifactPayloadCid` /
    `bundleTitle`，全过程零网络访问；
  - 独立浏览器 Web UI（`src/web/main.ts`）未传入
    `onFocusChange`，保持零行为变化。
- **`bundles/swarm-explorer/src/web/focus-context.ts`**（commit
  `29a3fef`）：新增纯格式化函数 `formatExplorerFocusContext`，输出
  `[IPAB Focus Context]` 文本与同构 `structuredContent`。
- **`bundles/swarm-explorer/src/web/mcp-view.tsx`**（commit `29a3fef`）：
  - 接入 `Explorer` 的 `onFocusChange`，通过 `@ipab/open-sdk/mcp-apps/view` 的
    `scheduleModelContext` 同步焦点（组件层内容去重 +
    SDK 层 150ms 防抖 + 宿主拒绝容错）；
  - 组件卸载时若客户端未关闭且已同步过焦点，先调用 `updateModelContext(null)`
    发送 `{ content: [] }` 清空宿主上下文再 `close()`；宿主发起
    `ui/resource-teardown` 时不误发无效请求。
- **相关文档更新**（commit `29a3fef`）：更新 `bundles/swarm-explorer/README.md`
  与 `docs/swarm-explorer.md` 中 MCP Apps 焦点上下文同步说明。

## 测试用例变更记录

- 新增：`bundles/swarm-explorer/test/focus-context.test.ts`（覆盖 TC-01 ~
  TC-04：v7 根/子目录无选中项、Folder/File/Bundle 选中、本地 Inspect 后 Artifact/Bundle 元数据补充、v5–v6 扁平 Names 视图）。
- 修改：
  - `bundles/swarm-explorer/test/browser.test.tsx`（覆盖 TC-05 ~
    TC-07：v7 选中/取消选中/目录切换/根快照切换防脏中间态与零网络访问、v6 选中/Inspect 补充/取消选中）。
  - `bundles/swarm-explorer/test/mcp-view.test.tsx`（覆盖 TC-08 ~
    TC-09：`scheduleModelContext` 去重与容错、卸载调用
    `updateModelContext(null)` 清理、teardown 边界）。
  - `apps/cli/test/daemon-mcp-shell.test.ts`（覆盖 TC-10：`ui://ipab/session-host`
    透传 Swarm Explorer `[IPAB Focus Context]` 与 `{ content: [] }` 清空载荷）。
- 删除：无。
- 提交 commit：`29a3fef`（主实现与测试）、`53c3ddb`（测试严格 ESLint 断言收紧）。

## 验证记录（验了哪些东西）

- `pnpm --filter @ipab/swarm-explorer build`：通过（生成
  `bundles/swarm-explorer/dist/app.car`，CID
  `bafybeicqq4rltl546gkhhu4gb6dnj5gfvayelhyyp2dzgepk2hnd2kgice`）。
- `pnpm --filter @ipab/swarm-explorer test-coverage`：通过（9/9 测试文件、68/68 用例通过；覆盖率 Statements
  `96.88%`、Branches `91.13%`、Functions `98.55%`、Lines `98.65%`）。
- `pnpm --filter @ipab/cli build`：通过（更新
  `apps/cli/dist/builtins/app.swarm-explorer.car`）。
- `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/daemon-mcp-shell.test.ts test/builtin-apps.test.ts`：通过（2/2 测试文件、18/18 用例通过）。
- 仓库根 `pnpm check`（涵盖
  `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）：包含
  `29a3fef` 与 `53c3ddb` 全部通过（exit code `0`，48/48 任务成功）。

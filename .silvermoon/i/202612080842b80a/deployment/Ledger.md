# 部署记录（Ledger）：Swarm Explorer MCP Apps 焦点上下文同步

> 对应 Idea：`202612080842b80a`（`explorer-focus-context`）。本阶段保持默认
> `consensus` 策略，以下记录真实构建产物与隔离端到端自测结果，待用户在真实 VS
> Code MCP App 宿主中亲手验收并明确接受。

## 部署内容（部署了哪些东西）

- **交付基线 commit**：`29a3fef`（核心实现与自动化测试）、`53c3ddb`（ESLint 严格断言收紧）、`a4f7f70`（`implementation`
  阶段提交与委托接受）。
- **构建产物（本地重新构建并校验）**：
  - `@ipab/swarm-explorer` App Bundle CAR：`bundles/swarm-explorer/dist/app.car`
    - Bundle CID：`bafybeicqq4rltl546gkhhu4gb6dnj5gfvayelhyyp2dzgepk2hnd2kgice`
    - 大小：`5,383,346` bytes
    - SHA256：`25A76B04573750272B55EE62117DEBBE5F83B5055BB224B8E7A99214C1A993D3`
  - `@ipab/cli` 内置 Explorer App
    CAR：`apps/cli/dist/builtins/app.swarm-explorer.car`
    - 大小：`5,385,679` bytes
    - SHA256：`95586F71529231FEC7FA88160FC2AC98F1478DC528DBBD5D0A2CFF29814D2822`
    - 载荷校验：确认内嵌 `[IPAB Focus Context]`、`scheduleModelContext` 与
      `updateModelContext`。
- **回滚说明**：本变更严格为只读前端焦点同步，无存储格式或协议破坏性变更；如需回退，切回前置 commit
  `60a1342` 并重新执行
  `pnpm --filter @ipab/swarm-explorer build && pnpm --filter @ipab/cli build`
  即可恢复旧内置 CAR。

## Agent 自测记录（验了哪些东西）

1. **内置 CAR 与隔离端到端链路自测**（TC-11）：
   - 命令：`pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/builtin-apps.test.ts test/explorer-session.test.ts test/daemon-mcp-shell.test.ts`
   - 结果：3/3 测试文件、19/19 用例全部通过，验证了内置 `app.swarm-explorer.car`
     正常装载、Explorer Session 真实运行，以及 `ui://ipab/session-host`
     原样透传 Swarm Explorer `[IPAB Focus Context]` 与 `{ content: [] }`
     清空载荷。
2. **Swarm Explorer 单元测试与覆盖率门禁**（TC-01 ~ TC-09）：
   - 命令：`pnpm --filter @ipab/swarm-explorer test-coverage`
   - 结果：9/9 测试文件、68/68 用例通过；覆盖率 Statements `96.88%` / Branches
     `91.13%` / Functions `98.55%` / Lines `98.65%`。
3. **仓库根全量门禁**：
   - 命令：`pnpm check`
   - 结果：48/48 任务全部通过（exit code `0`）。

## 用户验收指引（TC-12：VS Code MCP App 人工验收）

请在本机更新/使用包含最新 `apps/cli/dist/builtins/app.swarm-explorer.car` 的
`ipab` CLI 并重启 IPAB Daemon（或使用本工作区构建产物），然后在已连接 IPAB
Daemon MCP Server 的 VS Code 中执行以下步骤：

1. **打开 Swarm Explorer MCP App 视图**：在 VS
   Code 对话中请 Agent 打开任一包含目录、文件与 Bundle 的 v7 Swarm
   Explorer 视图。
2. **选中 Folder / File / Bundle**：
   - 单击根目录中的一个 Folder，在下一轮对话询问 Agent：“我当前选中了什么？”
   - 预期：Agent 直接说出当前目录路径 `/` 及该 Folder 的名称、路径、类型
     `folder` 与准确 CID，无需手动复制。
3. **进入子目录并选中条目**：
   - 双击或点击打开按钮进入该子目录，再单击其中的某个 File 或 Bundle，在下一轮对话询问 Agent 当前目录与选中项信息。
   - 预期：Agent 感知到最新子目录路径（如
     `/notes`）及该条目的路径、名称、类型（`file` /
     `bundle`）与 CID；若点击了 “Inspect selected
     target”，还会进一步感知本地已加载的 `artifact` / `artifactPayloadCid` /
     `bundleTitle`。
4. **取消选中与切换目录**：
   - 再次单击当前已选中的条目取消选中（或通过面包屑返回根目录），在下一轮对话询问 Agent 当前是否还有选中项。
   - 预期：Agent 感知到 `selectionState: none` 且无任何旧路径或旧 CID 残留。
5. **只读与独立 Web UI 回归确认**：
   - 整个浏览与选中过程不触发非预期网络访问；同时确认通过浏览器直接打开 Swarm
     Explorer 独立 Web UI 仍正常可用。

验收通过后，请明确回复接受 `deployment`，再由 Agent 记录 `authority: "user"` 的
`accept` 事件。

# 部署记录（Ledger）

> 本文件记录 Idea `202612141412fe22`（`mcp-model-context-markdown-collapse`）在
> `deployment` 阶段的本地部署范围、Agent 自测证据与用户实机验收指引。默认
> `consensus`：需由用户在 VS Code MCP Apps 宿主中亲手完成 `TC-13` 与 `TC-14`
> 实机验证并明确接受后，再记录 `deployment` 的 `accept`（`authority: "user"`）。

## 部署内容（部署了哪些东西）

- **部署版本 / commit**：`ed392060f3d8c99aaaeb3251df49a42627449339`（分支
  `markdown-collapse-optimization-ipab-sdk`，`@ipab/mcp-apps-sdk` 当前包版本
  `0.1.0-rc.2`）。
- **部署目标环境与产物范围**：
  - **本机工作区构建产物**：`packages/mcp-apps-sdk/dist/` 与
    `packages/open-sdk/dist/`（包含折叠后的单气泡 Markdown 模型上下文逻辑与
    ESM/类型声明产物）。
  - **内置应用 Bundle 产物**：`bundles/swarm-explorer/dist/app.car`（引用
    workspace 内新版 `@ipab/mcp-apps-sdk` 构建生成）。
    - Bundle CID：`bafybeichodcj6lf6d44endayhbpyep4l43uu3vsnnwsqpszhhxagxvqu5u`
    - Schema CID：`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`
- **发布范围声明**：本次仅完成本机工作区产物与内置 `swarm-explorer` Bundle
  构建部署，**尚未执行任何未授权的 npm 远端发布或 release tag 推送**。
- **回滚说明**：如需回退本机部署，可在工作区执行
  `git revert ed392060f3d8c99aaaeb3251df49a42627449339` 后重新运行
  `pnpm --filter @ipab/mcp-apps-sdk build && pnpm --filter @ipab/open-sdk build && pnpm --filter @ipab/swarm-explorer build`。

## Agent 自测记录（验了哪些东西）

以下本地部署构建与包结构检验均在 commit
`ed392060f3d8c99aaaeb3251df49a42627449339` 上实际执行并通过：

1. **`@ipab/mcp-apps-sdk` 构建、发包结构校验与覆盖率测试**
   - 命令：
     `pnpm --filter @ipab/mcp-apps-sdk build && pnpm --filter @ipab/mcp-apps-sdk lint-package && pnpm --filter @ipab/mcp-apps-sdk test-coverage`
   - 真实输出摘要：
     - `tsc --project tsconfig.build.json`：构建通过（exit code `0`）。
     - `publint --strict`（`publint v0.3.25`）：执行 `pnpm pack`
       校验导出映射与类型定义，输出 `All good!`。
     - `vitest run --root . --config ../../vitest.config.ts --coverage`：`Test Files 6 passed (6)`，`Tests 66 passed (66)`；覆盖率
       `Statements 96.55% (1372/1421)`、`Branches 90% (1036/1151)`、`Functions 99.07% (214/216)`、`Lines 97.66% (1336/1368)`，其中
       `view.ts` 为
       `Statements 97.86%`、`Branches 92.25%`、`Functions 100%`、`Lines 98.63%`。
2. **`@ipab/swarm-explorer` 内置 Bundle 构建与入口校验**
   - 命令：`pnpm --filter @ipab/swarm-explorer build`
   - 真实输出摘要：
     - `node scripts/build.mjs` 与 `node scripts/ipab-prebuild.mjs` 均通过（exit
       code `0`）。
     - `CID: bafybeichodcj6lf6d44endayhbpyep4l43uu3vsnnwsqpszhhxagxvqu5u`
     - `Schema CID: bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`
     - `CAR: .../bundles/swarm-explorer/dist/app.car`
     - `Entry validation: validated`
3. **全仓门禁复核**
   - 命令：`pnpm check`
   - 结论：`format-check`、`build`、`lint`、`typecheck`、`test-ci`
     全量通过（exit code `0`）。

## 用户验收指引

请在支持 MCP Apps `updateModelContext` 的 VS
Code 宿主环境中按以下步骤完成实机验收（对应 [TC-13](../test-spec/cases/TC-13.md)
与 [TC-14](../test-spec/cases/TC-14.md)）：

### 前置准备

1. 确认当前工作区已使用上述最新构建产物启动/连接 MCP App（例如加载本机刚构建的
   `swarm-explorer` Bundle，或任意使用本工作区 `@ipab/mcp-apps-sdk` /
   `@ipab/open-sdk` 且同时上报 `content` 与 `structuredContent` 的 MCP App）。

### 验收场景一：单气泡展示与内容格式（`TC-13`）

1. 在 MCP App 视图中选中一个节点或焦点项，触发同时包含 `content` 文本摘要与
   `structuredContent` 结构化数据的上下文上报。
2. 观察 VS Code Chat 输入区上方的模型上下文附件气泡。
3. 展开/悬停查看该附件气泡内容（或在 Chat 中询问模型当前收到的 UI 上下文以确认完整文本）。
4. **预期现象**：
   - Chat 输入区仅显示 **1 条** 附件气泡，不再出现额外的 `UI Data` 第二个气泡。
   - 气泡标题以首行纯文本摘要展示，不包含多余的 `# ` 前缀或原始 JSON 符号污染。
   - 气泡正文依次包含首行摘要、空行分隔以及格式化后的 fenced `json` 代码块。

### 验收场景二：焦点切换更新与清空闭环（`TC-14`）

1. 在已显示单气泡附件的基础上，切换选中另一个节点或焦点项，观察附件气泡变化。
2. 取消选中或切换至无上下文状态，触发清空上报（发送
   `{ content: [] }`），观察附件气泡变化。
3. 重新选中之前选过的同一节点/项，触发非空上下文上报，观察附件气泡是否恢复。
4. **预期现象**：
   - 切换焦点后，单气泡标题与内部 fenced `json`
     内容同步更新，始终保持 1 条气泡且无 `UI Data` 气泡。
   - 触发清空后，VS Code Chat 输入区中的模型上下文附件气泡被正确移除。
   - 再次选中同一项后，单气泡上下文正常恢复显示，内容完整无缺失。

完成以上验证后，如结果符合预期，即可向 Agent 明确回复接受 `deployment` 阶段。

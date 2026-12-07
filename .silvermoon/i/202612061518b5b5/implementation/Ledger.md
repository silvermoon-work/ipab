# 实现记录（Ledger）

> 本文件是 `implementation`
> 阶段的主入口台账模板（非机器强制），用于记录“做了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `delegated`：在记录接受前，Agent 必须实际验证包含相关 commit 的本地测试或
> CI 通过；Check 不会校验测试执行结果或提交绑定。

## 实现内容（做了哪些东西）

围绕 Idea `202612061518b5b5`（M2：`@ipab/open-sdk` MCP Apps 最小闭环、`ipab mcp`
固定 stdio 桥接以及 `open-note` / `testcase-viewer`
读写与只读闭环），完成了以下两笔真实提交（外加本轮文档与 Ledger 收尾）：

1. **`c80f61d`：`feat(open-sdk): add MCP Apps server and browser view subpaths`**
   - `packages/open-sdk/package.json`：新增 `./mcp-apps` 与 `./mcp-apps/view`
     独立子路径导出，保持既有根导出向后兼容。
   - `packages/open-sdk/src/mcp-apps/index.ts`：实现协议常量（`MCP_APPS_PROTOCOL_VERSION`、`MCP_APPS_EXTENSION_ID`、`MCP_APPS_MIME_TYPE`、`MAX_MCP_APP_ASSET_BYTES`）、`normalizeCsp`、`defineMcpApp`、`hasMcpAppsUiCapability`、`createAppAssetReader`、`createMcpAppServer`
     与 `runMcpApp`；支持 `ui://` 资源注册、`_meta.ui` +
     `_meta["ui/resourceUri"]` 双键兼容、`session_state` 与按只读边界条件注册的
     `checkpoint` / `finish` / `cancel` 生命周期工具。
   - `packages/open-sdk/src/mcp-apps/view.ts`：实现零外部依赖浏览器视图客户端（`connectMcpAppView`、`readToolMapFromDocument`、`McpAppRpcError`、`MCP_APP_CONFIG_ELEMENT_ID`），涵盖
     `ui/initialize` 握手、宿主通知分发、`toolMap` 映射与 `callTool`
     代理、`updateModelContext` / `scheduleModelContext`
     防抖去重、`startPolling` 可见性暂停恢复与 `ui/resource-teardown` 解耦清理。
   - `packages/open-sdk/test/mcp-apps-server.test.ts`、`packages/open-sdk/test/mcp-apps-view.test.ts`：覆盖服务端与浏览器视图核心契约测试。

2. **`47afc8d`：`feat(m2): add ipab mcp bridge and MCP Apps support to open-note and testcase-viewer`**
   - **`apps/cli`**：
     - `apps/cli/src/cli-daemon.ts`：新增 `startManagedPreparedApp`
       受管子进程启动与生命周期管理能力（`stdout` 首行 `OpenDescriptor`
       捕获与后续日志隔离、`stderr` 透传、优雅退出与资源回收）。
     - `apps/cli/src/mcp-bridge.ts`：实现 `ipab mcp`
       固定 stdio 桥接（`runMcpStdioBridge`），维护 8 槽位原子预留并发状态机、超时错误映射、`ipab_open`
       / `ipab_list_sessions` / `ipab_close_session`
       元工具、多会话前缀路由与双向 `ui://` URI 改写、`#ipab-mcp-app-config`
       `toolMap` 注入、`list_changed` 动态通知以及宿主断连有序清理。
     - `apps/cli/src/cli.ts`：注册 `ipab mcp` 命令与帮助信息（禁止 `--json`
       与位置参数）。
   - **`bundles/open-note`**：
     - `bundles/open-note/src/markdown-blocks.ts`：新增 Markdown 分块解析。
     - `bundles/open-note/src/model.ts`、`bundles/open-note/src/browser-state.ts`、`bundles/open-note/src/note.ts`、`bundles/open-note/src/app.ts`、`bundles/open-note/src/main.ts`：增强
       `NoteDraft` 冲突状态机，实现串行原子 `expectedRevision` 冲突检测与
       `force` 强制覆盖，接入 `defineMcpApp` /
       `runMcpApp`（`ui://open-note/editor.html`）并保持双格式与独立 Web
       UI 兼容。
     - `bundles/open-note/src/mcp-view.ts`、`bundles/open-note/scripts/ipab-prebuild.mjs`、`bundles/open-note/ipab.yaml`：实现 MCP
       Apps 编辑器视图（分块共振、轮询刷新、冲突条交互）并打包单文件内联
       `resources/mcp/editor.html`。
   - **`bundles/testcase-viewer`**：
     - `bundles/testcase-viewer/src/server/app.ts`、`bundles/testcase-viewer/src/server/main.ts`、`bundles/testcase-viewer/src/shared/model.ts`、`bundles/testcase-viewer/src/shared/viewer.tsx`：接入只读
       `OpenSession` 与 MCP
       Apps 服务端（`ui://testcase-viewer/viewer.html`、拒绝写入、无状态纯文本回退），保留
       `--folder` 兼容分支。
     - `bundles/testcase-viewer/src/web/mcp-view.tsx`、`bundles/testcase-viewer/src/web/main.ts`、`bundles/testcase-viewer/src/web/style.css`、`bundles/testcase-viewer/scripts/build.mjs`、`bundles/testcase-viewer/scripts/ipab-prebuild.mjs`、`bundles/testcase-viewer/ipab.yaml`：实现只读 MCP
       Apps 视图（拓扑/步骤/断言共振）、CID 独立 Web
       SSR/hydrate 适配与单文件内联 `resources/mcp/viewer.html`。
   - **独立 `code-review` 5 项缺陷回归修复**（同在 `47afc8d`
     合入并补充回归测试）：
     1. 修复 `connectMcpAppView` 中 `scheduleModelContext`
        尾随防抖去重与已关闭状态竞态及等待者结算问题（`packages/open-sdk/src/mcp-apps/view.ts`）。
     2. 修复 `ipab mcp` 桥接中 `ipab_open`
        并发槽位释放、超时/取消清理及已关闭会话路由边界问题（`apps/cli/src/mcp-bridge.ts`）。
     3. 修复 `open-note`
        MCP 视图冲突解决路径与状态同步边界问题（`bundles/open-note/src/mcp-view.ts`）。
     4. 修复 `testcase-viewer`
        MCP 视图节点/断言定位共振与只读状态展示细节（`bundles/testcase-viewer/src/web/mcp-view.tsx`、`src/shared/viewer.tsx`）。
     5. 补全对应单元与回归断言，覆盖上述全部 5 项问题。

## 测试用例变更记录

- **新增**：
  - `packages/open-sdk/test/mcp-apps-server.test.ts`（`c80f61d`）— 覆盖
    `TC-01`、`TC-02`、`TC-03`、`TC-04`、`TC-05`、`TC-06`、`TC-07`
  - `packages/open-sdk/test/mcp-apps-view.test.ts`（`c80f61d`，`47afc8d`
    补充回归用例）— 覆盖 `TC-08`、`TC-09`、`TC-10`、`TC-11`、`TC-12`
  - `apps/cli/test/mcp-bridge.test.ts`（`47afc8d`）— 覆盖
    `TC-13`、`TC-14`、`TC-15`、`TC-16`、`TC-17`
  - `bundles/open-note/test/markdown-blocks.test.ts`（`47afc8d`）— 覆盖 `TC-18`
  - `bundles/open-note/test/note-mcp-apps.test.ts`（`47afc8d`）— 覆盖
    `TC-19`、`TC-20`、`TC-22`
  - `bundles/open-note/test/mcp-view.test.ts`（`47afc8d`）— 覆盖 `TC-21`
  - `bundles/testcase-viewer/test/mcp-apps.test.ts`（`47afc8d`）— 覆盖
    `TC-23`、`TC-25`
  - `bundles/testcase-viewer/test/mcp-view.test.tsx`（`47afc8d`）— 覆盖 `TC-24`
- **修改**：
  - `apps/cli/test/management.test.ts`（`47afc8d`）：更新 `I01`
    CLI 命令注册校验，纳入 `ipab mcp`。
  - `bundles/open-note/test/app.test.ts`、`bundles/open-note/test/browser-state.test.ts`、`bundles/open-note/test/interfaces.test.ts`、`bundles/open-note/test/main.test.ts`（`47afc8d`）：适配增强
    `NoteDraft` 冲突状态机、MCP
    Apps 接口与既有双格式/独立 Web 回归（`TC-18`、`TC-22`）。
  - `bundles/testcase-viewer/test/app.test.ts`、`bundles/testcase-viewer/test/entries.test.ts`、`bundles/testcase-viewer/test/viewer.test.tsx`（`47afc8d`）：适配只读
    `OpenSession`、CID 独立 Web 水合、`--folder`
    兼容分支与内联产物校验（`TC-23`、`TC-25`）。
- **删除**：无。
- **提交 commit**：`c80f61d`、`47afc8d`、`30e6918`。
- **VS Code 真实宿主实测回归修复（`30e6918`）**：
  - `bundles/open-note/src/mcp-view.ts`：新增 `isSessionEndedError`
    识别 Agent 侧关闭会话后宿主返回的 `MCP tool not found` / `Unknown tool`
    / 会话已关闭错误，自动停止轮询、锁定控件并友好提示“会话已结束，当前视图已切换为只读快照”。
  - `bundles/open-note/test/mcp-view.test.ts`：补充对应回归测试（`bundles/open-note`
    `test-coverage` 升级至 9 文件 42 用例全绿，Statements 98.18% / Branches
    90.22% / Functions 98.24% / Lines 98.96%）。

### 与 `test-spec`（`TC-01`–`TC-25`）对应关系

| 用例范围        | 覆盖主题                                                                                                                                                                                                  | 对应自动化测试文件                                                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TC-01`–`TC-07` | `@ipab/open-sdk/mcp-apps` 定义校验、子路径导出与向后兼容、`_meta.ui`、`ui://` 资源与默认 CSP、无状态回退、`readAppAsset`、读写/只读生命周期与 `runMcpApp`                                                 | `packages/open-sdk/test/mcp-apps-server.test.ts`                                                                                                                            |
| `TC-08`–`TC-12` | `@ipab/open-sdk/mcp-apps/view` `ui/initialize` 握手与通知、`toolMap` 映射与 `callTool`、`updateModelContext` 防抖去重、受控轮询与可见性、`ui/resource-teardown` 解耦                                      | `packages/open-sdk/test/mcp-apps-view.test.ts`                                                                                                                              |
| `TC-13`–`TC-17` | `apps/cli` `ipab mcp` stdio 洁净与首行 `OpenDescriptor`、8 槽位受管并发状态机与超时映射、多会话前缀路由与双向 URI 改写、`toolMap` 注入、`list_changed` 与关闭拒绝、元工具与退出回收                       | `apps/cli/test/mcp-bridge.test.ts`、`apps/cli/test/management.test.ts`                                                                                                      |
| `TC-18`–`TC-22` | `bundles/open-note` Markdown 分块与 `NoteDraft` 冲突状态机、`update_note` 串行原子 `expectedRevision`/`force`、MCP 服务端与纯文本回退、MCP Apps 视图共振/轮询/冲突条、双格式与独立 Web 回归及内联产物校验 | `bundles/open-note/test/markdown-blocks.test.ts`、`note-mcp-apps.test.ts`、`mcp-view.test.ts`、`browser-state.test.ts`、`app.test.ts`、`interfaces.test.ts`、`main.test.ts` |
| `TC-23`–`TC-25` | `bundles/testcase-viewer` 只读 `OpenSession` 契约与写入拒绝、MCP Apps 视图只读标识与拓扑/步骤/断言共振、`--folder` 兼容分支、CID 独立 Web SSR/hydrate 与内联产物校验                                      | `bundles/testcase-viewer/test/mcp-apps.test.ts`、`mcp-view.test.tsx`、`app.test.ts`、`entries.test.ts`、`viewer.test.tsx`                                                   |

> 注：`TC-26`–`TC-29` 为 `deployment` 阶段端到端／真实宿主（`basic-host` 与 VS
> Code）手工联调与验收用例，不在 `implementation` 阶段自动化记录范围内。

## 验证记录（验了哪些东西）

以下均为包含 `c80f61d` 与 `47afc8d` 的真实本地命令执行结果：

- `pnpm --filter @ipab/open-sdk lint-package`（`publint --strict`）：通过
- `pnpm --filter @ipab/cli lint-package`（`publint --strict`）：通过
- `pnpm --filter @ipab/open-sdk test-coverage`：通过 —
  8 文件 74 用例全绿（Statements 98.34% / Branches 90.34% / Functions 97.35% /
  Lines 99.19%）
- `pnpm --filter @ipab/open-note test-coverage`：通过 —
  9 文件 41 用例全绿（Statements 98.29% / Branches 90.17% / Functions 98.19% /
  Lines 99.11%）
- `pnpm --filter @ipab/testcase-viewer test-coverage`：通过 —
  6 文件 47 用例全绿（Statements 98.14% / Branches 94.59% / Functions 96.05% /
  Lines 98.84%）
- `pnpm --filter @ipab/cli test-ci`：通过 — 53 文件 728 用例全绿
- 根目录全量 `pnpm check`（含 24 个 workspace 的
  `format-check`、`build`、`typecheck`、`lint`、`test-ci`）：通过（exit code 0）
- 独立 `code-review` 评审发现的 5 项缺陷均已在 `47afc8d`
  修复并补充对应回归测试。

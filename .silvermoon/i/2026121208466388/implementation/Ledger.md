# 实现记录（Ledger）

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **实现 Commit**：`0acd7a7016d1b2b3c0a6c34f74e98357e1044bc1`（主实现）、`1ffe441933ee01ab6a99e1874a82f249b6ec151a`（修复纯无连接 /
> `callTool` 后空闲超时调度边界 Bug 并补充回归测试）

## 实现内容（做了哪些东西）

1. **Layer 2 `@ipab/open-sdk` 极简 MVP Editor
   API 重构**（`packages/open-sdk/`，零改动 `@ipab/app-sdk` 与
   `@ipab/mcp-apps-sdk`）：
   - 落地
     `BundleCodec<Model>`、`EditorQuery<Model, Input, Output>`（纯只读切片）、`EditorOperator<Model, Input>`（纯写状态转移
     `Prev → Next`）、`EditorViewDeclaration`、`EditorDefinition<Model>`、`defineEditor`
     与 `runEditor`。
   - 合并 `checkpoint` 与 `saveTarget` 为唯一确认动作
     `save`（产物即 Checkpoint）：可写 Target 执行原子 CAS 写回并推进
     `confirmedCid`（CAS `conflict` 绝不推进
     `confirmedCid`）；无可写 Target 生成本地 Checkpoint（`uri: null`）并推进
     `confirmedCid`。
   - 统一正常退出 `close`：绝不隐式序列化脏草稿，始终提交
     `confirmedCid`（未保存过即为 `inputCid`）作为权威
     `outputCid`，并在主动关闭时 best-effort 清理本机草稿；异常中断（`SIGINT`/`SIGTERM`）调用
     `cancelOpenSession` 返回 `aborted`。
   - 封装 SDK 内部休眠与草稿恢复原语（`session_suspend` / `restore_draft` /
     `discard_draft`）以及 `saveOpenDraft` / `getOpenDraft` / `clearOpenDraft`
     可选 Host 扩展适配。
   - Browser 侧 `@ipab/open-sdk/mcp-apps/view` 落地
     `bootEditorView`、`EditorViewRuntime<Model>`、`EditorViewMount<Model>`、`OpenSessionMeta`，并更新
     `subscribeOpenSessionUpdates` 感知 `confirmedCid`、`dirty`、`pendingDraft`
     与终态。
2. **Host / IPC / Daemon 空闲回收与本机对称草稿 Hot Exit**（`apps/cli/`）：
   - `context.ts` / `context-types.ts` / `ipc.ts` / `state.ts` /
     `daemon-api.ts`：新增 `open_drafts` 状态表与 `saveOpenDraft` /
     `getOpenDraft` / `clearOpenDraft` IPC；复用 `local` Swarm 对称挂载至
     `ipab://local/.ipab/drafts/swarms/<swarmKey>/<path>`（及
     `local-fs/`、`cids/`），天然受 `local-swarm-head` GC 保护；`saveOpenTarget`
     成功、上报 `confirmedCid` 推进且干净、或显式关闭时自动清理草稿。
   - `daemon-session-registry.ts` / `daemon-mcp.ts` / `cli-spec.ts`：追踪
     `attachedViewports`、`attachedBrowserClients`（SSE）与
     `lastActivityAt`；支持 `IPAB_SESSION_IDLE_TIMEOUT_MS`
     空闲超时被动休眠（脏会话调 `session_suspend`，干净会话调
     `close`）与 Daemon 停机前脏草稿休眠保护；统一 `session_close` /
     `ipab session close` 优雅关闭语义。
   - `daemon-browser-host.ts`：新增同源受保护
     `POST /ui/sessions/:id/close`，顶部栏增加 `Close Session`（`dirty`
     时弹出 Save & Close / Discard & Close / Cancel 确认）与 `pendingDraft`
     恢复/丢弃横幅。
3. **示例、模板、内置 Bundle 与文档迁移**：
   - `bundles/open-note`、`templates/open-app`、`bundles/template-viewer`、`bundles/testcase-viewer`
     迁移至极简 `defineEditor` / `runEditor` / `bootEditorView`（删除手写
     `saveTargetTool` 等旧样板）。
   - `bundles/swarm-explorer` 与 `bundles/system-console` 归回 Layer 1
     `@ipab/mcp-apps-sdk`。
   - 更新
     `docs/open-app.md`、`packages/open-sdk/README.md`、`bundles/open-note/README.md`、`templates/open-app/README.md`。

## 测试用例变更记录

- 新增：
  - `apps/cli/test/open-drafts-and-lifecycle.test.ts`（覆盖 TC-07 ~
    TC-11：对称草稿挂载与 GC 保护、空闲超时回收、统一 `session_close`、Browser
    Host 优雅关闭与草稿横幅）
- 修改：
  - `packages/open-sdk/test/`
    全部 9 个测试文件（`session.test.ts`、`save-target.test.ts`、`report-session.test.ts`、`mcp-apps-server.test.ts`、`mcp-apps-view.test.ts`、`run.test.ts`、`run-lifecycle.test.ts`、`drain.test.ts`、`host.test.ts`，覆盖 TC-01
    ~ TC-06 及回归测试）
  - `apps/cli/test/daemon-session-lifecycle.test.ts`、`apps/cli/test/daemon-session-registry-branches.test.ts`、`apps/cli/test/local-swarm.test.ts`
  - `bundles/open-note/test/`（`fixtures.ts`、`note.test.ts`、`main.test.ts`、`interfaces.test.ts`、`note-mcp-apps.test.ts`、`mcp-view.test.ts`、`app.test.ts`）
  - `bundles/swarm-explorer/test/`、`bundles/system-console/test/`、`bundles/template-viewer/test/`、`bundles/testcase-viewer/test/`
- 删除：无（原有测试均按新契约重写升级）
- 提交 commit：`0acd7a7016d1b2b3c0a6c34f74e98357e1044bc1`、`1ffe441933ee01ab6a99e1874a82f249b6ec151a`（新增
  `TC-12` / `TC-13` 回归测试，覆盖无持久连接与 `callTool`
  后空闲超时自动休眠，67/67 相关测试通过）

## 验证记录（验了哪些东西）

- 全仓构建：`pnpm exec turbo run build` — **19/19 packages PASS**
- 全仓静态检查：`pnpm run lint`（ESLint `--max-warnings=0`）— **PASS（0 errors,
  0 warnings）**
- 代码与文档格式：`pnpm exec prettier --check packages apps bundles templates docs`
  — **PASS**
- `@ipab/open-sdk` 完整校验（build / typecheck / test-ci /
  lint-package）：**42/42 tests PASS，publint --strict PASS**
- `@ipab/open-note` 完整校验（build / typecheck / test-ci）：**30/30 tests
  PASS**
- 4 个迁移 Bundle（`swarm-explorer` / `system-console` / `template-viewer` /
  `testcase-viewer`）：**23/23 turbo tasks PASS**（54 + 18 + 21 + 22
  tests 全绿）
- `@ipab/cli` 单元测试与回归：`open-drafts-and-lifecycle.test.ts` 及全仓
  `test-ci`（高并发下偶发 5s 超时的 4 个文件单独复跑 **49/49 PASS**）
- 独立 `code-review` subagent 审查发现的 2 个边界问题（直调 View `close`
  清理草稿、Browser Host `discard_draft` 同步刷新
  `pendingDraft`）均已修复并补充回归测试通过。

## 本机交互验收补充修复（2026-12-13）

### 实现与提交

- 补充实现 commit：
  `94ce0bcdc31688218cc9209da5948a87dac002f9`。
  基于 `main` 的 `598a9981`，修复真实验收发现的问题，未改变消费者最低环境、
  依赖、发布范围或既有事件历史。
- 静态 View：将 App 根相对的 `resources/mcp/...` 入口转换为已定位资源子树
  下的相对路径，保留旧子树相对入口，修复 MCP App 与 Browser Host 的 404。
- Open Note：移除 Apply，统一为 Save；输入自动同步到内存会话并更新
  dirty/revision；保留在途更新期间的新输入、显式展示同步错误，
  Save 等待在途编辑完成后再确认，不自动持久化输入。
- Browser Host：Close Session 等待在途 View 工具调用后判断 dirty，
  防止输入后立即关闭跳过确认框；在途操作失败时明确报错，不伪装关闭成功。
- Template Viewer：响应显式 Host 深浅主题，实际背景、文字和原生控件配色随之
  更新；独立运行时保留系统主题偏好回退。不新增模板焦点上报或跨 Host 桥接。

### TEST CASES 变更

- 修改 `apps/cli/test/daemon-static-assets.test.ts`：使用真实 App 根相对
  `assetEntry` 并断言生成的静态 frame 路径实际 HTTP 200、内容正确。
  修复前已复现 TC-03 失败。
- 新增 `apps/cli/test/daemon-browser-host.test.ts` 内的参数化回归：
  先前干净会话关闭时等待在途 View 编辑；成功脏改后显示确认框，
  失败时不关闭且显示错误。
- 修改并扩展 `bundles/open-note/test/mcp-view.test.ts`：
  只保留 Save、自动 dirty/revision、同步失败保留本地草稿、远端冲突保护，
  以及连续输入与延迟更新期间立即 Save 的正确顺序和最新内容保留。
  测试 Host 支持异步工具回复。修复前相关验收测试已失败。
- 新增 `bundles/template-viewer/test/browser.test.tsx` 内的主题回归：
  两种初始主题双向切换，核对计算后的配色变量与 `color-scheme`，
  而非仅断言 `data-theme` 属性。
- 未删除 TEST CASES，未削弱测试、超时、覆盖率或静态检查门槛。

### 已提交版本的验证

- 在包含上述准确 commit 的工作区执行 `pnpm check`：通过；
  包含格式、19 包构建、类型、交付包检查、全仓 lint 与日常 unit/mock。
  该结果不冒充完整覆盖率或发布前 `check-release`。
- 开发期相关 Host 定向测试 55 项通过；关闭竞态、静态 View 与草稿生命周期
  组合测试 36 项通过；Open Note UI/草稿状态定向测试 6 项通过；
  Template Viewer 定向测试 23 项及类型、lint、格式、构建通过。
- 真实构建 Bundle 的 Browser Host 主题切换改变了计算后的实际颜色；
  用户确认新 Template Viewer 的预览、只读与主题正常。
- 用户逐项操作与 Session/Run/FS CID、Hot Exit、草稿清理的独立核对，
  详见 [部署记录第 5 节](../deployment/Ledger.md#5-本机交互验收记录2026-12-13)。

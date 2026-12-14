# 实现记录（Ledger）：OS 风格的 App 协商退出（Graceful Shutdown Negotiation）

> **Idea ID**：`20261214132658cf`（alias：`graceful-shutdown-negotiation`）
> **验收策略**：`delegated`（默认；已基于精确提交 `b6819cde` 实际通过完整
> `pnpm check` 门禁、单包 ≥90% 覆盖率核验及独立 `code-review`
> 7/7 缺陷闭环后记录委托接受）。

## 实现内容（做了哪些东西）

| Commit     | 范围                                                                                                         | 核心实现内容                                                                                                                                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cf98335d` | `packages/app-sdk`                                                                                           | 新增 Layer 0 协商退出契约（`ShutdownRequest`、`ShutdownDecision` 二阶段 `finalize()`、`IpabShutdownNegotiationExtension`）、三类控制帧与守卫（`lifecycle.shutdown.{request,cancel,response}`）、截断清洗工具、`hasShutdownNegotiation`、`registerShutdownHandler`，保持 ABI v1 与 ABI 0 兼容。 |
| `1b415e46` | `packages/mcp-apps-sdk`, `packages/web-app-sdk`                                                              | `startMcpApp` 与 `runWebApp` 自动接线二阶段 `onShutdownRequest`（支持自定义否决钩子与 `request.signal.aborted` 栅栏）；收敛 `EmbedDetachDirtyPolicy` 为 `"negotiate-close" \| "keep-detached"`（移除 `"save"`/`"discard"`）。                                                                  |
| `0b1a7691` | `apps/cli` (`context.ts`, `ipc.ts`)                                                                          | 子进程 `context.ts` 实现 `onShutdownRequest` 二阶段 LIFO、`unhandled` 零延迟回传、`ShutdownCancelFrame` 中止与 `activeShutdownCount` IPC 刷盘保护；宿主 `ContextServer` 实现 `handshake` 能力探测、`requestShutdown`/`cancelShutdown` 与响应帧优先拦截。                                       |
| `6543c075` | `packages/open-sdk`                                                                                          | `OpenSession.negotiateShutdown()` 在 `enqueue()` 串行队列内原子求值：只读/干净态提交 `confirmedCid` 并保留未决 `pendingDraft`；脏态执行 Hot Exit 本机草稿暂存（严守 `outputCid === confirmedCid`，绝不写回远端）；缺失或失败回滚并返回 `UNSAVED_CHANGES`/`DRAFT_SAVE_FAILED`。                 |
| `a2c8b59b` | `bundles/{swarm-explorer,open-note,template-viewer,testcase-viewer}`, `templates/{open-app,mcp-app,web-app}` | `swarm-explorer` 显式接线 `onShutdownRequest`（中止在途只读请求并关闭）；`open-note`、`template-viewer`、`testcase-viewer` 验证继承 `@ipab/open-sdk` 协商退出；更新三套项目模板注释与文档（含新增 `templates/web-app/README.md`）。                                                            |
| `f75d1425` | `apps/cli` (Daemon / CLI / MCP / Browser Host / Embed / `SystemConsoleHost`)                                 | 统一 `SessionRegistry.requestGracefulShutdown()` 四态引擎与全部 7 个关闭入口；移除所有控制面 `save`/`finish`/`discard` 业务耦合、盲目 `clearOpenDraftForRun` 与隐式 `SIGKILL`；延迟至 `accepted` 后拆毁 Embed/通道；实现 `settledExit` 交接、Daemon HTTP 409 延缓关停与 CLI-origin 心跳协商。  |
| `da082abf` | `bundles/system-console`                                                                                     | 服务端显式接线 `onShutdownRequest` 与 Zod Schema 收敛；前端移除脏态三路弹窗与保存/丢弃文案，收敛为「关闭」与「强制终止」，新增四态结果面板与引导动作；`EmbeddedSessionFrame` 切换为 `negotiate-close` 与「保留在后台」。                                                                       |
| `977a2726` | `bundles/system-console`                                                                                     | 修复独立 `code-review` #7（非嵌入会话隐藏无效「回到应用」按钮）并补充行为测试使 `@ipab/system-console` 分支覆盖率恢复至 ≥90%（90.44%）。                                                                                                                                                       |
| `eab3e0d2` | `apps/cli`                                                                                                   | 修复独立 `code-review` 全部 6 项高/中危边界问题（CLI-origin A1/B 降级、`reconcileCliRun` vs `unregisterCliSession`、`exit.exitCode === 0` 校验、`startupPromise` 防启动竞态、`context.ts` 超时 `isAborted()` 守卫、已 `closing` 会话重入保护）并更新测试 mock 类型。                           |
| `b6819cde` | `apps/cli`                                                                                                   | 消除终态非 CLI 会话重复发射 `"finished"` 事件，保留应用内自愿 `cancel` 干净退出的 `finished/user_cancelled` 归因，并将 7 个既有测试夹具对齐新 OS 级协商退出契约。                                                                                                                              |

## 测试用例变更记录

| 测试规格                 | 测试文件                                                                                                                                                                                                                                                                                                                                                                                                                                     | 变更类型   | 对应 Commit                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ---------------------------------- |
| `TC-01`, `TC-02`         | `packages/app-sdk/test/{stream-and-protocol,context,legacy-adapter,exports}.test.ts`                                                                                                                                                                                                                                                                                                                                                         | 新增       | `cf98335d`                         |
| `TC-03`–`TC-06`          | `apps/cli/test/{context,app-sdk-abi}.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                | 新增／回归 | `0b1a7691`, `eab3e0d2`             |
| `TC-07`–`TC-11`          | `packages/open-sdk/test/{session,run-lifecycle}.test.ts`                                                                                                                                                                                                                                                                                                                                                                                     | 新增       | `6543c075`                         |
| `TC-12`                  | `packages/mcp-apps-sdk/test/{start,embedded-session-host}.test.ts`                                                                                                                                                                                                                                                                                                                                                                           | 新增／修改 | `1b415e46`                         |
| `TC-13`                  | `packages/web-app-sdk/test/graceful.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                 | 新增       | `1b415e46`                         |
| `TC-14`–`TC-24`          | `apps/cli/test/{daemon-session-registry,daemon-session-registry-branches,daemon-embed-session,daemon-embed-http,system-console,daemon-api,daemon-mcp-tools,daemon-mcp-branches,daemon-mcp-harness,daemon-browser-host,daemon,cli-daemon-branches,daemon-process,daemon-session-lifecycle,daemon-hub,daemon-session-integration,daemon-static-assets,open-drafts-and-lifecycle,open-session-reuse-and-sync,open-target-save-and-cli}.test.ts` | 新增／修改 | `f75d1425`, `eab3e0d2`, `b6819cde` |
| `TC-24`–`TC-28`, `TC-30` | `bundles/system-console/test/{server.test.ts,console.test.tsx,embedded-session.test.tsx,mcp-view.test.tsx}`                                                                                                                                                                                                                                                                                                                                  | 新增／修改 | `da082abf`, `977a2726`             |
| `TC-29`                  | `bundles/open-note/test/app.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                         | 新增       | `a2c8b59b`                         |
| `TC-30`                  | `bundles/{swarm-explorer/test/server,template-viewer/test/server,testcase-viewer/test/app}.test.ts`                                                                                                                                                                                                                                                                                                                                          | 新增       | `a2c8b59b`                         |

- 删除：无（未删除任何既有功能覆盖；仅将旧控制台 `save`/`discard` 三路保存与旧
  `EmbedDetachDirtyPolicy: "save"/"discard"` 断言迁移为新 OS 级协商退出断言）。

## 验证记录（验了哪些东西）

1. **全仓门禁 `VITEST_MAX_WORKERS=2 pnpm check`（精确提交 `b6819cde`）—
   PASS（exit code 0）**：
   - `format-check`（Prettier）：全部文件通过；
   - `turbo run build`：`19/19` 成功；核验
     `apps/cli/dist/builtins/app.console.car` 与
     `bundles/system-console/dist/app.car`
     CID 一致（`bafybeifzmlsapiiy6a445yalsv6kzgti4dgbybmpeu5qzkvi5piz356hqu`），`bundles/open-note/dist/app.car`
     CID 为 `bafybeibbz27qdudk4ddzdcazde74gebqh6q4njgrixp7ozouonduplb6su`；
   - `turbo run lint-package`（`publint --strict`）：`20/20` 成功；
   - `turbo run typecheck`：`31/31` 成功（0 错误）；
   - `eslint --max-warnings=0`：全仓通过（0 错误、0 警告）；
   - `turbo run test-ci`：`38/38` 成功（含 `@ipab/app-sdk`
     30/30、`@ipab/mcp-apps-sdk` 62/62、`@ipab/web-app-sdk` 25/25
     unit、`@ipab/open-sdk` 118/118、`@ipab/system-console`
     70/70、`@ipab/swarm-explorer` 54/54、`@ipab/open-note`
     33/33、`@ipab/template-viewer` 24/24、`@ipab/testcase-viewer`
     22/22、`@ipab/cli` 80 files / 811 passed）。
2. **变更包单包覆盖率验证（全四项 ≥90%）**：
   - `@ipab/app-sdk`：Stmts `100%` / Branches `99.54%` / Funcs `100%` / Lines
     `100%`；
   - `@ipab/mcp-apps-sdk`：Stmts `96.57%` / Branches `90.23%` / Funcs `99.08%` /
     Lines `97.67%`；
   - `@ipab/web-app-sdk`：Stmts `96.72%` / Branches `92.44%` / Funcs `96.10%` /
     Lines `97.95%`；
   - `@ipab/open-sdk`：Stmts `95.36%` / Branches `91.18%` / Funcs `96.56%` /
     Lines `95.78%`；
   - `@ipab/system-console`：Stmts `94.25%` / Branches `90.44%` / Funcs `97.26%`
     / Lines `96.57%`。
3. **独立 `code-review` 评审闭环**：7/7 高/中危问题全部修复并补齐定向回归测试。

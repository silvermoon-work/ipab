# 测试规格：OS 风格的 App 协商退出（Graceful Shutdown Negotiation）

> **Idea ID**：`20261214132658cf`（`graceful-shutdown-negotiation`）
>
> **验收基准**：[需求规格](../requirements/Spec.md)（`AC-01`–`AC-06`）、[核心技术规格](../technical-spec/Spec.md)（问题 1–6）与[补充技术规格](../technical-spec/Supplemental.md)（补充问题 1–5）。

## 公共测试环境与前置条件

- **Node / 包管理器**：遵循根目录 `.node-version` 与 `package.json` 的 `pnpm`
  版本，依赖已通过 `pnpm install` 就绪。
- **自动化运行方式**：单包测试通过各工作区
  `pnpm --filter <pkg> test`（或带 Vitest 文件过滤器）执行；全量门禁统一运行根命令
  `pnpm check`。
- **端到端手工验收环境**（`TC-31`–`TC-35`）：Windows 本机真实 IPAB
  Daemon、`local` Swarm 已注入最新构建的内置 Bundle（含
  `app.console.car`、`open-note` 等），并分别通过 VS Code MCP Apps 与 Browser
  Host Web UI 验证双入口一致性。

## 测试用例索引

### 实现测试（自动化）

| ID                        | 用例标题                                                                          | 类别           | 目标包 / 测试文件                                                                                                                                                 | 映射 AC                    |
| ------------------------- | --------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| [TC-01](./cases/TC-01.md) | 三类协商控制帧守卫与边界约束                                                      | 自动化实现测试 | `packages/app-sdk/test/stream-and-protocol.test.ts`                                                                                                               | AC-02, AC-06               |
| [TC-02](./cases/TC-02.md) | `hasShutdownNegotiation`、`registerShutdownHandler` 与 ABI 0 兼容                 | 自动化实现测试 | `packages/app-sdk/test/{context,legacy-adapter,exports}.test.ts`                                                                                                  | AC-02, AC-05, AC-06        |
| [TC-03](./cases/TC-03.md) | 零处理器快速回传 `unhandled` 与并发 `requestId` 保护                              | 自动化实现测试 | `apps/cli/test/context.test.ts`                                                                                                                                   | AC-02, AC-05, AC-06        |
| [TC-04](./cases/TC-04.md) | 二阶段 LIFO `finalize()` 否决短路与错误回滚                                       | 自动化实现测试 | `apps/cli/test/context.test.ts`                                                                                                                                   | AC-02, AC-05, AC-06        |
| [TC-05](./cases/TC-05.md) | `ShutdownCancelFrame` 中止栅栏与 `activeShutdownCount` 引用保护                   | 自动化实现测试 | `apps/cli/test/context.test.ts`                                                                                                                                   | AC-02, AC-05, AC-06        |
| [TC-06](./cases/TC-06.md) | 三大 Host IPC 分发器统一拦截与握手能力探测                                        | 自动化实现测试 | `apps/cli/test/{app-sdk-abi,cli-daemon-branches,daemon-session-registry}.test.ts`                                                                                 | AC-02, AC-05, AC-06        |
| [TC-07](./cases/TC-07.md) | 只读 Viewer、干净态 Editor 优雅关闭与未决 `pendingDraft` 保留                     | 自动化实现测试 | `packages/open-sdk/test/{session,run-lifecycle}.test.ts`                                                                                                          | AC-03, AC-04, AC-06        |
| [TC-08](./cases/TC-08.md) | 脏态 Editor Hot Exit 本机草稿暂存与 `confirmedCid` 不变量                         | 自动化实现测试 | `packages/open-sdk/test/{session,run-lifecycle}.test.ts`                                                                                                          | AC-03, AC-06               |
| [TC-09](./cases/TC-09.md) | 草稿暂存缺失或失败时的安全拒绝与状态回滚                                          | 自动化实现测试 | `packages/open-sdk/test/{session,run-lifecycle}.test.ts`                                                                                                          | AC-03, AC-05, AC-06        |
| [TC-10](./cases/TC-10.md) | `negotiateShutdown()` 与并发 `apply`/`save` 队列串行化                            | 自动化实现测试 | `packages/open-sdk/test/session.test.ts`                                                                                                                          | AC-03, AC-06               |
| [TC-11](./cases/TC-11.md) | 自定义 `onShutdownRequest` 否决、`signal.aborted` 栅栏与退场刷盘顺序              | 自动化实现测试 | `packages/open-sdk/test/run-lifecycle.test.ts`                                                                                                                    | AC-02, AC-03, AC-06        |
| [TC-12](./cases/TC-12.md) | `@ipab/mcp-apps-sdk` 二阶段接线与 `EmbedDetachDirtyPolicy` 去耦合                 | 自动化实现测试 | `packages/mcp-apps-sdk/test/{start,embedded-session-host}.test.ts`                                                                                                | AC-01, AC-02, AC-04, AC-06 |
| [TC-13](./cases/TC-13.md) | `@ipab/web-app-sdk` HTTP 排空退出与旧上下文兼容                                   | 自动化实现测试 | `packages/web-app-sdk/test/{graceful,server}.test.ts`                                                                                                             | AC-02, AC-04, AC-05, AC-06 |
| [TC-14](./cases/TC-14.md) | 四态结果映射与绝不静默升级 Force Kill                                             | 自动化实现测试 | `apps/cli/test/daemon-session-registry.test.ts`                                                                                                                   | AC-02, AC-05, AC-06        |
| [TC-15](./cases/TC-15.md) | 延迟拆卸 Embed／通道与移除盲目 `clearOpenDraftForRun`                             | 自动化实现测试 | `apps/cli/test/{daemon-session-registry,daemon-embed-session}.test.ts`                                                                                            | AC-02, AC-03, AC-04, AC-06 |
| [TC-16](./cases/TC-16.md) | `settledExit` 原子晚到交接、单飞去重与协商中途主动退出                            | 自动化实现测试 | `apps/cli/test/{daemon-session-registry,daemon-session-registry-branches}.test.ts`                                                                                | AC-02, AC-05, AC-06        |
| [TC-17](./cases/TC-17.md) | `killSession` 抢占协商、跨平台进程树回收与存活诚实核验                            | 自动化实现测试 | `apps/cli/test/{daemon-session-registry,daemon-process}.test.ts`                                                                                                  | AC-02, AC-05, AC-06        |
| [TC-18](./cases/TC-18.md) | `Daemon shutdown` HTTP 409 延缓关停与 `force: true` 覆盖                          | 自动化实现测试 | `apps/cli/test/{daemon,daemon-api}.test.ts`                                                                                                                       | AC-02, AC-05, AC-06        |
| [TC-19](./cases/TC-19.md) | `detached` 空闲超时退避与 `embed_parent_cleanup` 拒绝提升托管                     | 自动化实现测试 | `apps/cli/test/{daemon-session-registry,daemon-embed-session}.test.ts`                                                                                            | AC-01, AC-04, AC-05, AC-06 |
| [TC-20](./cases/TC-20.md) | CLI `ipab session close`、MCP `session_close` 与 Browser Host `/close` 语义对齐   | 自动化实现测试 | `apps/cli/test/{daemon-api,daemon-mcp-tools,daemon-browser-host}.test.ts`                                                                                         | AC-01, AC-02, AC-06        |
| [TC-21](./cases/TC-21.md) | 启动期 `starting` 保护与存量 Open／MCP／非 MCP 分类安全降级                       | 自动化实现测试 | `apps/cli/test/{daemon-session-registry,daemon-session-lifecycle}.test.ts`                                                                                        | AC-05, AC-06               |
| [TC-22](./cases/TC-22.md) | CLI-origin 能力校验、心跳 `shutdownAck` 与权威退出证据对账                        | 自动化实现测试 | `apps/cli/test/{cli-daemon-branches,daemon-session-registry,daemon-api}.test.ts`                                                                                  | AC-02, AC-04, AC-05, AC-06 |
| [TC-23](./cases/TC-23.md) | `allowedCloseActions` 纯 OS 级矩阵、自关保护、未知 PID `cleanup` 与 `OutputGuard` | 自动化实现测试 | `apps/cli/test/system-console.test.ts`                                                                                                                            | AC-01, AC-04, AC-06        |
| [TC-24](./cases/TC-24.md) | `controlVersion` OS 级不变量、操作落盘与服务端工具 Schema                         | 自动化实现测试 | `apps/cli/test/system-console.test.ts`, `bundles/system-console/test/server.test.ts`                                                                              | AC-01, AC-02, AC-06        |
| [TC-25](./cases/TC-25.md) | 运行中操作区收敛与 `CloseConfirmDialog` OS 级确认                                 | 自动化实现测试 | `bundles/system-console/test/console.test.tsx`                                                                                                                    | AC-01, AC-04, AC-06        |
| [TC-26](./cases/TC-26.md) | `SessionInspector` 四态结果面板与后续引导动作                                     | 自动化实现测试 | `bundles/system-console/test/console.test.tsx`                                                                                                                    | AC-02, AC-05, AC-06        |
| [TC-27](./cases/TC-27.md) | `EmbeddedSessionFrame` 协商关闭与后台分离交互                                     | 自动化实现测试 | `bundles/system-console/test/embedded-session.test.tsx`                                                                                                           | AC-01, AC-04, AC-06        |
| [TC-28](./cases/TC-28.md) | 双入口一致、零抢焦点、`Escape` 恢复焦点与窄屏无溢出                               | 自动化实现测试 | `bundles/system-console/test/{console,mcp-view}.test.tsx`                                                                                                         | AC-02, AC-06               |
| [TC-29](./cases/TC-29.md) | `open-note` 脏态／干净态协商退出与草稿恢复                                        | 自动化实现测试 | `bundles/open-note/test/app.test.ts`, `apps/cli/test/open-drafts-and-lifecycle.test.ts`                                                                           | AC-03, AC-06               |
| [TC-30](./cases/TC-30.md) | 内置只读 Viewer、手动建连 App 与项目模板协商退出                                  | 自动化实现测试 | `bundles/{template-viewer/test/server,testcase-viewer/test/app,system-console/test/server,swarm-explorer/test/server}.test.ts`, `apps/cli/test/templates.test.ts` | AC-04, AC-06               |

### 部署测试（端到端／手工）

| ID                        | 用例标题                                                      | 类别     | 目标环境                                              | 映射 AC                    |
| ------------------------- | ------------------------------------------------------------- | -------- | ----------------------------------------------------- | -------------------------- |
| [TC-31](./cases/TC-31.md) | 全量质量门禁 `pnpm check` 与本机内置 Bundle／Daemon 刷新      | 部署测试 | 本机工作区 / `local` Swarm / 真实 Daemon              | AC-06                      |
| [TC-32](./cases/TC-32.md) | `open-note` 脏态协商关闭 Hot Exit 与草稿恢复实测              | 部署测试 | 本机真实 Daemon + VS Code MCP Apps & Browser Web UI   | AC-01, AC-02, AC-03, AC-06 |
| [TC-33](./cases/TC-33.md) | 只读 Viewer、独立 `exec`／Web App 关闭与 Console 自关保护实测 | 部署测试 | 本机真实 Daemon + VS Code MCP Apps & Browser Web UI   | AC-01, AC-04, AC-06        |
| [TC-34](./cases/TC-34.md) | 嵌入式子 Session 协商关闭与后台分离实测                       | 部署测试 | 本机真实 Daemon + System Console（MCP Apps / Web UI） | AC-01, AC-04, AC-06        |
| [TC-35](./cases/TC-35.md) | App 拒绝、超时不强杀与显式 Force Kill 实测                    | 部署测试 | 本机真实 Daemon + System Console（MCP Apps / Web UI） | AC-02, AC-05, AC-06        |

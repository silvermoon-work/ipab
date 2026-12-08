# 实现记录（Ledger）：IPAB System Console

## 实现内容（做了哪些东西）

- 主实现提交：`8dc48fb7e12d2a4a402bae2fcad73d7db9138d33`
- 惰性 SQLite 性能优化提交：`a4761534f98d3b4d89de29f0814bf6c316d5b45e`
- 交付模块与核心改动：
  1. **`@ipab/ipfs-store`**（[retention.ts](../../../../packages/ipfs-store/src/retention.ts)、[store.ts](../../../../packages/ipfs-store/src/store.ts)、[index.ts](../../../../packages/ipfs-store/src/index.ts)）：
     - 新增只读 `Retention.observe()` 与
       `IpfsStore.observeRetention()`；仅读取本地块 inventory 与保留引用，不触发网络 fetch、retain/release 或 GC；
     - 统计单 owner 内 CIDv1 去重字节、多 owner 允许重叠、全集
       `protectedBytes`、临时保护 `tempProtection`（intents / directIntents /
       stages），`reclaimableBytes` 固定返回 `null`；支持 `maxBlocks` 与
       `timeoutMs` 限额及缺块 `complete: false`。
  2. **`@ipab/open-sdk`**（[session.ts](../../../../packages/open-sdk/src/session.ts)、[host.ts](../../../../packages/open-sdk/src/host.ts)）：
     - 新增 `OpenSessionReport` 类型及可选 `reportOpenSession` 端口与
       `onDiagnostic`；按单调 `sequence`
       报告初始化、编辑、还原（`dirty: false`）、`save`/`checkpoint`、`finishing`
       及终态，失败不回滚已提交模型编辑，关闭前有界 drain。
  3. **`@ipab/cli` 宿主桥接与 Built-in App CAR 复用**：
     - 复用 M3-d 管线：在
       [builtin-apps.ts](../../../../apps/cli/src/builtin-apps.ts) 注册
       `system-console`（`reserved: true`），在
       [builtins.ts](../../../../apps/cli/src/builtins.ts) 暴露
       `appCids`、`reservedAppNames` 与 `resolveReservedBuiltinApp()`，并更新
       [turbo.json](../../../../apps/cli/turbo.json) 输入；随 CLI 构建生成并校验
       `apps/cli/dist/builtins/app.system-console.car`；
     - 在
       [context.ts](../../../../apps/cli/src/context.ts)、[ipc.ts](../../../../apps/cli/src/ipc.ts)、[daemon-api.ts](../../../../apps/cli/src/daemon-api.ts)
       新增精确随包 `appCid`
       授信（`createConsoleGrant`）、保留名优先解析、5 个 ≤32 字符窄 IPC 操作（`consoleQuery`/`consoleRefresh`/`consoleClosePreview`/`consoleCloseCommit`/`reportOpenSession`）、`ActiveRunSession`
       `phase`（`prepared`/`running`/`finalizing`）与 `finalizing`
       落库交接窗口保护；
     - 在
       [daemon-session-registry.ts](../../../../apps/cli/src/daemon-session-registry.ts)
       新增无副作用 `snapshotSessions()`/`snapshotSession()`、单调
       `reportOpenSessionMetadata()` 与真实核验
       `closeSessionVerified()`（保存失败回滚可重试绝不强杀、CLI 未注销返回
       `uncertain`、拒绝误杀存活 PID 的 `cleanup`）；
     - 新增
       [system-console.ts](../../../../apps/cli/src/system-console.ts)（`SystemConsoleHost`：8 类只读白名单查询、分层连接观测与只读 Hub 探测、两步确认关闭票据与重启转
       `uncertain`
       持久化、控制台自关闭防死锁）、[diagnostics-journal.ts](../../../../apps/cli/src/diagnostics-journal.ts)（跨进程 SQLite
       journal，200 条/8
       KiB 上限，惰性打开，写失败不影响业务）、[logs.ts](../../../../apps/cli/src/logs.ts)（`readRedactedLogPage`
       跨页边界区间脱敏与 symlink/TOCTOU 校验），并在
       [hub-client.ts](../../../../apps/cli/src/hub-client.ts) 与
       [hub-cli.ts](../../../../apps/cli/src/hub-cli.ts) 接入观测回调。
  4. **`@ipab/system-console`**（[bundles/system-console/](../../../../bundles/system-console/)）：
     - 无业务输入静态 Config Bundle 只读启动（`startOpenApp` +
       `createOpenSession(readOnly: true)` +
       `createMcpAppServer(exposeWriteLifecycle: false)`）；
     - 提供 11 个领域 MCP 工具、`ui://ipab/system-console` 原生 MCP App
       UI（经 Daemon `ui://ipab/session-host` 呈现）、独立回环 Web UI（opaque
       sandbox iframe）与结构化文本回退；共享 5 视图 React 控制面（Overview /
       Runs & Sessions / Connections / Storage & Retention /
       Diagnostics）、活跃 3 秒轮询与隐藏暂停、键盘可访问两步关闭确认弹窗与深浅色主题。

## 测试用例变更记录

- 新增：
  - `packages/ipfs-store/test/observe-retention.test.ts`（`release-e2e`，1 个综合用例，覆盖 TC-08
    / TC-17）
  - `packages/open-sdk/test/report-session.test.ts`（`mock`，2 个用例，覆盖 TC-04）
  - `apps/cli/test/system-console.test.ts`（`unit` 3 + `mock` 8 + `release-e2e`
    4，共 15 个用例，覆盖 TC-01–TC-10、TC-13–TC-16、TC-18–TC-21）
  - `bundles/system-console/test/server.test.ts`（`unit` 2 + `mock` 3 +
    `release-e2e` 1，共 6 个用例，覆盖 TC-12、TC-14）
  - `bundles/system-console/test/console.test.tsx`（`mock`，3 个用例，覆盖 TC-11）
  - `bundles/system-console/test/mcp-view.test.tsx`（`mock`，3 个用例，覆盖 TC-11、TC-14）
  - `bundles/system-console/test/bootstrap.test.tsx`（`mock`，4 个用例，覆盖 TC-11）
- 修改：
  - `apps/cli/test/template-bundles.test.ts`：保持“打包 seed（`builtin:template.*`/`builtin:skill.*`）不进入运行时
    `builtins.pins`”语义，同时允许 Built-in App 只读 Pin（`builtin:app.*`）。
- 删除：无。
- 提交 commit：`8dc48fb7e12d2a4a402bae2fcad73d7db9138d33`、`a4761534f98d3b4d89de29f0814bf6c316d5b45e`。

## 验证记录（验了哪些东西）

以下均为包含上述提交的本机实测（Node `26.14.0`、pnpm `11.28.12`、Windows）：

1. **全仓库根检查 `pnpm check`**（含
   `format-check`、`turbo run build`、`lint-package`、`typecheck`、`lint-workspace --max-warnings=0`、`test-ci`
   全 26 个包，并随正常 `pre-push`
   hook 再次验证）：**退出码 0，全部通过**（`apps/cli` `test-ci` 64 文件 / 892
   passed，`@ipab/system-console` 全部通过）。
2. **完整覆盖率门禁（四项全局 90% 阈值）**：
   - `pnpm --filter @ipab/ipfs-store test-coverage`：**通过**（9 文件 / 64
     passed；Stmts 95.83%、Branch 90.62%、Funcs 96.03%、Lines 96.28%）。
   - `pnpm --filter @ipab/open-sdk test-coverage`：**通过**（9 文件 / 76
     passed；Stmts 98.17%、Branch 90.04%、Funcs 97.43%、Lines 98.97%）。
   - `pnpm --filter @ipab/system-console test-coverage`：**通过**（4 文件 / 16
     passed，含真实回环 Web SSR + 11 个 MCP 工具 + `ui://ipab/system-console`
     `release-e2e`；Stmts 94.58%、Branch 90.34%、Funcs 95.17%、Lines 97.58%）。
3. **CLI 真实集成与专项回归**：
   - `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/template-bundles.test.ts test/system-console.test.ts test/builtin-apps.test.ts`：**通过**（3 文件 /
     36 passed，包含真实 `DaemonService` +
     `SessionRegistry.execSession({ app: "system-console" })` 离线启动、MCP
     `console_overview`/`console_storage`、`fetchViewHtml(ui://ipab/system-console)`、独立 Web
     `/frame/index.html` 与 `closeSessionVerified`）。
   - 注：未在此声称已跑完三环境 GitHub Actions Release
     validation；端到端安装与本机实际运行自测将在 `deployment` 阶段执行并记录。

# 实现记录（Ledger）

> 本文件记录 Idea `2026121103425a53`（`open-session-reuse-uri-save`）在
> `implementation` 阶段的实际代码交付、测试用例变更与真实本地验证结果。

## 实现内容（做了哪些东西）

核心实现提交：`e61118f6`（`feat(open): add active session reuse, realtime sync, CLI daemon detach, and target saveTarget`），严格遵守分层边界（Layer
0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk` 零改动）：

1. **Layer 2 `@ipab/open-sdk`（`packages/open-sdk/`）**：
   - `src/host.ts`：定义 Layer 2 窄可选扩展类型 `OpenTargetHostInfo` /
     `OpenTargetHostSaveResult` / `OpenTargetHostExtension`，在
     `createHostStorage` 中特征检测并适配 `getOpenTarget` 与 `saveOpenTarget`。
   - `src/session.ts`：导出
     `OpenTargetInfo`、`OpenTargetSaveOptions`、`OpenTargetSaveResult`（3-way 冲突字段
     `baseCid` / `localCid` / `remoteCid`）；扩展
     `OpenStorage`、`OpenSessionReport`（`targetBaseCid`）及
     `OpenSession`（`target`、`saveTarget()`）；实现串行队列内的
     `saveTarget()`（无变更返回 `unchanged`、成功更新基线并保持活跃、冲突保留
     `localCid` 且不覆写基线）；`checkpoint()` 与 `finish()`
     保持既有语义不隐式写回。
   - `src/mcp-apps/index.ts`：`session_state` 扩展返回
     `target: OpenTargetInfo | null`，不自动注册默认 `save` 工具（opt-in by App
     only）。
   - `src/mcp-apps/view.ts`：新增并导出
     `OPEN_SESSION_UPDATED_NOTIFICATION`（`ui/notifications/session-updated`）与
     `subscribeOpenSessionUpdates`（防抖合并、非 dirty 自动刷新、dirty 本地草稿保护、终态回调与可选低频兜底轮询）。
2. **Host 扩展、Daemon 复用/实时推送与 CLI 统一托管（`apps/cli/`）**：
   - `src/context-types.ts`、`src/context.ts`、`src/ipc.ts`、`src/daemon-api.ts`：为通过
     `ipab://<swarm>/<path>` 打开的会话绑定不可变最小权限 `openTarget`，新增
     `getOpenTarget()` 与 `saveOpenTarget({ cid, expectCid })`
     IPC 原语；CAS 写入直接写内容 Bundle CID（不包 Version
     Bundle）；冲突时在单一 `SwarmContext` 上读取并确保远端 `remoteCid`
     完整可读、保持目标 Path 不变与 `localCid` 保留，返回
     `{ status: "conflict", uri, baseCid, localCid, remoteCid }`。
   - `src/daemon-session-registry.ts`、`src/cli-daemon.ts`：实现只读预解析
     `resolveOpenTarget` 与确定性 `OpenReuseKey`（URI / 裸 CID
     / 本地路径+快照 CID + App CID）、`inFlightOpenByKey` 并发去重、`newSession`
     显式新建、`exec` 永不复用与无 `ipab.mcp` 通道批处理 App 兼容、单调
     `eventSeq` 内存事件广播器（含自定义无上报 App 非只读 `tools/call`
     兜底）、`waitForSessionEvent` 与 `waitForSessionExit`。
   - `src/daemon-browser-host.ts`：新增受 Host/Origin 与 Cookie 保护的同源 SSE 端点
     `GET /ui/sessions/:id/events`，外壳建立 `EventSource` 并向内层 iframe 转发
     `ui/notifications/session-updated`。
   - `src/daemon-mcp.ts`、`src/daemon-mcp-shell.ts`、`src/mcp-bridge.ts`：`session_open`
     新增 `newSession` 并返回 `reused`；新增 app-only `session_ui_wait`
     长等待工具；嵌入式 Shell 维护等待循环并向内层 iframe 转发
     `ui/notifications/session-updated`。
   - `src/daemon-api.ts`、`src/daemon-client.ts`、`src/cli.ts`：新增
     `GET /v1/sessions/:id/wait`，将 `ipab open` 与 `ipab exec`
     统一切换至 Daemon 托管并默认立即返回退出码 0，支持 `--new` 与
     `--wait`（SIGINT 仅本地 detach 不杀共享会话）。
3. **内置示例与文档（`bundles/open-note/`、`docs/open-app.md`）**：
   - `bundles/open-note/src/model.ts`、`src/note.ts`、`src/mcp-view.ts`、`scripts/ipab-prebuild.mjs`：接入
     `subscribeOpenSessionUpdates` 实现多端免刷新实时同步 + dirty 保护；按
     `target.writable` 条件 opt-in 注册 `save`
     工具与渲染 Save 按钮；CAS 冲突时展示 `baseCid` / `localCid` / `remoteCid`
     冲突条与以远端为基线覆盖保存交互。
   - `docs/open-app.md`、`bundles/open-note/README.md`：更新 Open 复用、Daemon 托管即时返回、实时同步及目标写回文档。

## 测试用例变更记录

- **新增**：
  - `packages/open-sdk/test/save-target.test.ts`（覆盖 `TC-15`：`saveTarget`
    多次保存、无变更、CAS 冲突与重试、opt-in 边界、`checkpoint`/`finish`
    隔离、非可写目标拒绝与 Host 适配器特征检测）
  - `apps/cli/test/open-session-reuse-and-sync.test.ts`（覆盖
    `TC-01`–`TC-06`、`TC-10`、`TC-11`：URI/CID/本地快照复用匹配、不兼容与终态不复用、`newSession`
    与 `exec` 排除、并发去重、viewport/openBrowser 行为、Browser Host SSE 与 MCP
    `session_ui_wait`）
  - `apps/cli/test/open-target-save-and-cli.test.ts`（覆盖
    `TC-07`–`TC-09`、`TC-13`、`TC-14`：CLI `ipab open`/`exec` 即时返回与
    `--new`/`--wait` detach、Host `getOpenTarget`/`saveOpenTarget`
    CAS 写入与冲突返回）
- **修改**：
  - `packages/open-sdk/test/mcp-apps-view.test.ts`（新增 `TC-12`
    视图实时订阅与 dirty 保护测试）
  - `packages/open-sdk/test/mcp-apps-server.test.ts`（同步校验
    `session_state.target`）
  - `bundles/open-note/test/fixtures.ts`、`note-mcp-apps.test.ts`、`mcp-view.test.ts`（新增
    `TC-16` opt-in `save` 工具、实时同步与 CAS 冲突 UI 测试）
  - `apps/cli/test/daemon-mcp-tools.test.ts`、`daemon-api.test.ts`、`exec-output-access.test.ts`、`management.test.ts`、`system-console.test.ts`、`app-authoring.test.ts`、`open.test.ts`、`runtime.test.ts`（适配新增
    `session_ui_wait` 工具及 Daemon 托管 `open`/`exec` 默认即时返回 + `--wait`
    契约）
- **删除**：无
- **提交 commit**：`e61118f6`、`326a9f6f`（`fix(open-note): flush dirty draft before save, checkpoint, and finish`）、`a7e1c442`（`fix(browser-host,open-note): allow forms in browser host iframe and bind Apply click directly`）

## 验证记录（验了哪些东西）

以下检查均在最新实现提交（`e61118f6`、`326a9f6f`、`a7e1c442`）上真实运行并通过：

- `pnpm exec prettier --check packages/open-sdk apps/cli bundles/open-note docs/open-app.md`：**PASS**
- `pnpm run typecheck`（16 个包，26/26 turbo tasks）：**PASS**
- `pnpm run lint`（全仓库 ESLint `--max-warnings=0`）：**PASS**（0 errors, 0
  warnings）
- `pnpm --filter @ipab/open-sdk run build && pnpm --filter @ipab/open-sdk run lint-package && pnpm --filter @ipab/open-sdk run test`：**PASS**（9
  test files, 66 tests passed）
- `pnpm --filter @ipab/open-note run build && pnpm --filter @ipab/open-note run test`：**PASS**（8
  test files, 41 tests passed）
- `pnpm --filter @ipab/cli run build`：**PASS**
- `@ipab/cli` 定向与回归 Vitest 套件：
  - `open-session-reuse-and-sync.test.ts`（8/8）、`open-target-save-and-cli.test.ts`（3/3）、`daemon-session-registry.test.ts`、`daemon-session-ipc.test.ts`、`daemon-browser-host.test.ts`、`daemon-mcp-tools.test.ts`、`daemon-mcp-shell.test.ts`、`daemon-api.test.ts`、`exec-output-access.test.ts`、`management.test.ts`：**PASS**（188
    passed）
  - `system-console.test.ts`（18/18）、`app-authoring.test.ts`（12/12）、`open.test.ts`（10/10）、`runtime.test.ts`（51/51）：**PASS**（91
    passed）
- Code review sub-agent 审查并修复了 `saveOpenTarget`
  CAS 冲突分支中远端 Swarm 子块拉取复用同一 `SwarmContext` 的边界缺陷。

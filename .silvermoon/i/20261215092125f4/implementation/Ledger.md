# 实现记录（Ledger）

## 实现内容（做了哪些东西）

- 基线实现提交：`bab8c2c1`（`feat(cli): gate nested Open App embedding by per-run permissions`，从
  `origin/agents/open-app-session-embed-permission-idea` 的 `a900dbc3`
  整合至 3-layer split 后的最新 `origin/main` `ffa5a774`）。
- 核心代码改动（24 个文件，`+2744 / -569`）：
  1. **能力声明与构建契约**：新增 `apps/cli/src/app-capabilities.ts`，并在
     `apps/cli/src/app-authoring.ts` 支持 `ipab.yaml` 顶层
     `capabilities: [session.embed]`，生成规范字节的
     `resources/ipab-capabilities.v1.json`，保持 `node-app.v1`
     与旧版 App 完全兼容。
  2. **宿主策略与按实例授权**：在
     `apps/cli/src/daemon-api.ts`、`apps/cli/src/daemon-hub.ts`、`apps/cli/src/cli-daemon.ts`、`apps/cli/src/space.ts`
     启动时快照解析
     `IPAB_SESSION_EMBED_ALLOWLIST`（非法混合列表整表失效并告警），对每个运行实例按声明与精确 App
     CID 独立决策并输出 `[session.embed]` 审计日志。
  3. **双运行路径与权限迁移**：打通 Daemon 托管路径与 CLI/prepared
     HTTP 通道桥接路径（`/v1/runs/:runId/channels/...`）上的
     `ipab.embed/v1`，支持 `ipab.mcp` 与 `ipab.embed/v1`
     任意开流顺序、单父会话绑定与独立断开；在 `apps/cli/src/system-console.ts`
     与 `apps/cli/src/ipc.ts`
     完成 Console 四项内部权限规范化（`daemon.observe`、`session.close`、`session.embed`、`session.note.edit`）并拒绝旧名。
  4. **逐层嵌套、视图 CSP 隔离与保存交接**：在
     `apps/cli/src/daemon-embed-session.ts`、`apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/daemon-static-assets.ts`、`apps/cli/src/daemon-browser-host.ts`
     取消固定 `maxEmbedDepth`
     授权上限，改由每层独立授权，通过作用域视图 URL 隔离共享资产 CID 的
     `frame-src` CSP 与缓存头，并在子 Editor 成功 `save`
     时经由父运行独立 retain 新版本及在 `events.snapshot.retainedBundleCid`
     上报。
  5. **文档更新**：同步更新
     `README.md`、`docs/open-app.md`、`docs/reference.md`。
- **3-layer split 说明（已迁出上层 SDK 包）**：`packages/mcp-apps-sdk` 与
  `packages/open-sdk` 已在主干 `b59990d7` 迁出本仓，当前通过 catalog 依赖
  `@ipab/mcp-apps-sdk@0.1.0-rc.3` 与 `@ipab/open-sdk@0.1.0-rc.6`。已实测确认
  `@ipab/mcp-apps-sdk@0.1.0-rc.3` 运行时原样透传
  `events.snapshot.retainedBundleCid`；原 `a900dbc3`
  中对上述两包的 TypeScript 可选类型声明、`IFRAME_LOAD_ERROR`
  脱敏文案与包内 README 更新需在对应外部 SDK 仓库单独同步。

## 测试用例变更记录

- 新增：`apps/cli/test/app-capabilities.test.ts`（TC-01/02/03 声明解析与宿主策略边界）。
- 修改：
  - `apps/cli/test/app-authoring-prebuild.test.ts`（TC-01 构建期 `capabilities`
    校验与保留路径冲突）。
  - `apps/cli/test/system-console.test.ts`、`apps/cli/test/session-notes.test.ts`（TC-04
    Console 四项权限改名与旧名拒绝）。
  - `apps/cli/test/daemon-api.test.ts`（TC-03/06/08
    prepared 双向开流顺序、TC-16 保存交接与跨库导入、TC-17 交接竞态）。
  - `apps/cli/test/daemon-embed-session.test.ts`、`apps/cli/test/daemon-embed-session-boundaries.test.ts`（TC-07/09/10/11/14/15/17 附件隔离、复用隔离、只读协议、防环/防自嵌入、并发预占、撤销回收）。
  - `apps/cli/test/daemon-embed-http.test.ts`（TC-12 同资产 CID 作用域视图 CSP 与缓存隔离）。
  - `apps/cli/test/cli-daemon-branches.test.ts`（策略解析与分支覆盖）。
- 删除：无（已迁出仓库的
  `packages/mcp-apps-sdk/test/embedded-session-host.test.ts` 未在本仓保留）。
- 提交 commit：`bab8c2c1`

## 验证记录（验了哪些东西）

1. **定向 Vitest 套件**（commit `bab8c2c1`）：
   - 命令：`pnpm --filter @ipab/cli exec vitest run --config ../../vitest.config.ts test/app-capabilities.test.ts test/app-authoring-prebuild.test.ts test/daemon-embed-session.test.ts test/daemon-embed-session-boundaries.test.ts test/daemon-embed-http.test.ts test/daemon-api.test.ts test/system-console.test.ts test/session-notes.test.ts test/cli-daemon-branches.test.ts`
   - 结果：9 个测试文件、269 个用例全部通过（exit 0）。
2. **仓库根级全量门禁**（commit `bab8c2c1`）：
   - 命令：`pnpm check`（含
     `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）
   - 结果：全部 7 个核心包通过（exit 0）。
3. **真实浏览器多层嵌入与双路径保存 E2E（TC-05、TC-06、TC-13、TC-16）**：
   - 环境：基于候选构建 `node .\apps\cli\dist\main.js`、独立隔离
     `IPAB_STATE_DIR`、`IPAB_DAEMON_UI_PORT=0`、真实无头 Microsoft Edge
     `159.0.4402.55`（Python Playwright `channel="msedge"`），真实
     `@ipab/open-sdk` Editor `E` 与真实 `@ipab/mcp-apps-sdk`
     `createEmbeddedSessionHostBridge` 容器 `P` / `P'` / `P0` / `legacy` / `M` /
     `M0`（`M` 与 `M0` 共享同一资产 CID
     `bafybeig76g4vbqk552j7nkr6x4o4ghn6ohcdbnjzt4m5mzgot4izivlndy`）。
   - 结果：`D-01`、`D-02`（托管路径 + prepared `mcp-first` / `embed-first`
     双开流顺序 + 断开 embed 后 MCP 存活 + 子回收后父复读新版本与附属文件 SHA-256 一致）、`D-03`（`M0 -> M`
     与 `M -> M0` 双向缓存预热隔离、4 层帧树
     `sandbox="allow-scripts allow-forms"`、撤销后 `404` +
     `Cache-Control: no-store` +
     `frame-src 'none'`、父关闭级联零孤立会话）全部通过（exit 0）。

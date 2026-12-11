# 实现记录（Ledger）：Phase 3 — 既有 App SDK 收敛、Open 单轨化与本地浏览器 MCP App Host

## 实现内容（做了哪些东西）

1. **`@ipab/web-app-sdk` Layer 0 对齐（`7b1a5b4`）**：
   - `packages/web-app-sdk/package.json` 新增 `@ipab/app-sdk` 依赖；
   - `packages/web-app-sdk/src/index.ts` 将 `RunWebAppOptions.context`
     放宽为可选 `WebAppContext | IpabAppContext`（省略时默认调用
     `getAppContext()`），并完全向后兼容既有 `WebAppContext`；
   - 更新 `packages/web-app-sdk/README.md`，明确其为与 MCP 无关的独立本地 Web
     App SDK。
2. **`@ipab/open-sdk` 彻底单轨化与 Layer 2 重构（`7b1a5b4`）**：
   - 移除 `@ipab/web-app-sdk`
     依赖、`OpenWebInterface`、`editor.web`、`startOpenApp`、回环 HTTP `/mcp` 与
     `stdout OpenDescriptor`；
   - `packages/open-sdk/src/host.ts` 将 `OpenHostContext` 对齐为
     `IpabAppContext & IpabOpenSessionExtension`，`createHostStorage` 改用 Layer
     0 `context.get`（含受限目录递归遍历，零 `inspectBundle`
     依赖），`readOpenFile` 委托 `readBoundedStream`；
   - `packages/open-sdk/src/run.ts` 通过 `openChannel("ipab.mcp")` +
     `createIpabChannelTransport` 零端口运行，内置 `createDrainingChannel` 在
     `finish`/`cancel` 关闭前排空在途 JSON-RPC 响应并保留信号中断撤销语义；
   - `packages/open-sdk/src/mcp-apps/index.ts` 与 `view.ts` 全部委托/重导出自
     `@ipab/mcp-apps-sdk`（移除重复实现与废弃的 `toolMap`）。
3. **Daemon 本地浏览器伪 Agent Host（`7b1a5b4`）**：
   - 新增 `apps/cli/src/daemon-browser-host.ts` 实现
     `/ui/sessions/:sessionId`、`/ui/sessions/:sessionId/status` 与
     `/ui/sessions/:sessionId/rpc`，包含每会话独立 256-bit
     `uiToken`、`HttpOnly; SameSite=Strict`
     Cookie、回环 Host/Origin 校验、`<iframe sandbox="allow-scripts" srcdoc>`
     与严格 nonce CSP；
   - 接入
     `apps/cli/src/{daemon,daemon-session-registry,daemon-api,daemon-client,cli-daemon,cli,swarm}.ts`，支持
     `ipab open` 自动在本地浏览器打开纯 MCP App（`--no-open`
     可关闭自动弹窗），关页不终止会话且与 MCP Agent Host 共享同一 Session。
4. **下线 `@ipab/bundle-viewer-sdk` 与
   `templates/bundle-viewer`（`7b1a5b4`）**：
   - 删除 `packages/bundle-viewer-sdk/` 与 `templates/bundle-viewer/`；
   - 更新
     `apps/cli/src/template-source.ts`（`seedTemplateNames = ["node", "web-app"]`）、`scripts/package-smoke.mjs`（冒烟包数
     `9 -> 8`）、`.github/workflows/publish-npm.yaml`、`turbo.json`、`package.json`
     与 `pnpm-lock.yaml`。
5. **5 个内置 Bundle 单轨迁移（`7b1a5b4`）**：
   - 迁移
     `bundles/open-note`、`bundles/swarm-explorer`、`bundles/system-console`、`bundles/testcase-viewer`、`bundles/template-viewer`
     至单轨 MCP App，移除双轨 Web UI 与 `@ipab/bundle-viewer-sdk` /
     `@ipab/web-app-sdk` 依赖。
6. **全仓文档与 Skill 同步（`a998b00`）**：
   - 同步更新根
     `README.md`、`CONTRIBUTING.md`、`docs/{agent-project,design-overview,open-app,reference,release-roadmap,swarm-explorer}.md`、`packages/{app-sdk,mcp-apps-sdk,open-sdk,web-app-sdk}/README.md`
     与 `skills/ipab/references/USAGE.md`。

## 测试用例变更记录

- **新增**：
  - `packages/web-app-sdk/test/context.test.ts`（TC-04：Layer 0 `IpabAppContext`
    对齐、目录节点拒绝、省略 `context` 回退 `globalThis.ipab` 与旧
    `WebAppContext` 兼容）
  - `apps/cli/test/daemon-browser-host.test.ts`（TC-05、TC-06、TC-07：Browser
    Host 安全校验、MCP Apps 协议桥接、关页保活与跨端共享 Session）
- **修改**：
  - `packages/open-sdk/test/{drain,host,mcp-apps-server,mcp-apps-view,report-session,run,run-lifecycle,session}.test.ts`（TC-01..TC-03）
  - `apps/cli/test/{template-bundles,app-authoring-prebuild,swarm-workflow-catalog,swarm-workflow-daemon,swarm-workflow-membership}.test.ts`（TC-08）
  - `bundles/open-note/test/{app,interfaces,main,mcp-view,note-mcp-apps}.test.ts`（TC-09）
  - `bundles/swarm-explorer/test/{app,fixture,mcp-view,runtime,server}.test.ts(x)`
    与
    `bundles/system-console/test/{console,mcp-view,server}.test.ts(x)`（TC-10）
  - `bundles/testcase-viewer/test/{app,entries,mcp-apps,mcp-view,viewer}.test.ts(x)`
    与 `bundles/template-viewer/test/{browser,load,server}.test.ts(x)`（TC-11）
- **删除**：
  - `packages/open-sdk/test/open.test.ts`（旧双轨 HTTP `/mcp` 与
    `OpenDescriptor` 测试）
  - `packages/bundle-viewer-sdk/test/*`（随包下线删除）
  - `bundles/open-note/test/browser.test.ts`、`bundles/swarm-explorer/test/bootstrap.test.tsx`、`bundles/system-console/test/bootstrap.test.tsx`（旧双轨 Web
    UI 测试）
- **提交 commit**：`7b1a5b4`（核心实现与迁移）、`a998b00`（全仓文档同步）、`f6d090a`（CLI
  `ipab open` / `ipab exec` 接线 `ipab.mcp` 与 Browser
  Host）、`28645e6`（Browser Host 独立 `/view`
  端点隔离 CSP 修复）、`0cdfb7a`（非交互 `spawn` 补齐 `windowsHide: true`）

## 验证记录（验了哪些东西）

以下验证均基于包含 `7b1a5b4`、`a998b00`、`f6d090a`、`28645e6` 与 `0cdfb7a`
全部改动的代码实测通过：

- `pnpm install`：`Scope: all 27 workspace projects`，`Already up to date`
- `pnpm check`：**PASS（exit code 0）**
  - `format-check`：通过
  - `build`：`26/26` tasks 成功
  - `check-static`：`typecheck` `37/37`、`lint-package` `16/16` 成功
  - `lint`：通过（0 errors, 0 warnings）
  - `test-ci`：`52/52` tasks 成功（其中 `@ipab/cli`：68 files passed / 921 tests
    passed；`@ipab/open-sdk`：8 files / 61 tests passed；`@ipab/web-app-sdk`：6
    files / 43 tests passed；`@ipab/open-note`：8 files / 37 tests
    passed；`@ipab/testcase-viewer`：6 files / 22 tests
    passed；`@ipab/template-viewer`：4 files / 19 tests passed）
- 8 个公开交付包 `publint --strict`（`turbo run lint-package` 覆盖
  `@ipab/app-sdk`、`@ipab/mcp-apps-sdk`、`@ipab/open-sdk`、`@ipab/web-app-sdk`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/ipfs-store`、`@ipab/cli`）：**全部通过（All
  good!）**
- `pnpm --filter @ipab/swarm-explorer test`（含 2 个 `release-e2e`）：**8/8
  files，63/63 tests passed**
- `pnpm --filter @ipab/system-console test`（含 `release-e2e`）：**12/12 tests
  passed**
- `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/daemon-browser-host.test.ts`：**3/3
  tests passed（TC-05..TC-07）**
- 全仓残留扫描（`bundle-viewer-sdk|templates/bundle-viewer`
  覆盖代码、脚本、配置与活跃文档）：**0 处残留**

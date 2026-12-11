# 实现记录（Ledger）：IPAB App SDK Hierarchy 与最小内核 ABI（总追踪）

> 对应总追踪 Idea：`202612090608be75`。

## 实现内容（做了哪些东西）

本总追踪 Idea 的代码与文档实现已按三个阶段子 Idea 依次合入 `main`（当前基线
`5b7ef684`）：

1. **Phase 1（`202612090906ae07`）— Layer 0 `@ipab/app-sdk`
   最小内核 ABI 与通用 IPC 信道**：
   - 核心提交：`af4d426`（`feat(app-sdk): implement Layer 0 minimal kernel ABI and generic IPC subchannels`），部署验收提交
     `09d76ed`。
   - 交付零运行时依赖包
     `@ipab/app-sdk`（6 项正交原语：`abiVersion`、`appCid`、`capabilities`、`get`、`put`、`openChannel`
     / `IpabChannel`）及 `apps/cli` 内核侧 `ContextServer` 通用 JSON-RPC
     2.0 子通道路由器。
2. **Phase 2（`202612090906962a`）— Layer 1 `@ipab/mcp-apps-sdk` 独立零双轨 MCP
   Apps 层与单 Session 虚拟化**：
   - 核心提交：`a0f16b5`（`feat(mcp-apps-sdk): add Layer 1 zero-port MCP Apps SDK and pure browser view client`）、`60ef8ee`（`feat(cli): wire ContextServer ipab.mcp channel and 6 Session Shell protocol fixes`），格式化与验收合入
     `0bd2adc`。
   - 交付零双轨、零 TCP 端口的 `@ipab/mcp-apps-sdk`（服务端基于
     `openChannel("ipab.mcp")` + 纯浏览器 `/view` 客户端），并补齐
     `Session Shell` 与 `SessionRegistry`
     6 项协议保真修正及单 Session 虚拟化隔离。
3. **Phase 3（`2026120909067f73`）— Layer 2 既有 App
   SDK 收敛、Open 单轨化与本地浏览器 MCP App Host**：
   - 核心提交：`7b1a5b4`（核心实现与迁移）、`a998b00`（全仓文档与 Skill 同步）、`f6d090a`（CLI
     `ipab open`/`exec` 接线 `ipab.mcp` 与 Browser Host）、`28645e6`（Browser
     Host 独立 `/view` 端点 CSP 隔离）、`0cdfb7a`（非交互 `spawn` 补齐
     `windowsHide: true`）。
   - 完成 `@ipab/web-app-sdk` Layer 0 对齐、`@ipab/open-sdk` 彻底单轨化与 Layer
     2 重构、Daemon 本地浏览器伪 Agent Host（`/ui/sessions/:sessionId`）、下线
     `@ipab/bundle-viewer-sdk` 与
     `templates/bundle-viewer`、以及 5 个内置 Bundle 单轨迁移。

## 测试用例变更记录

本总追踪 Idea 不直接新增业务代码测试；各阶段自动化与端到端测试用例均已在对应子 Idea 实现提交中交付，详见：

- Phase
  1（`af4d426`）：`packages/app-sdk/test/*.test.ts`、`apps/cli/test/{app-sdk-abi,app-sdk-channel-e2e}.test.ts`（覆盖
  `TC-01`~`TC-17`）。
- Phase
  2（`a0f16b5`、`60ef8ee`）：`packages/mcp-apps-sdk/test/*.test.ts`、`apps/cli/test/daemon-mcp-apps-phase2.test.ts`（覆盖
  `TC-01`~`TC-12` 及跨会话切换隔离回归）。
- Phase
  3（`7b1a5b4`）：`packages/web-app-sdk/test/context.test.ts`、`apps/cli/test/daemon-browser-host.test.ts`、以及
  `@ipab/open-sdk` 与 5 个内置 Bundle 的单轨迁移回归用例；移除已下线的
  `@ipab/bundle-viewer-sdk` 与旧双轨测试。

## 验证记录（验了哪些东西）

- **TC-01（三层 SDK 依赖单向性与已下线包零残留）**：核对
  `main`（`5b7ef684`）上 4 个 SDK 的 `package.json`——`@ipab/app-sdk`
  零运行时依赖，`@ipab/mcp-apps-sdk` 仅依赖 `@ipab/app-sdk` /
  `@modelcontextprotocol/sdk` / `zod`，`@ipab/open-sdk` 依赖 `@ipab/app-sdk` 与
  `@ipab/mcp-apps-sdk`（无 `@ipab/web-app-sdk`），`@ipab/web-app-sdk` 仅依赖
  `@ipab/app-sdk`；`packages/bundle-viewer-sdk` 与 `templates/bundle-viewer`
  均已不存在。
- **TC-02（整仓 `pnpm check` 回归）**：在 Node `v26.14.0` /
  `pnpm@11.28.12`、基线 `5b7ef684` 上实测 `pnpm install --frozen-lockfile` 与
  `pnpm check` 全部通过（exit code `0`：`format-check` 通过、`build`
  `18/18`、`lint-package` `20/20`、`typecheck` `30/30`、`lint-workspace` `1/1` 0
  warnings、`test-ci` `36/36`）。

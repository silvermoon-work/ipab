# 需求规格：Phase 3 — 既有 App SDK 收敛、Open 单轨化与本地浏览器 MCP App Host

> 所属总追踪 Idea：`202612090608be75`（App SDK Hierarchy 总追踪）。
>
> 前置依赖：Phase 1（`202612090906ae07`，已完成并验收：`af4d426` /
> `09d76ed`）、Phase 2（`202612090906962a`，已完成并验收：`a0f16b5` / `60ef8ee`
> / `0bd2adc`）。
>
> 状态：需求细化稿，待用户审阅确认。

## 问题背景

Phase 1（Layer 0 `@ipab/app-sdk`：6 项正交原语与 `open-session` / `raw-block`
扩展）与 Phase 2（Layer 1 `@ipab/mcp-apps-sdk`：基于 `openChannel("ipab.mcp")`
零端口承载标准 MCP，严格零双轨、零 `@ipab/open-sdk` / `@ipab/web-app-sdk` /
`@ipab/bundle` 依赖，并落地 Daemon `ContextServer` 与
`Session Shell`）均已完成并合入 `main`。

但仓库内既有的三个 App SDK 与 CLI 打开链路仍停留在分层之前的双轨形态：

1. **`@ipab/open-sdk` 存在双轨与重复实现**：仍自带独立的 MCP
   Apps 服务端与浏览器 JSON-RPC 视图桥接（`src/mcp-apps/{index,view}.ts`），仍通过
   `stdout OpenDescriptor` + 回环 HTTP `/mcp` 暴露接口，且强依赖
   `@ipab/web-app-sdk` 迫使 Open App（如 `bundles/open-note`）同时维护 Web
   UI 与 MCP App View 两套前端。
2. **CLI `ipab open` 缺少直接打开纯 MCP App 的本地浏览器宿主**：在 MCP 场景下
   `Agent Host` 通过 `Session Shell` 渲染 MCP App
   View，但在 CLI 场景下若移除 Open App 的第二套 Web UI，需要由 `IPAB Daemon` /
   CLI 提供本地浏览器伪 Agent Host（Standalone MCP App Host）承载同一套 `ui://`
   View，才能保持 `ipab open` 完整可用。
3. **`@ipab/web-app-sdk` 与 `@ipab/bundle-viewer-sdk` 的定位需收口**：
   - `@ipab/web-app-sdk` 应明确定位为**与 MCP 场景无关的独立本地 Web App
     SDK**，并与 Layer 0 `@ipab/app-sdk` 对齐上下文边界；
   - `@ipab/bundle-viewer-sdk` 本质上是“Web 版的只读 Open”，在 Open
     App 统一收敛为 `@ipab/open-sdk`（纯 MCP App + CLI 本地浏览器伪 Agent
     Host）后已无独立保留必要。

## 目标与预期结果

1. **在 Daemon / CLI 交付「本地浏览器伪 Agent Host（Standalone MCP App
   Host）」**：
   - `IPAB Daemon` 通过本地回环 HTTP 提供受安全校验（一次性 token /
     Origin 限制）的轻量浏览器宿主页面，复用 MCP Apps Host 协议（对接
     `Session Shell` / `DaemonMcpServer` 与对应 `sessionId` 的 `ipab.mcp`
     信道）在系统浏览器中渲染任意 MCP App 的 `ui://` View。
   - 用户通过 CLI 执行 `ipab open <target>` 时，可直接通过本地浏览器打开纯 MCP
     App（与在 Agent Host 中通过 MCP 打开共享同一套 UI 与同一个
     `OpenSession`）。
2. **`@ipab/open-sdk` 彻底移除双轨，重构为纯 Layer 2 Open 领域框架**：
   - 构建在 `@ipab/app-sdk`（Layer 0）与 `@ipab/mcp-apps-sdk`（Layer
     1）之上，专注 Open 文档模型、事务、原格式保存、Checkpoint、Finish 与 Cancel 等领域能力。
   - 彻底移除 `@ipab/open-sdk` 对 `@ipab/web-app-sdk` 的依赖、移除 `web`
     选项、移除回环 HTTP `/mcp` 与 `stdout OpenDescriptor`，并移除内部重复的 MCP
     Apps 服务端与浏览器 JSON-RPC 桥接实现，统一复用
     `@ipab/mcp-apps-sdk`（`openChannel("ipab.mcp")`、`createMcpAppServer` /
     `startMcpApp` 与 `/view`）。
3. **全仓 Open App 与内置 Bundle 迁移至单轨 MCP App**：
   - 迁移 `bundles/open-note`（移除重复的 Web UI 代码，仅保留单一 MCP App
     View）并验证完整 Open 生命周期（含 CLI 浏览器伪 Agent Host 与 MCP Agent
     Host 两种入口、Checkpoint、Finish、Cancel、保存重试与响应排空）。
   - 同步迁移仓库内其他依赖 `@ipab/open-sdk`
     的内置 Bundle（`bundles/swarm-explorer`、`bundles/system-console`、`bundles/testcase-viewer`）至纯 MCP
     App 单轨，确保全仓构建与测试回归全绿。
4. **明确 `@ipab/web-app-sdk` 定位并下线 `@ipab/bundle-viewer-sdk`**：
   - **保留 `@ipab/web-app-sdk`**：明确定位为与 MCP 场景无关的独立本地 Web App
     SDK，对齐 Layer 0 `@ipab/app-sdk`（并兼容既有 `WebAppContext`
     调用方式），保留 `templates/web-app`。
   - **移除 `@ipab/bundle-viewer-sdk` 与
     `templates/bundle-viewer`**：不再维护“Web 版 Open”轨道；清理 `apps/cli`
     中的 `bundle-viewer` 脚手架模板注册与发布清单配置，并将受影响的
     `bundles/testcase-viewer`（含本地目录预览场景）与 `bundles/template-viewer`
     收敛至单轨方案或合理归宿。
5. **全仓文档、构建图与交付清单一致**：
   - 同步更新仓库根 `README.md`、`CONTRIBUTING.md`、`docs/`、各 SDK
     `README.md`、`skills/ipab/`、workspace 依赖与
     `turbo.json`、`scripts/package-smoke.mjs` 及
     `.github/workflows/publish-npm.yaml`。

## 范围与非目标

### 范围

- 在 `apps/cli`（Daemon / CLI）实现本地浏览器伪 Agent Host（Standalone MCP App
  Host），支撑 `ipab open` 打开纯 MCP App。
- 重构 `packages/open-sdk` 为构建在 `@ipab/app-sdk` + `@ipab/mcp-apps-sdk`
  之上的无双轨 Layer 2 框架，彻底解除对 `@ipab/web-app-sdk` 的依赖并移除重复 MCP
  Apps 实现与回环 HTTP `/mcp`。
- 迁移
  `bundles/open-note`、`bundles/swarm-explorer`、`bundles/system-console`、`bundles/testcase-viewer`
  等依赖 `@ipab/open-sdk` 的内置 Bundle。
- 对齐 `packages/web-app-sdk`（定位为与 MCP 无关的独立本地 Web App SDK）并检查
  `templates/web-app`。
- 移除 `packages/bundle-viewer-sdk` 与
  `templates/bundle-viewer`，清理 CLI 模板清单、发布配置并处理
  `bundles/template-viewer`。
- 更新仓库根文档、各 SDK
  README、skill 参考文档、workspace 构建图与交付清单配置。

### 非目标

- 不破坏 Phase 1（`@ipab/app-sdk`）已冻结的 6 项核心原语 ABI，也不破坏 Phase
  2（`@ipab/mcp-apps-sdk`）零双轨、零 Open/Web/Bundle 依赖的层级隔离约束。
- 不破坏 Open App 的核心内容编辑、Checkpoint、Finish、Cancel 与原格式保存语义。
- 不将本地浏览器伪 Agent
  Host 扩展为公网远程托管或新的多用户认证系统（仅限本地回环）。
- 不在未获明确授权前执行 npm 正式发布。

## 验收标准

1. **CLI 与 MCP 共享单一 MCP App UI**：`ipab open` 可通过本地浏览器伪 Agent
   Host 打开纯 MCP App，并与 MCP Host 接入共享同一套 `ui://` View 与会话状态。
2. **`@ipab/open-sdk` 彻底单轨且零重复实现**：不再依赖
   `@ipab/web-app-sdk`，不再维护独立的 MCP
   Apps 服务端/视图 JSON-RPC 桥接与回环 HTTP `/mcp`，全部复用 `@ipab/app-sdk` 与
   `@ipab/mcp-apps-sdk`。
3. **内置 Bundle 全部回归通过**：`bundles/open-note`、`bundles/swarm-explorer`、`bundles/system-console`、`bundles/testcase-viewer`
   及 `packages/open-sdk` / `apps/cli`
   全部测试（含 Checkpoint、Finish、Cancel、保存重试、响应排空与浏览器宿主交互）通过。
4. **`@ipab/web-app-sdk` 与 `@ipab/bundle-viewer-sdk`
   处置落地**：`@ipab/web-app-sdk` 保持为独立的本地 Web App
   SDK 且边界清晰；`@ipab/bundle-viewer-sdk` 与 `templates/bundle-viewer`
   已彻底清理且无残留断链。
5. **全仓质量门禁与文档一致**：`pnpm check` 全绿，根文档、SDK
   README、`skills/ipab/`、workspace 构建图与交付清单完全同步。

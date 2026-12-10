# 调研范围：Phase 3 — 既有 App SDK 收敛、Open 单轨化与本地浏览器 MCP App Host

> 所属总追踪 Idea：`202612090608be75`（App SDK Hierarchy 总追踪）。
>
> 请在「用户关注」列确认您关注的问题（`[x]` 将写入核心设计
> `technical-spec/Spec.md`，`[ ]` 由 Agent 补充调研写入
> `technical-spec/Supplemental.md`），并可按需补充其他关注问题。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                                                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | **Q1. `@ipab/open-sdk` 对外接口与行为变更**：彻底移除双轨（移除 `@ipab/web-app-sdk` 依赖、`web` 选项、回环 HTTP `/mcp` 与 `stdout OpenDescriptor`）并重构至 `@ipab/app-sdk` + `@ipab/mcp-apps-sdk` 之上后，`@ipab/open-sdk`、`@ipab/open-sdk/mcp-apps`、`@ipab/open-sdk/mcp-apps/view` 有哪些导出增删、类型签名变化、运行时行为变化以及旧 `OpenHostContext` 兼容边界？ |
| [x]      | **Q2. `@ipab/web-app-sdk` 对外接口与行为变更**：明确定位为与 MCP 场景无关的独立本地 Web App SDK 并对齐 Layer 0 `@ipab/app-sdk` 后，`@ipab/web-app-sdk` 与 `@ipab/web-app-sdk/browser` 的公开接口、上下文入参及运行时行为是否会产生使用方可感知变更？                                                                                                                   |
| [x]      | **Q3. `@ipab/bundle-viewer-sdk` 下线的使用方可感知影响**：移除 `@ipab/bundle-viewer-sdk` 与 `templates/bundle-viewer` 后，对 `ipab init` 模板选项、既有 Viewer 类 Bundle（如 `testcase-viewer` 的本地文件夹预览、`template-viewer`）及既有使用方有哪些可感知接口/命令变更与替代方案？                                                                                  |
| [x]      | **Q4. CLI `ipab open` 与本地浏览器伪 Agent Host 的用户可感知行为**：以 Daemon 本地浏览器伪 Agent Host 替代 Open App 自带 Web UI 后，`ipab open`（含 `--no-open`、本地目录输入、浏览器窗口关闭/重连、与 MCP Host 共享会话、Checkpoint/Finish/Cancel）在使用方视角下有哪些可感知行为变化？                                                                               |
| [ ]      | **Q5. 本地浏览器伪 Agent Host 的内部架构与安全设计**：Daemon 本地回环 HTTP 如何复用 `Session Shell` / `DaemonMcpServer` 承载 `ui://` View，以及一次性 token、Origin 校验、CSP 与会话生命周期回收机制如何设计？                                                                                                                                                         |
| [ ]      | **Q6. `@ipab/open-sdk` 内部存储与上下文重构方案**：如何基于 Layer 0 `IpabAppContext`（`get` / `openChannel`）与 `requireOpenExtension` 重构 `OpenStorage`（替代旧 `readFile` / `inspectBundle`）并消除与 `@ipab/mcp-apps-sdk` 的重复实现？                                                                                                                             |
| [ ]      | **Q7. 仓库内置 Bundle 的单轨迁移范围与测试方案**：`bundles/open-note`、`bundles/swarm-explorer`、`bundles/system-console`、`bundles/testcase-viewer`、`bundles/template-viewer` 各自迁移至纯 MCP App 单轨（并清理冗余 Web UI 代码）的具体改造方案与回归测试覆盖范围是什么？                                                                                            |
| [ ]      | **Q8. Workspace 构建图、交付清单与全仓文档同步范围**：`package.json`、`turbo.json`、`scripts/package-smoke.mjs`、`.github/workflows/publish-npm.yaml`、根 `README.md`、`docs/*`、`skills/ipab/*` 与各 SDK `README.md` 需要同步更新哪些条目？                                                                                                                           |

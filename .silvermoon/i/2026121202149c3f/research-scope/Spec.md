# 调研范围

> 本文件列出
> `2026121202149c3f`（`mcp-apps-esm-viewer`）阶段待调研的关键问题清单；详细的代码库实证与调研结果记录于
> [Findings.md](./Findings.md)。

## 待调研关键问题

| 用户关注 | 编号 | 调研问题                                                                                                                                                                                                                                         |
| -------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [x]      | Q1   | Daemon 浏览器宿主（`daemon-browser-host.ts`）与外部 MCP Agent Host 壳层（`daemon-mcp-shell.ts`）下，严格 CSP（`buildAppViewCsp`、`SESSION_HOST_CSP`）与受限嵌套 `<iframe sandbox="allow-scripts" srcdoc="...">` 的交互机制及最小安全边界是什么？ |
| [x]      | Q2   | `daemon-browser-host.ts`、`daemon-mcp-shell.ts` 与 `@ipab/mcp-apps-sdk/view` 当前如何传递与暴露 `hostCapabilities`，如何无误报地声明嵌入式子视图能力并诊断不支持或旧版宿主？                                                                     |
| [x]      | Q3   | `@ipab/mcp-apps-sdk` 与 `@ipab/open-sdk` 如何在不引入多余依赖、不突破 `ipab.mcp` 帧预算（`IPAB_CHANNEL_DEFAULT_MAX_FRAME_BYTES`）的前提下，实现会话级内容寻址 Viewer 白名单授权、路径校验与标准 MCP 交付（`tools/call` vs `resources/read`）？   |
| [x]      | Q4   | `@ipab/mcp-apps-sdk/view` 与 `@ipab/open-sdk/mcp-apps/view` 如何设计嵌入式子视图宿主、`postMessage` 协议、精确 `(cid, entry)` 缓存、惰性加载、快速切层防竞态、局部错误隔离与无副作用 teardown？                                                  |
| [x]      | Q5   | 现有测试体系（Vitest、`unit`/`mock`/`release-e2e`、`jsdom`、真实浏览器验证）与 `bundles/*` 结构如何支撑本能力的自动化验证，以及如何构建供用户验收的可运行 Demo App？                                                                             |

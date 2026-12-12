# 测试规格（Test Spec 索引）

> Idea：`2026121202149c3f`（`mcp-apps-esm-viewer`）
> 上游依据：[test-scope/Spec.md](../test-scope/Spec.md)、[technical-spec/Spec.md](../technical-spec/Spec.md)、[technical-spec/Supplemental.md](../technical-spec/Supplemental.md)

## 公共测试环境与前置条件

- **运行时**：Node.js 版本与根 `.node-version` 一致，通过 `pnpm`
  安装并构建工作区包（`@ipab/mcp-apps-sdk`、`@ipab/open-sdk`、`@ipab/cli`）。
- **自动化分层**：
  - `unit` / `mock`：离线执行，纳入 `pnpm check-ci` 与
    `pnpm test-coverage`（四项覆盖率均 `>= 90%`）。
  - `release-e2e`：真实构建 App
    CAR、拉起真实 CLI/Daemon 子进程并通过本机无头 Chromium/Edge（CDP）在真实浏览器引擎中执行。
- **手工部署验收**：通过 `examples/embedded-view-demo` 一键打包并离线启动 Daemon
  Browser Host，由用户在真实浏览器中逐项验证。

## 测试用例索引

| 用例编号 | 标题                                                                                               | 分类 / 标签               | 覆盖验收标准               | 对应测试文件 / 载体                                                                                                                            | 详细规格                           |
| -------- | -------------------------------------------------------------------------------------------------- | ------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| TC-01    | 服务端白名单鉴权、CID/路径严格校验与会话撤销                                                       | 自动化（`unit`）          | AC-04                      | `packages/mcp-apps-sdk/test/embedded-view.test.ts`                                                                                             | [cases/TC-01.md](./cases/TC-01.md) |
| TC-02    | 有界流预算、取消/断流防截断与 CSP `<meta>` / Module 安全封装                                       | 自动化（`unit`）          | AC-05                      | `packages/mcp-apps-sdk/test/embedded-view.test.ts`                                                                                             | [cases/TC-02.md](./cases/TC-02.md) |
| TC-03    | 浏览器宿主控制器：惰性加载、缓存、热更新、防竞态与超时/错误隔离                                    | 自动化（`unit`）          | AC-02, AC-06, AC-07        | `packages/mcp-apps-sdk/test/embedded-view-view.test.ts`                                                                                        | [cases/TC-03.md](./cases/TC-03.md) |
| TC-04    | `daemon-browser-host`、`daemon-mcp-shell` 与 SDK 能力协商                                          | 自动化（`unit` / `mock`） | AC-08                      | `apps/cli/test/daemon-browser-host.test.ts`、`apps/cli/test/daemon-mcp-shell.test.ts`、`packages/mcp-apps-sdk/test/embedded-view-view.test.ts` | [cases/TC-04.md](./cases/TC-04.md) |
| TC-05    | Open SDK 导出集成与生命周期不变性                                                                  | 自动化（`unit` / `mock`） | AC-09                      | `packages/open-sdk/test/mcp-apps-embedded-view.test.ts`                                                                                        | [cases/TC-05.md](./cases/TC-05.md) |
| TC-06    | 真实 App CAR → Daemon Browser Host → 真实浏览器 E2E（嵌套 `srcdoc`、顶层 `await`、热更新与强隔离） | 自动化（`release-e2e`）   | AC-01, AC-02, AC-03, AC-05 | `apps/cli/test/embedded-view-e2e.test.ts`                                                                                                      | [cases/TC-06.md](./cases/TC-06.md) |
| TC-07    | 离线冷启动验证与真实 IPC/MCP 越权/穿越拒绝                                                         | 自动化（`release-e2e`）   | AC-04, AC-10               | `apps/cli/test/embedded-view-e2e.test.ts`                                                                                                      | [cases/TC-07.md](./cases/TC-07.md) |
| TC-08    | 用户验收 Demo（`examples/embedded-view-demo`）端到端交互走查                                       | 部署测试（手工 / 端到端） | AC-01..AC-10               | `examples/embedded-view-demo/`                                                                                                                 | [cases/TC-08.md](./cases/TC-08.md) |

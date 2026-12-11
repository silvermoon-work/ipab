# 测试规格（索引）

> 本文件是 Silvermoon Idea `2026121103425a53`（Open
> Session 自动复用、Daemon 托管即时返回与 App 主动 Save 写回目标 URI）的
> `test-spec` 阶段测试用例索引。每条测试用例均在 `./cases/<case-id>.md`
> 中独立维护，包含对应需求/技术规格、前置条件、操作步骤与可客观验证的预期结果。

## 公共测试环境与前置条件

- 运行环境：符合仓库根目录 `.node-version` 与 `package.json`
  `packageManager`（`pnpm`）要求的 Node.js 环境，依赖已通过 `pnpm install`
  安装。
- 自动化测试（`TC-01` ~
  `TC-16`）：基于仓库内各包的 Vitest 单元测试/集成测试与临时状态目录（`IPAB_STATE_DIR`
  / 临时本地 Swarm），用例之间相互隔离、不污染全局状态。
- 端到端测试（`TC-E2E-01` ~ `TC-E2E-02`）：本机运行最新构建的 `ipab`
  CLI 与本地 Daemon，结合本地 Swarm（`ipab://local/...`）、内置示例
  `bundles/open-note` 以及独立临时目录中的 `open-memo` / `memo-doc`
  Demo 进行验证。
- 冲突字段命名统一：所有涉及 CAS 冲突断言均采用技术规格定义的
  `baseCid`（期望基线 CID）、`localCid`（本地新派生候选 CID）与
  `remoteCid`（远端目标当前绑定 CID）。

## 实现测试（自动化）

| 编号    | 所属模块                           | 场景与简述                                                                                                                                                                                  | 用例文档                                                                                                   |
| ------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `TC-01` | Daemon SessionRegistry（复用匹配） | 不同别名/规范写法的同一 `ipab://<swarm>/<path>` 命中同一活跃 Open Session 并返回 `reused: true`                                                                                             | [TC-01-uri-reuse-normalized.md](./cases/TC-01-uri-reuse-normalized.md)                                     |
| `TC-02` | Daemon SessionRegistry（复用匹配） | 裸 CID 目标与内容未变更的本地目录/`.car` 目标按匹配键复用已有活跃 Open Session                                                                                                              | [TC-02-cid-and-local-snapshot-reuse.md](./cases/TC-02-cid-and-local-snapshot-reuse.md)                     |
| `TC-03` | Daemon SessionRegistry（复用匹配） | 显式指定不同 App、本地目录内容变更产生新快照 CID、或已有 Session 已 `finished`/`crashed`/`closing` 时不复用并创建新会话                                                                     | [TC-03-no-reuse-mismatch-and-terminal.md](./cases/TC-03-no-reuse-mismatch-and-terminal.md)                 |
| `TC-04` | Daemon SessionRegistry（复用匹配） | 传入 `newSession: true` 时强制新建独立 Open Session；`exec` 会话永不参与复用                                                                                                                | [TC-04-explicit-new-session-and-exec-excluded.md](./cases/TC-04-explicit-new-session-and-exec-excluded.md) |
| `TC-05` | Daemon SessionRegistry（并发去重） | 两个并发请求同时打开同一目标时合并为单个进程，且命中复用不产生多余的取消运行历史记录                                                                                                        | [TC-05-concurrent-open-coalescing.md](./cases/TC-05-concurrent-open-coalescing.md)                         |
| `TC-06` | Daemon SessionRegistry（多端附着） | 复用附着正确合并 `attachedViewports`、恢复 `detached` 状态为 `active`，并按调用方 `openBrowser` 决定是否唤起浏览器                                                                          | [TC-06-reuse-viewport-and-open-browser.md](./cases/TC-06-reuse-viewport-and-open-browser.md)               |
| `TC-07` | CLI `ipab open` / `ipab exec`      | `ipab open` 委托 Daemon 托管并默认立即返回退出码 0（含 `--json` 输出 `reused`），传入 `--new` 时创建新会话                                                                                  | [TC-07-cli-open-immediate-return-and-new.md](./cases/TC-07-cli-open-immediate-return-and-new.md)           |
| `TC-08` | CLI `ipab open` / `ipab exec`      | `ipab open --wait` 阻塞等待托管 Session 结束并返回退出状态；本地中断等待不杀死共享 Session                                                                                                  | [TC-08-cli-open-wait-and-detach.md](./cases/TC-08-cli-open-wait-and-detach.md)                             |
| `TC-09` | CLI `ipab open` / `ipab exec`      | `ipab exec` 对 MCP App 与普通无通道批处理 App 均由 Daemon 托管并默认立即返回，传入 `--wait` 时返回最终退出码与结果                                                                          | [TC-09-cli-exec-immediate-and-batch-wait.md](./cases/TC-09-cli-exec-immediate-and-batch-wait.md)           |
| `TC-10` | 多端实时同步（Browser Host）       | Daemon 浏览器 Host `GET /ui/sessions/:id/events` 校验同源/Cookie 并在 `revision`、Save 基线或终态变化时即时推送 `session_state` SSE 事件                                                    | [TC-10-browser-host-sse-push.md](./cases/TC-10-browser-host-sse-push.md)                                   |
| `TC-11` | 多端实时同步（MCP Shell）          | MCP app-only `session_ui_wait` 在新事件到达时立即返回并向内层 iframe 转发 `ui/notifications/session-updated`，自定义无 `reportOpenSession` 的 App 写工具调用也能触发更新信号                | [TC-11-mcp-shell-ui-wait-and-fallback.md](./cases/TC-11-mcp-shell-ui-wait-and-fallback.md)                 |
| `TC-12` | `@ipab/open-sdk/mcp-apps/view`     | `subscribeOpenSessionUpdates` 在非 dirty 时自动拉取 `session_state` 刷新视图，在 dirty 时不覆盖本地草稿而是触发远端更新回调                                                                 | [TC-12-view-realtime-sync-and-dirty-guard.md](./cases/TC-12-view-realtime-sync-and-dirty-guard.md)         |
| `TC-13` | Host `open-session` 扩展           | 可写 URI 打开时 `getOpenTarget` 返回目标元数据且 `saveOpenTarget` 执行带 `expectCid` 的 CAS 写入并更新基线；裸 CID / 本地目录返回 `null` 并拒绝写回                                         | [TC-13-host-open-target-capability-and-cas.md](./cases/TC-13-host-open-target-capability-and-cas.md)       |
| `TC-14` | Host `open-session` 扩展           | 外部更新 URI 后调用 `saveOpenTarget` 返回结构化 `status: "conflict"`（含 `baseCid`、`localCid`、`remoteCid`），目标 Path 未变更且 `localCid` 保留在 Store、不终止 Session                   | [TC-14-host-save-target-cas-conflict.md](./cases/TC-14-host-save-target-cas-conflict.md)                   |
| `TC-15` | `@ipab/open-sdk`（Layer 2）        | `session.saveTarget()` 支持多次 Save 并保持 Session 活跃、无变更返回 `unchanged`、冲突返回含三方 CID 的 `conflict`；SDK 不自动注册默认 `save` 工具，`checkpoint` 与 `finish` 不隐式修改 URI | [TC-15-sdk-save-target-lifecycle-and-opt-in.md](./cases/TC-15-sdk-save-target-lifecycle-and-opt-in.md)     |
| `TC-16` | `bundles/open-note` 示例适配       | `open-note` 视图接入实时同步、按 `target.writable` 条件暴露 opt-in `save` 工具与按钮，并在 CAS 冲突时展示冲突信息与以远端为基线的覆盖确认                                                   | [TC-16-open-note-realtime-save-and-conflict.md](./cases/TC-16-open-note-realtime-save-and-conflict.md)     |

## 部署测试（端到端／手工）

| 编号        | 所属场景                           | 场景与简述                                                                                                                                                                                     | 用例文档                                                                                                       |
| ----------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `TC-E2E-01` | CLI ↔ MCP 双向协作与实时同步       | CLI `ipab open` 与 MCP `session_open` 双向打开 `ipab://local/demo/memo-doc`，验证自动复用同一 `sessionId`、CLI 即时返回、任一端修改另一端免刷新实时可见，且关闭 CLI/浏览器不误杀共享会话       | [TC-E2E-01-cli-mcp-bidirectional-reuse-and-sync.md](./cases/TC-E2E-01-cli-mcp-bidirectional-reuse-and-sync.md) |
| `TC-E2E-02` | 可写 URI 主动 Save 与 CAS 冲突解决 | 通过 `ipab://local/demo/memo-doc`（及 `open-note`）验证多次 Save 写回后重新打开继承最新版、仅 Finish/Checkpoint 不隐式回写，以及外部修改 URI 触发 CAS 冲突后在活跃会话内完成冲突解决并保存成功 | [TC-E2E-02-uri-active-save-and-cas-conflict.md](./cases/TC-E2E-02-uri-active-save-and-cas-conflict.md)         |

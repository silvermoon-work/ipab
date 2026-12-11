# 测试范围

> 本文件分为「实现测试（自动化）」与「部署测试（端到端／手工）」两大类，采用树形分组仅列出用例名称与简短描述；具体前置条件、步骤与断言将在
> `test-spec` 阶段按单用例文件展开。

## 实现测试（自动化）

- **Daemon SessionRegistry 同目标自动复用（Open 语义层）**
  - **匹配键与复用判定**
    - `TC-01-uri-reuse-normalized`：不同别名/规范写法的同一
      `ipab://<swarm>/<path>` 命中同一活跃 Open Session 并返回 `reused: true`
    - `TC-02-cid-and-local-snapshot-reuse`：裸 CID 目标与内容未变更的本地目录/`.car`
      目标按匹配键复用已有活跃 Open Session
    - `TC-03-no-reuse-mismatch-and-terminal`：显式指定不同 App、本地目录内容变更产生新快照 CID、或已有 Session 已
      `finished`/`crashed`/`closing` 时不复用并创建新会话
    - `TC-04-explicit-new-session-and-exec-excluded`：传入 `newSession: true`
      时强制新建独立 Open Session；`exec` 会话永不参与复用
    - `TC-05-concurrent-open-coalescing`：两个并发请求同时打开同一目标时合并为单个进程，且命中复用不产生多余的取消运行历史记录
  - **多端附着与生命周期**
    - `TC-06-reuse-viewport-and-open-browser`：复用附着正确合并
      `attachedViewports`、恢复 `detached` 状态为 `active`，并按调用方
      `openBrowser` 决定是否唤起浏览器
- **CLI `ipab open` / `ipab exec` 统一 Daemon 托管与即时返回**
  - **默认即时返回与 `--new` / `--wait`**
    - `TC-07-cli-open-immediate-return-and-new`：`ipab open`
      委托 Daemon 托管并默认立即返回退出码 0（含 `--json` 输出 `reused`），传入
      `--new` 时创建新会话
    - `TC-08-cli-open-wait-and-detach`：`ipab open --wait`
      阻塞等待托管 Session 结束并返回退出状态；本地中断等待不杀死共享 Session
    - `TC-09-cli-exec-immediate-and-batch-wait`：`ipab exec` 对 MCP
      App 与普通无通道批处理 App 均由 Daemon 托管并默认立即返回，传入 `--wait`
      时返回最终退出码与结果
- **多端共享 Session 内存状态实时同步**
  - **Daemon 事件广播与双通道推送**
    - `TC-10-browser-host-sse-push`：Daemon 浏览器 Host
      `GET /ui/sessions/:id/events` 校验同源/Cookie 并在
      `revision`、Save 基线或终态变化时即时推送 `session_state` SSE 事件
    - `TC-11-mcp-shell-ui-wait-and-fallback`：MCP app-only `session_ui_wait`
      在新事件到达时立即返回并向内层 iframe 转发
      `ui/notifications/session-updated`，自定义无 `reportOpenSession`
      的 App 写工具调用也能触发更新信号
  - **`@ipab/open-sdk/mcp-apps/view` 订阅与 Dirty 保护**
    - `TC-12-view-realtime-sync-and-dirty-guard`：`subscribeOpenSessionUpdates`
      在非 dirty 时自动拉取 `session_state`
      刷新视图，在 dirty 时不覆盖本地草稿而是触发远端更新回调
- **Host 受控目标 URI 写回与 `@ipab/open-sdk` Save / Conflict 原语**
  - **Host 最小权限 `open-session` 扩展**
    - `TC-13-host-open-target-capability-and-cas`：可写 URI 打开时
      `getOpenTarget` 返回目标元数据且 `saveOpenTarget` 执行带 `expectCid`
      的 CAS 写入并更新基线；裸 CID / 本地目录返回 `null` 并拒绝写回
    - `TC-14-host-save-target-cas-conflict`：外部更新 URI 后调用
      `saveOpenTarget` 返回结构化 `status: "conflict"`（含
      `baseCid`、`localCid`、`remoteCid`），目标 Path 未变更且 `localCid`
      保留在 Store、不终止 Session
  - **`@ipab/open-sdk` Layer 2 原语与 opt-in 边界**
    - `TC-15-sdk-save-target-lifecycle-and-opt-in`：`session.saveTarget()`
      支持多次 Save 并保持 Session 活跃、无变更返回
      `unchanged`、冲突返回含三方 CID 的 `conflict`；SDK 不自动注册默认 `save`
      工具，`checkpoint` 与 `finish` 不隐式修改 URI
  - **`bundles/open-note` 示例适配**
    - `TC-16-open-note-realtime-save-and-conflict`：`open-note`
      视图接入实时同步、按 `target.writable` 条件暴露 opt-in `save`
      工具与按钮，并在 CAS 冲突时展示冲突信息与以远端为基线的覆盖确认

## 部署测试（端到端／手工）

- **CLI ↔ MCP 双向协作与实时同步（基于本地 Daemon 与 `open-memo` /
  `memo-doc`）**
  - `TC-E2E-01-cli-mcp-bidirectional-reuse-and-sync`：CLI `ipab open` 与 MCP
    `session_open` 双向打开 `ipab://local/demo/memo-doc`，验证自动复用同一
    `sessionId`、CLI 即时返回、任一端修改另一端免刷新实时可见，且关闭 CLI/浏览器不误杀共享会话
- **可写 URI 主动 Save 多次写回与 CAS 冲突解决**
  - `TC-E2E-02-uri-active-save-and-cas-conflict`：通过
    `ipab://local/demo/memo-doc`（及
    `open-note`）验证多次 Save 写回后重新打开继承最新版、仅 Finish/Checkpoint 不隐式回写，以及外部修改 URI 触发 CAS 冲突后在活跃会话内完成冲突解决并保存成功

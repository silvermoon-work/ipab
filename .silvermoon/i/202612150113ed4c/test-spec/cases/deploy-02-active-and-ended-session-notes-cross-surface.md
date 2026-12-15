# deploy-02：活跃与已结束会话的统一 UUID 及四端便签一致性

- **用例 ID**：`deploy-02-active-and-ended-session-notes-cross-surface`
- **类别**：部署测试（端到端实机验证）
- **映射 AC / 设计问题**：`AC-1`、`AC-3`、`AC-4`、`AC-5`、`AC-6` /
  `Q1`、`Q2`、`Q3`、`Q7`
- **执行载体**：本机真实 CLI + Daemon HTTP + Daemon MCP（`ipab mcp`）+ System
  Console（浏览器 Web UI 与 MCP Apps 双入口）

## 前置条件

- 已完成 `deploy-01`，本机最新 Daemon 健康运行。
- 本地 Swarm 中存在一个可由 `open-note` 打开的示例文档目标 `<target>`。
- 已启动 System Console（`ipab exec builtin://console`），可同时通过浏览器 Web
  UI 与支持 MCP Apps 的宿主客户端访问。

## 操作步骤

1. **新建会话并校验统一规范 UUID**：
   - 执行 `ipab open <target> --json`，记录返回的 `sessionId` 与 `runId`（记为
     `<uuid>`）。
   - 执行 `ipab session list`、`ipab session show <uuid>`，并在 Daemon MCP 调用
     `session_list`、`session_inspect({ sessionId: "<uuid>" })`，同时在 Console（浏览器与 MCP
     Apps 双入口）查看会话列表。
2. **活跃期四端写入与同步验证**：
   - CLI 首次设置：`ipab session note <uuid> "活跃期：正在核对配置项"`。
   - Daemon HTTP 读取：`GET /v1/sessions/<uuid>/note`（附带本机 Daemon Bearer
     token）。
   - Daemon
     MCP 更新：`session_note_set({ sessionId: "<uuid>", note: "活跃期：MCP 补充排查上下文", expectedNoteVersion: 1 })`。
   - System Console（浏览器 Web UI）：选中 `<uuid>`，在独立 `便签` 区块点击
     `编辑`，改为 `"活跃期：Console 人工确认"`，点击 `保存`；在 MCP
     Apps 入口刷新核对。
3. **关闭会话并验证终态 / 历史身份不变**：
   - 执行 `ipab session close <uuid>`，待会话进入 `finished`（或历史列表），执行
     `ipab session show <uuid> --json` 记录 `status`、`endedAt` 与 `outputCid`。
4. **已结束状态下的编辑、清空与事后补写分层核验**：
   - 在 System Console 历史/全部列表中选中 `<uuid>`，点击 `编辑`，补写
     `"事后总结：输出已归档可用于周报"`，点击 `保存`。
   - 执行 CLI 清空：`ipab session note <uuid> --clear`。
   - 再经 Daemon
     MCP 重新设置：`session_note_set({ sessionId: "<uuid>", note: "最终交接结论", expectedNoteVersion: 5 })`。
   - 分别在 CLI（`ipab session show <uuid>`、`ipab session note <uuid> --history`）、Daemon
     MCP（`session_note_history`）与 Console（点击
     `变更历史`）核对完整记录，并与步骤 3 记录的
     `status`、`endedAt`、`outputCid` 对比。

## 预期结果

- 步骤 1 中，`sessionId === runId === <uuid>`，全程为标准 UUIDv4，未生成任何
  `sN` 编号；无便签时 Console 列表与 `session show`
  保持原有简洁展示，无多余占位噪音。
- 步骤 2 中，CLI、Daemon HTTP、Daemon MCP 与 System Console（浏览器 Web UI + MCP
  Apps）四端实时读取到完全一致的 `note`、`noteUpdatedAt` 与递增
  `noteVersion`（`1 → 2 → 3`），且列表项仅在有便签时显示单行便签摘要。
- 步骤 3–4 中：
  - 关闭后会话与历史继续沿用同一 `<uuid>`；
  - 已结束状态下仍可正常编辑、清空与再设置（版本演进至
    `6`），进程不被复活，`status`、`endedAt` 与 `outputCid` 均未改变；
  - Console 与 CLI 明确区分 `便签更新于`（晚于 `endedAt`）与
    `运行结束时间`、`运行状态`、`保存与成果`，且不将便签显示为安全关闭信号；
  - 四端 `变更历史` 均按
    `#seq`（`1..6`）确定顺序完整展示每次设置、修改、清空的时间与修改前后值。

# 测试范围：US-07 安全结束工作

> **Idea ID**：`202612140815732f`（`console-us07-safe-close-and-cleanup`）
>
> **验收基准**：[需求规格](../requirements/Spec.md)（`AC-1`–`AC-7`）、[核心设计](../technical-spec/Spec.md)（`RQ-01`–`RQ-06`）与[补充设计](../technical-spec/Supplemental.md)（`RQ-07`–`RQ-09`）。

## 实现测试（自动化）

- **宿主控制面与注册表（`apps/cli` — `SystemConsoleHost` /
  `DaemonSessionRegistry`）**
  - **脏态收尾、保存失败中止与干净态确认输出**
    - `TC-01`（脏态三选一动作开放、保存失败中止与干净态 `close`
      确认输出）：验证存在 `dirty` 或 `hasPendingDraft` 时开放 `save` /
      `discard`，保存遇通道失败或 CAS 写回冲突时中止关闭并保留草稿不假报成功，以及干净态或只读 Open 会话执行
      `close` 时不触发保存、仅提交已确认结果。
  - **强制终止（`kill`）适用状态与输出语义**
    - `TC-02`（`kill` 适用状态、进程树终止与 `interrupted`
      语义）：验证仅对运行中、卡在关闭中或异常活进程的非自身会话开放
      `kill`（异常死进程拒绝 `kill`），强制终止进程后迁移至
      `interrupted`、不保存草稿且不产出正常确认输出，同时不影响此前已成功 `save`
      写回 Swarm Target 的内容。
  - **终态移除记录（`remove`）与删输出防误删守卫（`remove-with-output`）**
    - `TC-03`（纯历史 Run 解析、`remove` 仅删记录与保留 `local`
      Swarm 输出）：验证注册表终态会话与纯历史 `RunRecord`
      均支持终态清理（活跃 retention hold 阻断移除），`remove`
      仅移除本机历史记录与内部 retention 并完整保留 `local` Swarm 输出路径。
    - `TC-04`（`remove-with-output`
      两阶段防误删守卫与原子顺序）：验证 Preview 预检与 Commit 锁内复核在 `safe`
      时先卸载 `local` Swarm 输出再移除记录，命中 `missing`、`modified` 或
      `protected`（跨活跃会话与未删除历史引用冲突）时拒绝静默删除并保持记录与输出完整。
  - **统一安全边界、并发漂移与防重放票据**
    - `TC-05`（双层防自关硬拦截、精确内置 App CID 授权与不自动发布）：验证按
      `selfRunId` 与 `selfSessionId`
      在查询、预览与提交阶段硬拦截自关，仅授权精确内置 System Console App
      CID 且不暴露 Daemon
      token，同时确保任何收尾清理动作均不自动发布至其他共享 Swarm。
    - `TC-06`（全维度 `controlVersion`
      漂移与 Ticket 过期／单次消费防重放）：验证目标状态、脏态、进程存活或
      `localOutputActualCid` 发生外部变更时触发
      `CONSOLE_STALE_TARGET`，以及 Ticket 严格过期、单调用方限额、执行副作用前单次消费防重放与跨 Daemon 代际失效。
  - **诚实结果反馈与 `uncertain` 状态恢复**
    - `TC-07`（三维度诚实结果落盘与跨 Daemon 代际 `uncertain`
      恢复）：验证保存超时、`kill` 后进程仍存活及 Daemon 重启后旧代际 `closing`
      记录均诚实收敛为 `uncertain`
      且绝不自动重放，同时准确记录保存确认、进程退出与记录／输出清理状态。
- **服务端 MCP 工具契约（`bundles/system-console` — `server` / `mcp-view`）**
  - **16 个内置 MCP 工具向后兼容与 7 动作 Schema 校验**
    - `TC-08`（16 个内置 MCP 工具零增删改名与 7 动作契约透传）：验证内置 MCP 工具严格保持 16 个且名称不变，`console_close_preview`
      / `console_close_commit` / `console_close_status` 正确校验 7 项 `action`
      schema 并兼容纯历史 `runId`，在 Web HTTP 与 MCP 适配器间一致透传
      `outputGuard`、`recordRemoved`、`outputCleanup` 与错误码。
- **前端 UI、双入口与无障碍（`bundles/system-console` — `ConsoleApp` /
  `SessionInspector` / `CloseConfirmDialog`）**
  - **脏态三选一交互、保存失败反馈与取消流程**
    - `TC-09`（脏态三选一关闭交互、保存失败反馈与取消流程）：验证脏态会话清晰呈现「先保存再关闭 / 放弃草稿关闭 / 取消」三选一交互，保存失败时如实展示失败原因不假报成功，取消流程保持现状不变；自身会话禁用破坏性操作并显示防自关说明。
  - **四种动作区分、两阶段后果预览与防误删守卫切换**
    - `TC-10`（四类动作分组区分、预览后果文案与守卫拦截快捷切换）：验证正常关闭、强制终止、仅移除记录与移除记录并删除输出按状态清晰区分且两阶段预览后果明确，`remove-with-output`
      命中守卫时禁用确认删除、列出阻断原因与引用并支持快捷切换为「仅移除记录」，状态漂移或票据过期时支持重新预览。
  - **三维度诚实结果反馈面板与 `uncertain` 核查**
    - `TC-11`（三维度诚实结果面板与 `uncertain`
      核查建议）：验证操作完成后独立呈现保存确认、进程退出及记录与输出清理三维度事实，遇
      `uncertain`
      或连接中断时明确展示未确认状态与「刷新核验状态」引导，不伪造成功且不静默重放。
  - **双入口一致性、键盘无障碍与窄屏单栏适配**
    - `TC-12`（Web／MCP Apps 双入口一致、`Escape`
      焦点恢复与窄屏无溢出）：验证浏览器与 MCP
      Apps 嵌入式视图在动作可用性、两阶段确认、守卫拦截与结果反馈上保持一致，确认弹层支持
      `Escape`
      取消且不误关窄屏详情并正确恢复焦点，窄屏单栏下预览与结果可读且无横向溢出。

## 部署测试（端到端／手工）

- **内置 Console 构建、本机 Daemon 切换与 MCP Apps 实机验证**
  - **端到端部署与安全收尾闭环验收**
    - `TC-13`（内置 `app.console.car` 构建、CLI 链接与 Daemon 重启、绑定
      `ipab://local/apps/system-console` 及 MCP Apps 实测）：验证构建内置
      `app.console.car`、链接本机 CLI 并重启 Daemon、绑定至
      `ipab://local/apps/system-console`，通过 MCP
      Apps 启动新版 Console 并端到端实测安全关闭、强制终止、移除记录与带防误删守卫的删除输出闭环。

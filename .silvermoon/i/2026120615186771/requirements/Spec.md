# 需求规格：IPAB Runtime 与 Session 控制面 App Bundle

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` / M3-b）。

## 问题背景

IPAB 已具备基于 Node 子进程的 App 执行、Daemon 五域回环 HTTP API（含
`/v1/runs`）以及 Open App 的隔离 Session / Checkpoint /
Finish 协议。但在多 Agent 与人协作运行 App 的场景下，目前缺少统一的可视化控制面来回答以下关键问题：

- 当前有哪些 App 正在运行、各自的输入 Bundle CID 与工作状态是什么；
- 某个编辑型 Open App 当前处于哪个 Session
  revision、产生了哪些 Checkpoint、是否存在未提交改动；
- 历史执行记录最终是 `Finish` 提交了哪个输出 CID，还是 `Cancel` / `Close`
  / 异常退出，以及如何定位运行日志与输出保留状态。

## 目标与预期结果

1. **提供核心系统控制面 App Bundle（Runtime / Session Console）**：
   - 作为标准 IPAB App Bundle 维护在核心仓库中，通过 Daemon `/v1/runs`
     等既有稳定 API 获取运行态与历史数据，不重复实现底层业务逻辑；
   - 优先支持 MCP Apps 展示（依赖 `202612061518b5b5`），同时保留独立浏览器 Web
     UI 访问能力。
2. **让执行与协作会话完全可解释**：
   - 展示活跃运行与历史运行列表，清晰区分运行中、`succeeded`、`failed`、`cancelled`
     等终态；
   - 展示每个运行的 App CID、输入 Bundle CID、输出 Bundle
     CID、保留（retention）归属与日志摘要；
   - 对 Open App Session，清晰展示当前 revision、已产生的 Checkpoint
     CID 列表及最终提交状态，避免把“临时 Checkpoint”误认为“已 Finish 或已发布到 Swarm”。
3. **提供最小受控操作边界**：
   - 首期以只读观测和排障为主；若包含停止/取消活跃运行等写操作，须有显式二次确认与执行结果核验。

## 范围与非目标

### 范围

- 核心仓内新增 Runtime / Session Console 系统工具 App Bundle。
- 消费 Daemon `/v1/runs` 与 Open
  Session 状态元数据，覆盖活跃运行、历史记录、输入/输出 CID、Checkpoint 与日志观测。
- MCP Apps（如前置 M2 已就绪）与 Web UI 双展示支持。

### 非目标

- 不替代或绕过 Daemon API 直接读写底层 SQLite 状态库。
- 不在本工具中混入 Swarm 内容目录浏览（由 `swarm-explorer`
  负责）或 Hub 成员/权限运维（由 `ipab hub ui` 负责）。
- 不把系统工具本身作为修复 Daemon 故障的唯一入口（`ipab doctor`
  与 CLI 诊断保持免 App 可用）。

## 验收标准

1. **运行态与历史可观测**：能够准确列出当前活跃与历史 App 执行记录，展示完整的 App
   CID、输入 CID、输出 CID、执行状态与保留状态，且与 CLI `history` / Daemon
   `/v1/runs` 数据一致。
2. **Open Session 状态清晰**：能够区分 Open
   App 的活跃 Session、已创建的 Checkpoint
   CID 与最终 Finish 提交结果，不将未 Finish 的会话显示为已发布或已提交。
3. **独立构建与展示可用**：作为标准核心仓 App Bundle 可独立构建为 CAR 并通过
   `ipab exec` 运行，在 Web UI 与（若已就绪）MCP Apps
   Host 中均可正常渲染与交互。

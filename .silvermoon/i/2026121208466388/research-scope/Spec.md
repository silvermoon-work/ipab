# 调研范围：Open SDK 统一 Save（Checkpoint）生命周期、Confirmed Output Bundle 与 Detached 脏草稿回收

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
>
> 请确认下方「用户关注」勾选是否准确，并补充你希望额外关注的问题。确认后将在
> `technical-spec` 中将你关注的问题整理至
> `Spec.md`（核心设计），其余必要问题整理至 `Supplemental.md`（补充设计）。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [x]      | 面向 App 实现方的 `@ipab/open-sdk` 新旧 API 对比与变更设计（`OpenSession`、`OpenStorage`、`defineMcpApp` / `createMcpAppServer` 默认生命周期工具、`save` / `close` 签名与返回值、`confirmedCid` 语义以及 `@ipab/open-sdk/mcp-apps/view` 侧辅助能力）。 |
| [x]      | App 实现方升级与示例适配：`bundles/open-note` 与 `templates/open-app` 如何从旧的 `saveTarget` / `checkpoint` / `finish` / `cancel` 迁移到统一 `save`（Checkpoint）与 `close` 模型，以及只读格式与无 Target 场景下的开发体验差异。                      |
| [ ]      | Host / IPC 层协议最小变更边界：`open-session` 扩展、最终 `outputCid` 提交时机（正常 `close` 提交 `confirmedCid` vs 异常退出取消）以及被动休眠脏草稿导出原语如何在不改动 Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk` 的前提下实现。         |
| [ ]      | Daemon `SessionRegistry` 活跃度判定（MCP viewport、Browser Host SSE、近期 `session_call` 活动）与 `detached` 空闲超时自动回收的状态机、定时器策略及可配置项。                                                                                          |
| [ ]      | 本机私有草稿（Hot Exit）的本机系统关联路径/索引结构、草稿 Bundle 的 retain/release 生命周期管理，以及再次 `open` 时的草稿检测、恢复、远程变更三方冲突衔接与清理机制。                                                                                  |
| [ ]      | CLI `ipab session close`、MCP `session_close` 与 UI 壳层（Browser Host、System Console）的统一优雅退出接口及 `dirty === true` 时的交互确认流程。                                                                                                       |

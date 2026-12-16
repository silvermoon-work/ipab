# E2E-LOCAL-02：MCP Agent 渐进披露闭环

- 目标验证流程：Local Swarm MCP 客户端与 Daemon 端到端冒烟

## 前置条件

在 E2E-LOCAL-01 已初始化并登记 Editor／Viewer App、默认绑定与 Type
Skill 的同一隔离 Local
Swarm 上，连接指向当前隔离 Daemon 的 MCP 客户端（同时监控进程树确认无子进程派生）。

## 操作步骤

1. 通过 MCP 客户端调用 `app_list`
   获取全局 App 概览，确认返回紧凑摘要与向后兼容字段。
2. 调用 `binding_list` 并传入场景关键词 `query`（同时验证默认
   `onlyBound: false`），确认按多词元 AND 过滤命中目标类型及其 `defaultApp` /
   `candidateApps` / `skill` 摘要且不含完整 JSON Schema。
3. 对选中的 `schemaCid` 调用 `binding_inspect` 获取完整 `bundleType` 与
   `skill.getHint`。
4. 对默认或备选 App 调用 `app_inspect` 获取完整静态能力与支持类型明细。

## 预期结果

1. MCP 渐进披露四步闭环均成功返回预期结构：列表级轻量无完整 Schema／`SKILL.md`
   正文，详查级返回完整 Schema 与 App 详情。
2. 全程未派生任何 App 子进程，且全部只读工具均标注 `readOnlyHint: true`。

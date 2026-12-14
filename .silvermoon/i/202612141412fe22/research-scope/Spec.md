# 调研范围

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | `structuredContent` 折叠进 Markdown 时应采用何种表示格式（如 fenced `json` 代码块 vs 结构化 Markdown 列表），以及与 `content` 拼接时的首行摘要与分隔规范是什么？             |
| [x]      | 仅传 `content`（单条/多条/含空串）、仅传 `structuredContent`（含 `{}`）、以及 `null` / `{}` / `{ content: [] }` 清空等边界输入的规范化输出与清空判定规则应如何界定？         |
| [ ]      | 当 `content` 或 `structuredContent` 序列化结果包含反引号序列（如 ` ``` `）时，应如何进行纯浏览器零依赖的 CommonMark 代码围栏动态转义？                                       |
| [ ]      | 单气泡折叠后，`lastSentContextKey` 去重键的计算时机与 `scheduleModelContext` / `updateModelContext` 的防抖、合并与清空交互是否受影响？                                       |
| [ ]      | `@ipab/open-sdk` 视图透传、仓内内置 Bundle（如 `swarm-explorer`、`testcase-viewer`）、模板、Daemon 转发层及现有单测中，是否存在对 wire 层 `structuredContent` 的假设或耦合？ |

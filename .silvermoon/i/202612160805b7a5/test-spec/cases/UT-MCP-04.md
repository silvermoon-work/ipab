# UT-MCP-04：`binding_list` N:M 列表

- 目标测试文件：`apps/cli/test/daemon-mcp-tools.test.ts`

## 前置条件

在测试 Swarm 中准备 1 个已设默认绑定且有备选 App 与 Type Skill 的类型
`S1`，以及 1 个仅由已登记 App 声明支持但未设默认绑定的类型 `S2`。

## 操作步骤

1. 调用 MCP 工具 `binding_list({})`（使用默认参数）。
2. 调用 `binding_list({ onlyBound: true })`。
3. 调用 `binding_list({ query: "<命中 S2 的关键词>" })`。

## 预期结果

1. 默认 `onlyBound: false`，返回同时包含 `S1` 与 `S2` 的
   `{ swarm, alias, bindingPath, appPath, items }`，每项以 `schemaCid`
   为主键，包含 `defaultApp`、`candidateApps`、`skill` 摘要与
   `metadataAvailable`，且**不内联**完整 JSON Schema 与 `SKILL.md` 正文。
2. `onlyBound: true` 仅返回已设默认绑定的 `S1`。
3. `query` 准确按多词元 AND 过滤返回匹配类型。

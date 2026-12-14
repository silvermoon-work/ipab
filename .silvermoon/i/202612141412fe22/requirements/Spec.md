# 需求规格

## 问题背景

在 `silvermoon-work/ipab-slides` 的真机验收中发现：当 MCP App 通过
`@ipab/mcp-apps-sdk` 的 `scheduleModelContext` / `updateModelContext` 同时上报
`content`（可读文本摘要）与 `structuredContent`（结构化 JSON）时，VS
Code 宿主会将两者拆分为两个附件气泡：

1. 一条按首行截断展示的文本摘要气泡；
2. 一条硬编码命名为 `UI Data` 的附加气泡（`UI Data` 由 VS Code
   workbench 写死，非 MCP 协议标准）。

由于 `ui/update-model-context`
的消费受众是 Agent（LLM），拆成两个气泡不仅造成多余的视觉噪音（`UI Data`），还会增加上下文冗余与 token 开销；单条结构清晰、首行简短可读的 Markdown 文本对模型与用户均更友好。

## 目标与预期结果

1. **保持 App 层调用契约不变**：各 MCP App（含直接调用 `@ipab/mcp-apps-sdk/view`
   及经 `@ipab/open-sdk` 视图运行时调用的 App）继续自然传入
   `McpAppModelContextParams`（`content` 首行简短摘要 + `structuredContent`
   强类型 JSON 对象），无需各 App 自行手拼 Markdown。
2. **SDK 层统一折叠为单气泡 Markdown**：`@ipab/mcp-apps-sdk/view` 在构造
   `ui/update-model-context` wire payload 时，统一将 `content` 与
   `structuredContent` 折叠为单条 `text` 内容块，并省略 wire 层的
   `structuredContent` 字段：
   - 首行保持简洁纯文本摘要，**不添加 `# `
     等 Markdown 标题前缀**，以适配宿主气泡的首行截断展示；
   - 随后附带可读的结构化数据（如 fenced
     JSON 代码块），并正确处理多行文本与反引号围栏转义；
   - 在 VS Code 等 MCP Apps 宿主中不再产生多余的 `UI Data` 气泡。
3. **保持 API 简洁（不引入逃生舱配置）**：不新增关闭折叠的额外配置项，避免过度设计。

## 范围与非目标

### 包含范围

- `@ipab/mcp-apps-sdk` 浏览器视图客户端（`packages/mcp-apps-sdk/src/view.ts`）中
  `normalizeModelContext` / `scheduleModelContext` / `updateModelContext`
  的单气泡 Markdown 折叠逻辑与边界条件处理：
  - `null` / 空对象 / 空 `content` 且无 `structuredContent` 时，仍保持
    `{ content: [] }` 清空语义与 `key: null`；
  - 同值去重（`lastSentContextKey`）基于最终规范化的 wire payload；
  - 仅传 `content`（含单条与多条文本块）、仅传 `structuredContent`、同时传
    `content` 与 `structuredContent` 的规范输出；
  - 多行文本与包含反引号（` ``` `）的嵌套代码块安全转义；
  - 保持 `src/view.ts` 纯浏览器零外部运行时依赖约束不变。
- 校验 `@ipab/open-sdk`（`packages/open-sdk/src/mcp-apps/view.ts` 及
  `editor/view`、`viewer/view` 透传）的行为一致性与测试覆盖。
- 更新 `@ipab/mcp-apps-sdk`（及必要时
  `@ipab/open-sdk`）的单元测试与包文档（`README.md`）。

### 非目标

- **不新增**用于关闭折叠或切换 wire `structuredContent` 的逃生舱配置项。
- **不修改** `McpAppModelContextParams` 对外类型结构（仍保留 `content` 与
  `structuredContent`）。
- **不修改** `tools/call` 工具返回结果中的 `structuredContent`（本优化仅作用于
  `ui/update-model-context`）。
- **不修改**各具体业务 App（如 `swarm-explorer`、`ipab-slides`）的业务调用方式。

## 验收标准

1. 同时传入 `content` 与 `structuredContent` 时，`ui/update-model-context`
   发送的 wire payload 仅包含单条 `{ type: "text", text }`，不含
   `structuredContent` 字段；`text` 首行为原摘要纯文本（无 `# `
   前缀），其后附带完整的结构化内容。
2. 仅传入 `content`（单条或多条文本块）或仅传入 `structuredContent`
   时，均稳定输出单条 `{ type: "text", text }`，不含 wire `structuredContent`。
3. 传入 `null`、`{}` 或 `{ content: [] }` 时，仍发送 `{ content: [] }`
   且不被同值去重跳过。
4. `content` 或 `structuredContent` 序列化结果包含 ` ``` `
   时，自动使用更长反引号围栏避免 Markdown 代码块截断。
5. 语义折叠结果相同的连续 `scheduleModelContext` 调用仍被去重，不重复发送 RPC。
6. `packages/mcp-apps-sdk/src/view.ts` 继续满足零 `node:*`
   / 服务端 SDK 运行时导入约束。
7. `@ipab/mcp-apps-sdk` 与 `@ipab/open-sdk` 相关单元测试全部通过，且根仓
   `pnpm check` 校验通过。

# 核心设计

> 本文件聚焦回答 `research-scope/Spec.md` 中勾选 `[x]`
> 的用户关注问题，与同目录的
> [Supplemental.md](./Supplemental.md) 配套，直接指导后续
> `test-scope`、`test-spec` 与 `implementation`。

## 设计原则与约束

- **对外契约不变**：`McpAppModelContextParams`（`content?` +
  `structuredContent?`）类型与调用方式保持不变，App 层无需自行拼接 Markdown。
- **无逃生舱配置**：不新增 `modelContextFormat`、`collapseModelContext`
  等切换或关闭折叠的配置项。
- **单点收敛**：折叠逻辑统一收敛在
  `packages/mcp-apps-sdk/src/view.ts` 的 `normalizeModelContext`
  内部，保持零 `node:*` 与零外部运行时依赖。
- **作用域限定**：仅作用于 `ui/update-model-context` 请求的 wire payload，不影响
  `tools/call` 结果中的 `structuredContent`。

## 用户关注的问题（调研结果）

### 问题 1：`structuredContent` 折叠进 Markdown 的表示格式，以及与 `content` 拼接时的首行摘要与分隔规范

#### 结论

1. **`structuredContent` 表示格式**：采用 CommonMark fenced `json`
   代码块，内部为 `JSON.stringify(structuredContent, null, 2)`：
   - **无损与确定性**：相比结构化 Markdown 列表，JSON
     精确保留 `null`、`boolean`、`number`、空对象 `{}`、空数组
     `[]`、多层嵌套与键序，避免类型信息扁平化失真。
   - **LLM 友好与零依赖**：对 Agent 解析最稳定，且仅依赖浏览器原生
     `JSON.stringify`，满足 `src/view.ts` 零运行时依赖要求。
2. **首行摘要与分隔规范**：
   - 首行严格保持 App 传入的纯文本摘要，**不添加 `# `
     等 Markdown 标题前缀**，确保 VS
     Code 等宿主按首行截断展示附件气泡时简洁可读。
   - 当同时存在非空 `content` 文本与 `structuredContent` 时，两者之间以双换行
     `"\n\n"` 分隔：

```text
<mergedContentText>

<fence>json
<prettyJson>
<fence>
```

3. **Wire Payload 规范**：
   - 所有非空上报统一发送单条文本块：`{ content: [{ type: "text", text }] }`。
   - **始终省略 wire 层的 `structuredContent` 字段**，避免 VS
     Code 等宿主额外生成硬编码的
     `UI Data` 第二个附件气泡。
   - 动态反引号围栏长度按 `Math.max(3, maxConsecutiveBackticks + 1)`
     计算（详见
     [Supplemental.md](./Supplemental.md#补充问题-1反引号序列的纯浏览器零依赖-commonmark-代码围栏动态转义)）。

#### 输出示例

当 App 传入：

```ts
{
  content: [{ type: "text", text: "Slide 3: Architecture Overview" }],
  structuredContent: { slideIndex: 3, selectedBlockId: "b-12" },
}
```

SDK 发送的 `ui/update-model-context` wire `params` 为：

````json
{
  "content": [
    {
      "type": "text",
      "text": "Slide 3: Architecture Overview\n\n```json\n{\n  \"slideIndex\": 3,\n  \"selectedBlockId\": \"b-12\"\n}\n```"
    }
  ]
}
````

#### 异常边界

- `structuredContent` 类型为 `Record<string, unknown>`；对象中值为 `undefined`
  的属性遵循标准 `JSON.stringify` 语义被省略（若全部为 `undefined` 则产出
  `"{}"`）。
- 若调用方意外传入不可序列化值（如循环引用或 `BigInt`），`JSON.stringify`
  抛出的 `TypeError` 不做静默吞没，沿既有 `Promise` 失败路径暴露给调用方。

---

### 问题 2：仅传 `content`、仅传 `structuredContent` 及清空等边界输入的规范化输出与清空判定规则

#### 结论

`normalizeModelContext(params: McpAppModelContextParams | null)`
按以下三步确定性执行：

1. **提取并合并 `content` 文本（`textPart`）**：
   - 若 `params.content` 为 `undefined` 或空数组 `[]`，则 `textPart = ""`。
   - 若 `params.content` 含 1 条或多条 `{ type: "text", text }`：
     - 过滤掉严格空字符串项（`item.text.length === 0`）；**不对非空项做
       `trim()`**，以完整保留调用方的多行格式、缩进或有意空白。
     - 将剩余非空项按原顺序以 `"\n\n"` 拼接：`nonEmptyTexts.join("\n\n")`。
     - 因此单条非空文本块（无论单行或多行）**原样保留**；全为空字符串时
       `textPart = ""`。
2. **序列化 `structuredContent`（`jsonPart`）**：
   - 若 `params.structuredContent !== undefined`：序列化为
     `prettyJson = JSON.stringify(params.structuredContent, null, 2)`，并包裹为
     `<fence>json\n<prettyJson>\n<fence>`。
   - **特别约定**：`structuredContent: {}`
     属于调用方显式传入的有效空对象载荷，输出
     ` ```json\n{}\n``` `，**不视为清空**。
   - 若 `params.structuredContent === undefined`：`jsonPart = ""`。
3. **清空判定与最终组装**：
   - **清空条件**：当 `params === null`，或同时满足 `textPart === ""` 且
     `params.structuredContent === undefined` 时，返回清空载荷：
     `{ payload: { content: [] }, key: null }`。
   - **非空组装**：
     - 仅 `textPart !== ""`：`text = textPart`
     - 仅 `jsonPart !== ""`（含 `content`
       省略、空数组或全为空串的场景）：`text = jsonPart`（无前导 `"\n\n"`）
     - 两者均非空：`text = textPart + "\n\n" + jsonPart`
     - 返回
       `{ payload: { content: [{ type: "text", text }] }, key: JSON.stringify(payload) }`。

#### 边界输入真值表

| 输入 `params`                                                                                         | Wire `payload`                                                                        | `key`                     | 说明                                  |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------- |
| `null`                                                                                                | `{ content: [] }`                                                                     | `null`                    | 显式清空，不被去重跳过                |
| `{}`                                                                                                  | `{ content: [] }`                                                                     | `null`                    | 空对象视为清空                        |
| `{ content: [] }`                                                                                     | `{ content: [] }`                                                                     | `null`                    | 空数组且无结构化数据，视为清空        |
| `{ content: [{ type: "text", text: "" }] }`                                                           | `{ content: [] }`                                                                     | `null`                    | 全空串且无结构化数据，视为清空        |
| `{ content: [{ type: "text", text: "" }, { type: "text", text: "" }] }`                               | `{ content: [] }`                                                                     | `null`                    | 多条全空串且无结构化数据，视为清空    |
| `{ content: [{ type: "text", text: "hello" }] }`                                                      | `{ content: [{ type: "text", text: "hello" }] }`                                      | `JSON.stringify(payload)` | 单条文本原样保留                      |
| `{ content: [{ type: "text", text: "L1\nL2" }] }`                                                     | `{ content: [{ type: "text", text: "L1\nL2" }] }`                                     | `JSON.stringify(payload)` | 单条多行文本原样保留，不加 `# ` 前缀  |
| `{ content: [{ type: "text", text: "A" }, { type: "text", text: "" }, { type: "text", text: "B" }] }` | `{ content: [{ type: "text", text: "A\n\nB" }] }`                                     | `JSON.stringify(payload)` | 过滤空串后按原序以 `\n\n` 合并        |
| `{ structuredContent: { id: 1 } }`                                                                    | `{ content: [{ type: "text", text: "```json\n{\n  \"id\": 1\n}\n```" }] }`            | `JSON.stringify(payload)` | 仅结构化数据，输出单条 fenced JSON 块 |
| `{ structuredContent: {} }`                                                                           | `{ content: [{ type: "text", text: "```json\n{}\n```" }] }`                           | `JSON.stringify(payload)` | 空对象不视为清空                      |
| `{ content: [{ type: "text", text: "" }], structuredContent: { id: 1 } }`                             | `{ content: [{ type: "text", text: "```json\n{\n  \"id\": 1\n}\n```" }] }`            | `JSON.stringify(payload)` | 空文本被忽略，无多余前导空行          |
| `{ content: [{ type: "text", text: "summary" }], structuredContent: { id: 1 } }`                      | `{ content: [{ type: "text", text: "summary\n\n```json\n{\n  \"id\": 1\n}\n```" }] }` | `JSON.stringify(payload)` | 首行摘要 + `\n\n` + fenced JSON 块    |

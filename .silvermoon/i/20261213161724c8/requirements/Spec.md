# 需求规格：Open SDK Query / Operator 支持 MCP 原生多模态结果

> 状态：需求草案，当前修订尚未获得用户明确接受。此次创建任务只整理 Idea，
> 不实施代码变更或发布；以下契约描述目标方向，不代表已实现 API。

## 问题背景

Query 与 Operator 需要支持图片输入、图片输出及文本／结构化数据组合。
用户主要关注具体 TypeScript 数据类型如何变化，以及图片如何沿输入、输出链路传递。

现有 `packages\open-sdk\src\declarations.ts` 中 ViewerQuery 的 execute 返回泛型
Output，Operator 返回 Model；`packages\open-sdk\src\mcp-apps\index.ts`
将 Query 结果 JSON 序列化、将 Operator 结果包装为 `{ model, meta }`；
`packages\open-sdk\src\mcp-apps\view.ts` 的 parseToolPayload 丢弃非文本块。
这些行为不能直接表达并完整保留 MCP 原生图片结果。

## 目标与预期结果

1. Viewer Query、Editor Query 与 Editor Operator 均支持图片输入与输出；
   输入表示及相关类型待调研，输出采用原生 MCP `CallToolResult`。
2. SDK 到 Host 使用 MCP 标准格式，不转换为某一家模型厂商的消息格式。
   实际图片展示与视觉理解取决于 Host／模型能力，不承诺所有环境都能看图。
3. 浏览器运行时获得完整结果，包括内容块、结构化数据与适用元数据，
   而非仅提取文本或 JSON 解析后的业务值。
4. Model 校验、状态提交及保存与工具结果分离；完整 Model 不因 Operator
   返回新状态而自动暴露给 LLM。

### 已确认的输出契约方向

以下仅展示返回类型变化，省略既有参数及同步／异步包装；不是可直接使用的接口声明：

```ts
// Viewer Query / Editor Query 的 execute 返回值
type QueryResult = CallToolResult;

// EditorOperator 的 apply 返回值
type OperatorApplyResult<Model> = {
  model: Model;
  result?: CallToolResult;
};
```

Query 不再仅以泛型业务 Output 作为结果；Operator 不再只返回 Model，而将状态
`model` 与可选工具结果 `result` 分开。保留 `CallToolResult.content`
的标准块类型、
顺序与字段，以及 `structuredContent`、`isError`、`_meta` 各自的标准语义。
图片必须是实际 MCP image 块，不能把图片对象 JSON-stringify 后冒充文本结果。
`_meta` 不得因透传而被改成模型可见正文；浏览器可见范围遵循协议边界。

## 范围与非目标

包含以下链路及其具体类型变化：

- 图片输入：调用方／浏览器 → MCP `tools/call` 参数 → Query／Operator 处理函数。
  须明确输入 TypeScript 类型、输入 Schema 与传输表示；`tools/call.arguments`
  是 JSON 对象，不能假定其原生支持与输出相同的 content 块通道。
- 多模态输出：Query／Operator → Open SDK → MCP
  Host／可用模型，以及浏览器运行时。
  Operator 可返回与本次状态变化对应的图片预览，并保持预览与实际提交状态一致。
- 保持纯文本、纯结构化数据及 Operator 省略 `result` 的用法，并保留既有只读、
  取消、操作串行化与保存保护。

非目标：通用媒体资产管理、图片编辑器、模型厂商适配层，以及在本次 Idea
创建任务中实现代码、迁移应用、发布包或部署。

### 待调研与设计决策

以下尚未决定，不能作为已确认方案：

- 图片输入采用 base64 图片描述、URI／resource 引用或其他 JSON 表示；
  相应类型、Schema、资源获取边界，以及 Host／模型对输入的实际支持能力。
- 旧 Query／Operator
  API 的迁移与兼容策略，以及泛型、参数和浏览器 API 的完整签名。
- Operator 返回 `isError` 时是否提交 `model`，以及异常与工具错误的区别。
- 状态同步通道与 Host 可见工具结果如何分离，如何避免隐式泄露完整 Model。
- 输入／结果校验、图片与消息大小限制、取消时序，以及 `_meta`
  等透传元数据的安全边界。

## 验收标准

以下是后续实现的验收目标，不表示本次已执行验证：

1. 给出 Viewer Query、Editor
   Query、EditorOperator 及浏览器调用端的类型变更对照，
   明确图片输入表示、输入 Schema、输出类型与兼容边界；示例不混淆 JSON 参数与 MCP
   输出 content 块。
2. 使用真实图片输入分别调用 Query 与 Operator，处理函数能按最终选定契约取得图片；
   在声明支持的 Host 链路中验证输入可达，能力不支持时明确说明限制。
3. Viewer Query、Editor Query 和 Operator 均能返回真实 MCP
   image 块，并与文本块混合；
   图片数据、MIME 类型及块顺序不丢失、不转为 JSON 文本。在具备相应能力的
   Host／模型上验证图片可用，而非仅验证字符串中存在 base64。
4. Operator 返回的新 Model 仍经既有状态校验与提交流程；成功提交时，图片预览对应
   实际提交状态，后续读取及保存不回到旧状态，且完整 Model 不自动成为 LLM 工具正文。
5. 浏览器收到完整 `CallToolResult`，保留图片等非文本块、`structuredContent`、
   `isError` 和按协议适用的 `_meta`，不再仅保留文本解析结果。
6. 纯文本、纯结构化数据及 Operator 无 `result` 场景可用；既有 readOnly、
   取消、操作串行化与保存行为不因多模态支持而被绕过或削弱。

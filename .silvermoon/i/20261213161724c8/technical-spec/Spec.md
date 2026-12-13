# 核心设计：Query / Operator 原生图片输入输出

> 技术方案，尚未实施或发布。对应本 Idea 的需求与已接受调研范围。
> 状态提交、校验、大小与浏览器同步细则见 [Supplemental.md](./Supplemental.md)。

## 1. 设计结论

- Viewer Query、Editor Query 返回原生 MCP `CallToolResult`，取消业务 `Output`
  泛型。
- Editor Operator 返回 `{ model, result? }`，将候选状态与工具结果分开。
- 图片输入复用 MCP `ImageContent` / `ImageContentSchema` 的形状，放入普通 JSON
  参数；不假设 `tools/call` 有原生 incoming content 通道。
- 图片输出是实际 `{ type: "image", data, mimeType }` 内容块，不 JSON-stringify
  为文本；保留完整结果及内容块顺序。
- 浏览器 `query` / `apply` 返回完整结果；状态单独经 app-only `session_state`
  获取，不自动将 Operator 的完整 Model 放入文本、`structuredContent` 或
  `_meta`。
- 显式破坏性迁移，不按业务对象中是否存在 `content` / `model` / `result`
  猜测旧 API。改通 Open SDK、Daemon、Shell 以及仓内应用和模板，不仅改声明。

## 2. TypeScript 签名：变更前与变更后

以下保留方法的完整参数与同步／异步包装；接口内未列出的成员不变。

### 2.1 Viewer / Editor Query

变更前：

```ts
interface ViewerQuery<Model, Input = unknown, Output = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  readonly viewUri?: `ui://${string}`;
  execute(
    model: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): Output | Promise<Output>;
}

type EditorQuery<Model, Input = unknown, Output = unknown> = ViewerQuery<
  Model,
  Input,
  Output
>;
```

变更后：

```ts
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

interface ViewerQuery<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  readonly viewUri?: `ui://${string}`;
  execute(
    model: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): CallToolResult | Promise<CallToolResult>;
}

type EditorQuery<Model, Input = unknown> = ViewerQuery<Model, Input>;
```

`ViewerDefinition`、`EditorDefinition`、`defineViewer`、`defineEditor`
中的 Query 映射一并去掉第三个泛型；Model 与 Input 的现有推导方式不变。

### 2.2 Editor Operator

变更前：

```ts
interface EditorOperator<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  apply(
    prev: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): Model | Promise<Model>;
}
```

变更后：

```ts
interface OperatorApplyResult<Model> {
  readonly model: Model;
  readonly result?: CallToolResult;
}

interface EditorOperator<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  apply(
    prev: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): OperatorApplyResult<Model> | Promise<OperatorApplyResult<Model>>;
}
```

省略 `result` 规范化为 `{ content: [] }`。有效 `isError: true` 表示不提交候选
Model，但仍返回完整工具错误结果。

### 2.3 Node Session

变更前：

```ts
query(name: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
apply(
  name: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<OpenSessionState<Model>>;
```

变更后：

```ts
interface OpenSessionApplyResult<Model> {
  readonly state: OpenSessionState<Model>;
  readonly result: CallToolResult;
}

query(
  name: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<CallToolResult>;

apply(
  name: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<OpenSessionApplyResult<Model>>;
```

Node 的 `state` 是该次排队操作结束时的快照。MCP Operator 绑定只返回
`outcome.result`，不能把整个 `outcome` 作为工具结果。

### 2.4 浏览器 Runtime

变更前：

```ts
// ViewerViewRuntime / EditorViewRuntime
query<Output = unknown>(name: string, input?: unknown): Promise<Output>;

// EditorViewRuntime
apply(operator: string, input: unknown): Promise<OpenSessionViewState<Model>>;
```

变更后：

```ts
// ViewerViewRuntime / EditorViewRuntime
query(
  name: string,
  input?: Record<string, unknown>,
): Promise<CallToolResult>;

// EditorViewRuntime
apply(
  operator: string,
  input: Record<string, unknown>,
): Promise<CallToolResult>;
```

`query` 缺省参数使用 `{}`；显式非对象参数报错，不再静默改成 `{}`。
`apply` 成功后先读取 `session_state` 更新 `runtime.current` 再返回工具结果；
`isError: true` 原样返回，不作为普通异常丢掉图片或结构化信息。
传输／协议异常仍 reject，提交后状态刷新失败有可辨识错误，见补充设计。

`save`、`close`、现有状态订阅和 Viewer 的只读 API 边界不变。
`parseToolPayload` 只用于已知内置状态／保存协议，不用于解析用户 Query /
Operator。

SDK 的根入口、Viewer / Editor 与浏览器子入口补齐相关类型导出。
Layer 1 的 `McpAppToolResult`、`McpAppToolCallResult` 统一为 `CallToolResult`
类型别名，不再用可选 `content` 的宽松记录类型代替原生类型。

## 3. 图片输入：复用原生形状，但属于 JSON 参数

直接复用并从 Open SDK 的 Node 入口导出：

```ts
export { ImageContentSchema } from "@modelcontextprotocol/sdk/types.js";
export type {
  CallToolResult,
  ImageContent,
} from "@modelcontextprotocol/sdk/types.js";
```

不另造 `OpenImageInput`、重复的 MIME 枚举或图片序列化框架。
`ImageContent` 包含 `type: "image"`、裸 base64 `data`、`mimeType`，
以及协议允许的 annotations / `_meta`。输入 Schema 将其嵌入业务对象。
不转换为 `Buffer` /
`Blob`，避免现有 MCP 与 Session 两次 parse 时出现非幂等转换。

下面是可组合进 Viewer / Editor 定义的完整类型示例。示例图片是 69 字节、
1 × 1 的有效 PNG；Operator 只把图片作为输入与结果使用，不将媒体资产持久化进
Model。真实视觉分析、图片生成由应用实现，不在 SDK 内置。

```ts
import { z } from "zod";
import {
  ImageContentSchema,
  type EditorOperator,
  type EditorQuery,
  type ImageContent,
  type ViewerQuery,
} from "@ipab/open-sdk";

const modelSchema = z
  .object({
    title: z.string(),
    lastImageMimeType: z.string().nullable(),
  })
  .strict();
type Model = z.infer<typeof modelSchema>;

const inputSchema = z
  .object({
    image: ImageContentSchema,
    title: z.string().max(120),
  })
  .strict();
type Input = z.infer<typeof inputSchema>;

const pixel: ImageContent = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
};

const inspectImage: ViewerQuery<Model, Input> = {
  description: "Inspect an image argument without changing the model.",
  input: inputSchema,
  execute(model, input, { signal }) {
    signal?.throwIfAborted();
    return {
      content: [
        { type: "text", text: `Current title: ${model.title}` },
        input.image,
      ],
      structuredContent: { receivedMimeType: input.image.mimeType },
    };
  },
};

const inspectEditorImage: EditorQuery<Model, Input> = inspectImage;

const annotateImage: EditorOperator<Model, Input> = {
  description: "Update image annotation metadata in memory.",
  input: inputSchema,
  apply(prev, input, { signal }) {
    signal?.throwIfAborted();
    const model = modelSchema.parse({
      ...prev,
      title: input.title,
      lastImageMimeType: input.image.mimeType,
    });
    return {
      model,
      result: {
        content: [
          { type: "text", text: `Annotated: ${model.title}` },
          input.image,
          { type: "text", text: "The image bytes were not modified." },
        ],
        structuredContent: { title: model.title },
        _meta: { "com.example/preview-kind": "original-image" },
      },
    };
  },
};

const argumentsObject: Input = { image: pixel, title: "Red pixel" };
// queries: { inspect_image: inspectImage }
// Editor queries: { inspect_image: inspectEditorImage }
// operators: { annotate_image: annotateImage }
```

一次 Operator 调用的实际 JSON-RPC 形状：

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "tools/call",
  "params": {
    "name": "annotate_image",
    "arguments": {
      "image": {
        "type": "image",
        "mimeType": "image/png",
        "data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
      },
      "title": "Red pixel"
    }
  }
}
```

Query 仅替换工具名为 `inspect_image`，参数形状相同。浏览器可以将用户选择的
文件编码为这一对象再调用 `runtime.query` / `runtime.apply`。SDK 不自动提取聊天
附件、不接受 data URL 代替裸 base64，也不主动下载 URI 或解析厂商 file ID。
Host 能否把附件提供为此 JSON 参数、模型能否理解输出图片，需要分别验证。

## 4. 原生输出必须贯穿 Daemon 与 Shell

目标链路：

```text
Query / Operator
  → OpenSession 的原生 result
  → Open SDK MCP 绑定
  → Layer 1 MCP Server / ipab.mcp 通道
  → Daemon SessionRegistry
  → session_call → MCP Host / 模型
  或 session_ui_call / 本地浏览器 RPC → 浏览器 Runtime
```

具体修改：

1. Open SDK Query 不再 JSON-stringify 业务输出；Operator 不再发送
   `{model,meta}`。
2. Layer 1 Server 返回完整原生结果，不用字段投影重建结果。保留所有标准内容块、
   顺序、字段、annotations、块级 `_meta`、`structuredContent`、
   `isError`（包括显式 false）与结果级 `_meta`。
3. `apps\cli\src\daemon-mcp.ts` 的 `session_call` 不能再过滤 text 块、
   拼 summary 并包装 `structuredContent.result`；改为原生转发。
   app-only `session_ui_call` 同样保留完整结果。
4. `session_call` 路由信息使用明确的 SDK 保留元数据
   `_meta["io.ipab/session-call"] = { version: 1, sessionId, tool }`。
   业务 `_meta` 保留；保留键冲突报错，不能覆盖。此处不携带 Model。
5. `daemon-mcp-shell.ts` 的控制器与生成的内联脚本同步移除旧业务形状猜测。
   对 domain 结果只识别上述版本化路由标记，并完整转发原生结果。
   既有 `session_open` / `session_view` 等系统工具仍按明确的系统工具契约处理；
   不能把普通业务 `sessionId` / `result` 字段解释成路由协议。
6. 本地 browser-host RPC 已直接返回 downstream
   result，保持该行为并加入回归验证。

SDK 不生成厂商消息、不在 JSON 文本里嵌入图片对象作为替代品、不把 `_meta`
提升为正文。作者显式返回的文本／结构化数据属于工具结果；不能依赖
`structuredContent` 对模型保密。没有视觉能力的 Host 可能只显示文本回退。

## 5. 显式迁移

```ts
// Query 旧：
const read: EditorQuery<Model, Input, Summary> = {
  // ...
  execute: () => summary,
};
// Query 新：去掉第三个泛型；由作者决定文本和结构化字段。
const read: EditorQuery<Model, Input> = {
  // ...
  execute: () => ({
    content: [{ type: "text", text: summary.text }],
    structuredContent: summary,
  }),
};

// Operator 旧：
apply: (_prev, input) => nextModel;
// Operator 新，无工具正文：
apply: (_prev, input) => ({ model: nextModel });

// Node 旧：
const state = await session.apply("update_note", input);
// Node 新：
const { state, result } = await session.apply("update_note", input);

// 浏览器旧：
const payload = await runtime.query<Summary>("read_summary", {});
const next = await runtime.apply("update_note", input);
// 浏览器新：
const result = await runtime.apply("update_note", { ...input });
if (!result.isError) {
  const next = runtime.current;
  // 使用 next.model / next.meta；图片从 result.content 读取。
}
const queried = await runtime.query("read_summary", {});
// 显式检查 queried.isError；业务数据在 queried.structuredContent。
```

上面是迁移对照片段，不是合并在一起运行的模块。结构化-only 结果可写
`{ content: [], structuredContent: payload }`；纯文本结果只提供 text 块。
需要旧 Host JSON 文本回退时由作者显式添加，SDK 不自动复制结构化输出。

必须同步迁移：

| 范围           | 文件／调用点                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Open SDK       | `src\declarations.ts`、`session.ts`、`mcp-apps\index.ts`、`mcp-apps\view.ts` 与根／Viewer／Editor／浏览器导出               |
| Layer 1        | `packages\mcp-apps-sdk\src\types.ts`、`server.ts`、`view.ts` 与类型导出                                                     |
| Daemon / Shell | `apps\cli\src\daemon-mcp.ts`、`daemon-mcp-shell.ts` 及原 wrapper 消费点                                                     |
| Open Note      | `bundles\open-note\src\app.ts` 的两个 Query / Operator；`mcp-view.ts` 的更新、restore/discard draft 返回状态用法            |
| Viewers        | `bundles\testcase-viewer\src\server\app.ts`、`bundles\template-viewer\src\server\app.ts` 各两个 Query                       |
| 模板           | `templates\open-app\project\src\server\app.ts` 与 `src\web\main.ts`                                                         |
| 测试／文档     | 对应 fixtures、直接执行 Query / Operator 的断言、`session_call` wrapper 断言；SDK README、`docs\open-app.md` 与相关应用说明 |

不保留自动旧格式适配。旧 Query 的任意业务对象不自动包装；旧 Operator 的裸
Model 不自动识别。应用确实需要公开 Model 时，可在显式 read Query 中自行返回，
但不能因一次 Operator 状态变化而由 SDK 自动公开。

## 6. 边界与依据

- 不新增 `lastToolResult` / `subscribeToolResults`。现有应用启动和远端状态变化
  依赖 `session_state` / session-updated，而不依赖消费首个 Host 工具结果。
  本次 Runtime 完整结果契约适用于 `query` / `apply` 返回值。
  Host 主动发出的 `ui/notifications/tool-result` 继续由现有 Layer 1
  `connectMcpAppView({ onToolResult })` 原样提供；不附带新缓存／事件 API。
- 保留 `b9570144` 的 app/view `assetRoot` 校验、传递与静态资源隔离，以及
  `assetEntry` 配合可选 `renderHtml` 的默认加载器；不另造 HTML 加载链路。
- 没有 npm 发布、生产部署或媒体资产管理行为。

依据：当前仓库调用链、已安装 MCP TypeScript SDK 1.32.2，
以及
[MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)、
[MCP 基础协议／元数据](https://modelcontextprotocol.io/specification/2025-11-25/basic)、
[MCP Apps 2026-01-26](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)。
后者规定完整工具结果通知及 app-only 工具边界，不保证某个模型具备视觉能力。

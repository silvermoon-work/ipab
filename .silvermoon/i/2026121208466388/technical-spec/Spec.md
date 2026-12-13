# 核心设计：Editor 极简 MVP 接口定义与 `@ipab/open-sdk` 目标 API

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **配套补充设计**：[Supplemental.md](./Supplemental.md)（Host/IPC 内部休眠与草稿原语、Daemon
> `detached` 空闲回收、本机 `ipab://local/.ipab/drafts/`
> 对称草稿存储、CLI/MCP/UI 优雅关闭）

## 1. 职责划分

- **Editor 的职责 = `Codec + Query + Operator + View`**：
  1. **编解码（Codec）**：`DAG Bundle ↔ 内存 Model` 的双向转换（`load` /
     `save`）。
  2. **查询（Query）**：只读内容切片 / 投影 `(Model, Input) → Output`（绝不修改
     `Model`，只读与可写会话均可用）。
  3. **编辑操作符（Operator）**：纯写状态转移
     `(PrevModel, Input) → NextModel`（仅可写会话可用）。
  4. **交互界面（View）**：挂载到容器节点上，持续消费 `Model + SessionMeta`
     自行完成渲染与增量更新，并将用户意图转成 `Query`、`Operator`
     或 SDK 标准管理指令（`save` / `close`）。
- **`@ipab/open-sdk` 的职责**：
  - 全权接管会话生命周期与状态管理：维护内存 `model` 与同 Session 多端同步水位
    `revision`；响应 `save` 信号将当前 `model` 序列化为 Checkpoint
    DAG（绑定可写 Target 时执行原子 CAS 写回）并推进 `confirmedCid`；正常
    `close` 时提交 `confirmedCid`（未保存过即为 `inputCid`）作为最终
    `outputCid`；被动空闲超时或 Daemon 停机前自动取最新脏 `revision` 复用同一套
    `Codec.save` 落成草稿 DAG 交由本机 `.ipab/drafts/` 对称挂载，重开时复用
    `Codec.load` 载入。
  - **Editor 完全不感知** `revision`
    追踪、Store/DAG 持久化、草稿（Draft）导出与恢复、最终 `outputCid`
    提交或进程回收。

---

## 2. Editor 极简 MVP TypeScript 接口定义

### 2.1 Node 侧：`@ipab/open-sdk`

```ts
import type { IpabAppContext } from "@ipab/app-sdk";
import type { BundleTypeDefinition } from "@ipab/bundle/data";

export interface SchemaParser<T> {
  parse(value: unknown): T;
}

/** 1. Codec：DAG Bundle ↔ 内存 Model 的双向转换。 */
export interface BundleCodec<Model> {
  /** 精确 Bundle Type Schema 定义（用于精确类型匹配与 supportedSchemas 生成）。 */
  readonly type: BundleTypeDefinition;
  load(
    bundle: OpenBundleReader,
    ctx: { readonly signal?: AbortSignal },
  ): Promise<Model> | Model;
  /** 省略则该格式为只读。 */
  save?(
    model: Readonly<Model>,
    ctx: { readonly bundle: OpenBundleReader; readonly signal?: AbortSignal },
  ): Promise<OpenFilePatch> | OpenFilePatch;
}

/** 2. Query：只读内容切片 / 投影（绝不修改 Model，只读会话可用）。 */
export interface EditorQuery<Model, Input = unknown, Output = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  /** 可选：在 MCP Host 中唤起的交互视图 URI。 */
  readonly viewUri?: `ui://${string}`;
  execute(
    model: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): Promise<Output> | Output;
}

/** 3. Operator：纯写状态转移 Prev → Next（仅可写会话可用）。 */
export interface EditorOperator<Model, Input = unknown> {
  readonly description: string;
  readonly input: SchemaParser<Input>;
  apply(
    prev: Readonly<Model>,
    input: Input,
    ctx: { readonly signal?: AbortSignal },
  ): Promise<Model> | Model;
}

/** 4. View 声明（Node 侧）：声明离线自包含前端入口资产。 */
export interface EditorViewDeclaration {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  /** App Bundle 内打包好的离线自包含前端入口路径（如 "resources/mcp/editor.html"）。 */
  readonly entry: string;
}

/** 极简 Editor 定义。 */
export interface EditorDefinition<Model> {
  readonly name: string;
  readonly version: string;
  /** 内存对象运行时校验器。 */
  readonly model: SchemaParser<Model>;
  /** 支持的一个或多个精确 Bundle 格式（共享同一内存 Model）。 */
  readonly codecs: readonly [BundleCodec<Model>, ...BundleCodec<Model>[]];
  /** 只读查询 / 内容切片（SDK 自动以 readOnlyHint: true 注册为只读 MCP Tools）。 */
  readonly queries?: Readonly<Record<string, EditorQuery<Model, any, any>>>;
  /** 写操作符（SDK 自动包装为串行事务队列与 MCP Tools，仅可写会话暴露）。 */
  readonly operators?: Readonly<Record<string, EditorOperator<Model, any>>>;
  /** 交互式视图声明（可选；省略则为纯 Agent / Headless Editor）。 */
  readonly views?: readonly EditorViewDeclaration[];
}

/** save 信号结果（每次成功产出的不可变内容节点即 Checkpoint）。 */
export type OpenSaveResult =
  | {
      readonly status: "saved";
      readonly bundleCid: string;
      readonly revision: number;
      /** 非 null 表示已原子 CAS 写回该 Swarm Target URI；null 表示本地 Checkpoint。 */
      readonly uri: string | null;
    }
  | {
      readonly status: "unchanged";
      readonly bundleCid: string;
      readonly revision: number;
      readonly uri: string | null;
    }
  | {
      /** 仅在绑定可写 Target URI 且远端 CAS 冲突时返回；不视为保存成功，不推进 confirmedCid。 */
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
      readonly revision: number;
    };

/** 会话结束结果。 */
export type OpenSessionOutcome =
  | {
      readonly status: "closed";
      /** 最终提交的权威 outputCid：最近一次成功 save 的 Checkpoint CID，未保存过则为 inputCid。 */
      readonly bundleCid: string;
      readonly revision: number;
    }
  | {
      /** SIGINT/SIGTERM 或致命异常导致的中止，不提交 outputCid。 */
      readonly status: "aborted";
    };

export function defineEditor<Model>(
  definition: EditorDefinition<Model>,
): EditorDefinition<Model>;

export function runEditor<Model>(options: {
  readonly editor: EditorDefinition<Model>;
  /** 可选，省略时从 process.argv 解析唯一输入 Bundle CID。 */
  readonly bundleCid?: string;
  readonly argv?: readonly string[];
  readonly context?: IpabAppContext;
  readonly signal?: AbortSignal;
}): Promise<OpenSessionOutcome>;
```

> `OpenSession` 退居为 `@ipab/open-sdk`
> 内部实现细节（仅按需保留内部测试入口），App 实现方只需面向 `defineEditor` +
> `runEditor`。

### 2.2 Browser 侧：`@ipab/open-sdk/mcp-apps/view`

View 是挂载到容器节点上的长生命周期模块，接收持续演进的 `Model + SessionMeta`
状态流，自行维护渲染与增量更新（React / Solid / Vue / Canvas
/ 原生 DOM 均可），并通过 `runtime` 发出 `Query`、`Operator` 与标准管理指令：

```ts
/** SDK 提供给 View 的只读会话元态。 */
export interface OpenSessionMeta {
  readonly revision: number;
  readonly confirmedCid: string;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: "open" | "closing" | "closed" | "aborted";
  readonly target: {
    readonly uri: string;
    readonly writable: boolean;
    readonly baseCid: string;
  } | null;
  readonly pendingDraft: {
    readonly baseCid: string;
    readonly draftCid: string;
    readonly remoteCid: string;
    readonly updatedAt: string;
  } | null;
}

export interface OpenSessionViewState<Model> {
  readonly model: Model;
  readonly meta: OpenSessionMeta;
}

/** 浏览器侧运行时句柄：持续推送状态流 + 执行 Query / Operator + 发出标准管理指令。 */
export interface EditorViewRuntime<Model> {
  readonly current: OpenSessionViewState<Model>;
  subscribe(listener: (state: OpenSessionViewState<Model>) => void): () => void;
  query<Output = unknown>(name: string, input?: unknown): Promise<Output>;
  apply(operator: string, input: unknown): Promise<OpenSessionViewState<Model>>;
  save(options?: { readonly expectCid?: string }): Promise<OpenSaveResult>;
  close(): Promise<void>;
}

/** 极简 View 定义：接收挂载容器与 Runtime，返回清理函数。 */
export type EditorViewMount<Model> = (
  container: HTMLElement,
  runtime: EditorViewRuntime<Model>,
) => void | (() => void);

/** 浏览器端引导入口：完成 MCP Apps 握手、拉取初始态、建立增量订阅并挂载 View。 */
export function bootEditorView<Model>(options: {
  readonly appInfo: { readonly name: string; readonly version: string };
  readonly container: HTMLElement;
  readonly mount: EditorViewMount<Model>;
}): Promise<{ dispose(): void }>;
```

React 接入示例（框架适配保持在核心 SDK 之外）：

```tsx
export const mountNoteView: EditorViewMount<NoteModel> = (
  container,
  runtime,
) => {
  const root = createRoot(container);
  root.render(<NoteEditor runtime={runtime} />);
  return () => root.unmount();
};
```

### 2.3 SDK 内置 MCP 生命周期工具

`runEditor` 自动在零端口 `ipab.mcp`
信道上注册以下标准工具（不再需要 App 手写样板代码）：

| 工具名          | 可见性             | 条件                | 行为                                                                                                                                                     |
| --------------- | ------------------ | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session_state` | `["app"]`          | 始终注册            | 返回 `{ model, meta }`（即 `OpenSessionViewState<Model>`）                                                                                               |
| `save`          | `["model", "app"]` | `!session.readOnly` | 入参 `{ expectCid?: string }`；产出 Checkpoint（有可写 Target 则 CAS 写回），冲突时返回 `isError: false` + 结构化 `conflict` 载荷且不推进 `confirmedCid` |
| `close`         | `["app"]`          | 始终注册            | 触发优雅关闭，提交 `confirmedCid`（或 `inputCid`）；Agent 侧统一走 Daemon `session_close`                                                                |

---

## 3. 新旧 API 替换对照

| 旧 API（移除）                                                                                    | 新 API（目标）                                                                                             |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `defineOpenApp` + `defineEditor` + `defineFormat` + `defineAction` + `defineMcpApp` + `runMcpApp` | `defineEditor({ name, version, model, codecs, queries?, operators?, views? })` + `runEditor({ editor })`   |
| `session.checkpoint()` / `session.saveTarget()`                                                   | `save`（内部唯一确认信号）                                                                                 |
| `session.finish()` / `session.cancel()`                                                           | `close`（正常退出提交 `confirmedCid` 或 `inputCid`；中断由 `runEditor` 内部调用 `cancelOpenSession`）      |
| MCP 默认工具 `checkpoint` / `finish` / `cancel` + App 手写 `save`                                 | SDK 默认工具 `session_state` + `save`（可写时）+ `close`                                                   |
| Node 侧 `renderHtml(session, ctx)` + 前端手写 `connectMcpAppView` / `subscribeOpenSessionUpdates` | Node 侧 `EditorViewDeclaration { resourceUri, entry }` + Browser 侧 `bootEditorView({ container, mount })` |

---

## 4. 示例与模板目标形态（`bundles/open-note` 与 `templates/open-app`）

- **`bundles/open-note`**：
  - 服务端：用 `defineEditor` 声明
    `noteModel`、`codecs: [noteV1, noteV2]`、`queries: { show_note, read_entry }`、`operators: { update_note }`、`views: [{ resourceUri, name, entry }]`，入口一行
    `await runEditor({ editor: noteEditor })`；删除手写的 `saveTargetTool` 与
    `noteMcpApp` 包装。
  - 前端：通过 `bootEditorView` 挂载 `EditorViewMount<NoteModel>`，展示
    `revision` / `dirty` / `confirmedCid` / `target` 与 **Save**
    按钮（含冲突解决交互），优雅关闭由壳层统一提供。
- **`templates/open-app`**：
  - 服务端：`defineEditor` + `runEditor`，零生命周期样板代码。
  - 前端：`bootEditorView` + 极简 `EditorViewMount`，提供编辑区、状态栏与
    **Save** / **Close** 按钮。

---

## 5. 单包内 Viewer / Editor 两层分层（`@ipab/open-sdk`）

在零改动 `@ipab/app-sdk`（Layer 0）与 `@ipab/mcp-apps-sdk`（Layer
1）的前提下，`@ipab/open-sdk` 在单包内提供清晰的 **Viewer /
Editor 两层子路径导出**，让只读查看器与可写编辑器在类型与运行时边界上彻底解耦，同时共享底层
`ipab.mcp` 信道、draining 与 MCP Apps 握手逻辑：

- **`@ipab/open-sdk/viewer`（Node 侧只读 Viewer API）**：
  - `ViewerCodec<Model>`（仅 `{ type, load }`，无
    `save`）、`ViewerQuery<Model, Input, Output>`（与 `EditorQuery`
    同构）、`ViewerViewDeclaration`、`ViewerDefinition<Model>`、`ViewerSessionOutcome`（`{ status: "closed", bundleCid }`
    |
    `{ status: "aborted" }`）、`defineViewer`、`runViewer`、`supportedTypes`、`readOpenFile`。
  - `runViewer` 复用 `runEditor` / `createOpenSession`
    底层通道与 draining 逻辑，但在类型与运行时强制只读：仅注册声明的
    `queries`、`session_state`（返回 `ViewerSessionMeta`）与 `close`（直接提交
    `inputCid`），不注册 `save`、`operators`、`session_suspend`
    或草稿恢复工具，也不触碰草稿/写回宿主原语。
- **`@ipab/open-sdk/viewer/view`（Browser 侧只读 Viewer 运行时）**：
  - `ViewerSessionMeta`（仅 `{ status, bundle }`，不含 `dirty` / `confirmedCid`
    / `pendingDraft`）、`ViewerViewState<Model>`、`ViewerViewRuntime<Model>`（仅
    `{ current, subscribe, query, close }`，类型与运行时均不含 `apply` /
    `save`）、`ViewerViewMount<Model>`、`bootViewerView`。
  - `bootViewerView` 复用 `bootEditorView` 握手与订阅逻辑并收窄运行时句柄。
- **`@ipab/open-sdk/editor` 与 `@ipab/open-sdk/editor/view`（Node /
  Browser 侧 Editor API）**：
  - `BundleCodec<Model>` 扩展 `ViewerCodec<Model>`；`EditorViewRuntime<Model>`
    继承/超集于 `ViewerViewRuntime<Model>` 并增加 `apply` / `save`。
- **兼容总入口**：
  - 根入口
    `@ipab/open-sdk`（`.`）同时导出 Viewer 与 Editor 的 Node 侧 API；`@ipab/open-sdk/mcp-apps/view`
    同时导出 `bootViewerView` 与 `bootEditorView`。
- **内置只读 Bundle 落位**：
  - `bundles/template-viewer` 与 `bundles/testcase-viewer` 均基于
    `@ipab/open-sdk/viewer`（`defineViewer` + `runViewer` + `supportedTypes`）。

# 核心设计：Editor 极简接口定义与 `@ipab/open-sdk` 目标 API

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **配套补充设计**：[Supplemental.md](./Supplemental.md)（Host/IPC 内部休眠与草稿原语、Daemon `detached` 空闲回收、本机 `ipab://local/.ipab/drafts/` 对称草稿存储、CLI/MCP/UI 优雅关闭）

## 1. 职责划分

- **Editor 的职责 = `Codec + Operator + View`**：
  1. **编解码（Codec）**：`DAG Bundle ↔ 内存 Model` 的双向转换（`load` / `save`）。
  2. **编辑动作（Operator）**：给定编辑指令，执行内存对象 `PrevModel → NextModel` 的状态转移（读写统一）。
  3. **交互界面（View）**：挂载到容器节点上，持续消费 `Model + SessionMeta` 自行完成渲染与增量更新，并将用户意图转成领域 `Operator` 或 SDK 标准管理指令（`save` / `close`）。
- **`@ipab/open-sdk` 的职责**：
  - 全权接管会话生命周期与状态管理：维护内存 `model` 与同 Session 多端同步水位 `revision`；响应 `save` 信号将当前 `model` 序列化为 Checkpoint DAG（绑定可写 Target 时执行原子 CAS 写回）并推进 `confirmedCid`；正常 `close` 时提交 `confirmedCid`（未保存过即为 `inputCid`）作为最终 `outputCid`；被动空闲超时或 Daemon 停机前自动取最新脏 `revision` 复用同一套 `Codec.save` 落成草稿 DAG 交由本机系统对称挂载，重开时复用 `Codec.load` 载入。
  - **Editor 完全不感知** `revision` 追踪、Store/DAG 持久化、草稿（Draft）导出与恢复、最终 `outputCid` 提交或进程回收。

---

## 2. Editor 极简 TypeScript 接口定义

### 2.1 Node 侧：`@ipab/open-sdk`

```ts
import type { IpabAppContext } from "@ipab/app-sdk";
import type { BundleTypeDefinition } from "@ipab/bundle/data";
import type { McpAppCsp } from "@ipab/mcp-apps-sdk";

export interface SchemaParser<T> {
  parse(value: unknown): T;
}

export interface OpenOperationOptions {
  readonly signal?: AbortSignal;
}

export interface OpenTargetInfo {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

/** 1. Codec：DAG Bundle ↔ 内存 Model 的双向转换。 */
export interface BundleCodec<Model> {
  /** 精确 Bundle Type Schema 定义（用于精确类型匹配与 supportedSchemas 生成）。 */
  readonly type: BundleTypeDefinition;
  /** DAG Bundle → 内存 Model */
  load(
    bundle: OpenBundleReader,
    ctx: OpenOperationOptions,
  ): Promise<Model> | Model;
  /** 内存 Model → 相对原 Bundle 的字节 Patch；省略则该格式为只读。 */
  save?(
    model: Readonly<Model>,
    ctx: OpenOperationOptions & { readonly bundle: OpenBundleReader },
  ): Promise<OpenFilePatch> | OpenFilePatch;
}

/** 2. Operator：内存对象 Prev → Next 的状态转移（读写统一）。 */
export interface EditorOperator<Model, Input = unknown, Output = unknown> {
  readonly kind: "read" | "write";
  readonly description: string;
  readonly input: SchemaParser<Input>;
  readonly output?: SchemaParser<Output>;
  /** 可选：在 MCP Host 中唤起的交互视图 URI。 */
  readonly viewUri?: `ui://${string}`;
  /**
   * 给定不可变当前状态与输入，返回下一状态与输出：
   * - write：返回 { next, output }，若 next 相对 prev 变化则 SDK 自动递增 revision 并广播同步。
   * - read：返回 { output }，不修改 model。
   */
  apply(
    prev: Readonly<Model>,
    input: Input,
    ctx: OpenOperationOptions,
  ):
    | Promise<{ readonly next?: Model; readonly output: Output }>
    | { readonly next?: Model; readonly output: Output };
}

/**
 * 3. View 声明（Node 侧）：声明离线自包含前端入口资产。
 * 渲染、状态订阅与增量更新完全由浏览器侧挂载的 EditorViewMount 负责。
 */
export interface EditorViewDeclaration {
  readonly resourceUri: `ui://${string}`;
  readonly name: string;
  readonly description?: string;
  /** App Bundle 内打包好的离线自包含前端入口路径（如 "resources/mcp/editor.html"）。 */
  readonly entry: string;
  readonly csp?: McpAppCsp;
  readonly prefersBorder?: boolean;
}

/** Editor 完整定义 = Model + Codecs + Operators + Views。 */
export interface EditorDefinition<
  Model,
  Operators extends Readonly<Record<string, EditorOperator<Model, any, any>>> =
    Readonly<Record<string, EditorOperator<Model, any, any>>>,
> {
  readonly name: string;
  readonly version: string;
  /** 内存对象运行时校验器。 */
  readonly model: SchemaParser<Model>;
  /** 支持的一个或多个精确 Bundle 格式（共享同一内存 Model）。 */
  readonly codecs: readonly [BundleCodec<Model>, ...BundleCodec<Model>[]];
  /** 领域读写操作（SDK 自动包装为串行事务队列与 MCP Tools）。 */
  readonly operators: Operators;
  /** 交互式视图声明（可选；省略则为纯 Agent / Headless Editor）。 */
  readonly views?: readonly EditorViewDeclaration[];
  /**
   * 可选：当 save 遇到远端 CAS 冲突或重开草稿遇到远端变更时的自动三方合并策略。
   * 返回 null 或未提供时交由 View / Agent 手动解决。
   */
  merge?(ctx: {
    readonly base: Readonly<Model>;
    readonly local: Readonly<Model>;
    readonly remote: Readonly<Model>;
  }): Promise<Model | null> | Model | null;
}

/** save 信号结果（每次成功产出的不可变内容节点即 Checkpoint）。 */
export interface OpenSaveOptions extends OpenOperationOptions {
  /** 仅允许原精确 Type CID；格式迁移显式拒绝。 */
  readonly format?: string;
  /** 仅在绑定可写 Target URI 时生效的 CAS 期望 CID；默认使用当前 target.baseCid。 */
  readonly expectCid?: string;
}

export type OpenSaveResult =
  | {
      readonly status: "saved";
      readonly bundleCid: string;
      readonly revision: number;
      /** 是否同步 CAS 写回绑定的 Swarm Target URI；裸 CID / 本地快照模式下为 false。 */
      readonly targetUpdated: boolean;
      readonly uri: string | null;
      readonly previousCid: string;
    }
  | {
      readonly status: "unchanged";
      readonly bundleCid: string;
      readonly revision: number;
      readonly targetUpdated: false;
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
      readonly saved: boolean;
    }
  | {
      /** SIGINT/SIGTERM 或致命异常导致的中止，不提交 outputCid。 */
      readonly status: "aborted";
    };

/** 底层会话句柄（供高级测试/定制使用，普通 App 直接调用 runEditor）。 */
export interface OpenSession<
  Model = unknown,
  Operators extends Readonly<Record<string, EditorOperator<Model, any, any>>> =
    Readonly<Record<string, EditorOperator<Model, any, any>>>,
> {
  readonly bundle: OpenBundleReader;
  readonly target: OpenTargetInfo | null;
  readonly model: Model;
  readonly revision: number;
  readonly confirmedCid: string;
  readonly confirmedRevision: number;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: "open" | "closing" | "closed" | "aborted";
  readonly closed: Promise<OpenSessionOutcome>;
  snapshot(): { readonly model: Model; readonly revision: number };
  invoke<Name extends keyof Operators & string>(
    name: Name,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  subscribe(
    listener: (snapshot: { readonly model: Model; readonly revision: number }) => void,
  ): () => void;
  /** 唯一显式确认信号：产出 Checkpoint（有可写 Target 则 CAS 写回）并推进 confirmedCid。 */
  save(options?: OpenSaveOptions): Promise<OpenSaveResult>;
  /** 唯一正常退出信号：提交 confirmedCid（或 inputCid），绝不隐式打包脏草稿。 */
  close(options?: OpenOperationOptions): Promise<OpenSessionOutcome>;
}

export function defineEditor<
  Model,
  Operators extends Readonly<Record<string, EditorOperator<Model, any, any>>>,
>(
  definition: EditorDefinition<Model, Operators>,
): EditorDefinition<Model, Operators>;

export interface RunEditorOptions<Model> {
  readonly editor: EditorDefinition<Model>;
  /** 可选，省略时从 process.argv 解析唯一输入 Bundle CID。 */
  readonly bundleCid?: string;
  readonly argv?: readonly string[];
  readonly context?: IpabAppContext;
  readonly signal?: AbortSignal;
  readonly onDiagnostic?: (message: string) => void;
}

/** SDK 核心运行入口：驱动 Editor 完整生命周期。 */
export function runEditor<Model>(
  options: RunEditorOptions<Model>,
): Promise<OpenSessionOutcome>;
```

### 2.2 Browser 侧：`@ipab/open-sdk/mcp-apps/view`

View 是挂载到容器节点上的长生命周期模块，接收持续演进的 `Model + SessionMeta` 状态流，自行决定渲染与增量更新方式（React / Solid / Vue / Canvas / 原生 DOM 均可），并通过 `runtime` 发出领域 `Operator` 与标准管理指令：

```ts
/** SDK 提供给 View 的只读会话元态。 */
export interface OpenSessionMeta {
  readonly revision: number;
  readonly confirmedCid: string;
  readonly confirmedRevision: number;
  readonly dirty: boolean;
  readonly readOnly: boolean;
  readonly status: "open" | "closing" | "closed" | "aborted";
  readonly target: OpenTargetInfo | null;
  readonly bundle: {
    readonly cid: string;
    readonly typeCid: string;
    readonly title?: string;
    readonly description?: string;
    readonly entry: string;
  };
  /** 重开时检测到本机对称路径草稿时提供恢复/丢弃或三方合并上下文。 */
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

/** 浏览器侧运行时句柄：持续推送状态流 + 执行领域 Operator + 发出标准管理指令。 */
export interface EditorViewRuntime<Model> {
  readonly current: OpenSessionViewState<Model>;
  subscribe(listener: (state: OpenSessionViewState<Model>) => void): () => void;
  invoke<Output = unknown>(operator: string, input: unknown): Promise<Output>;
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
  readonly parseModel: (value: unknown) => Model;
}): Promise<{ dispose(): void }>;
```

React 接入示例（框架适配保持在核心 SDK 之外或作为薄封装）：
```tsx
export const mountNoteView: EditorViewMount<NoteModel> = (container, runtime) => {
  const root = createRoot(container);
  root.render(<NoteEditor runtime={runtime} />);
  return () => root.unmount();
};
```

### 2.3 SDK 内置 MCP 生命周期工具

`runEditor` 自动在零端口 `ipab.mcp` 信道上注册以下标准工具（不再需要 App 手写样板代码）：

| 工具名 | 可见性 | 条件 | 行为 |
| --- | --- | --- | --- |
| `session_state` | `["app"]` | 始终注册 | 返回 `{ model, meta }`（即 `OpenSessionViewState<Model>`） |
| `save` | `["model", "app"]` | `!session.readOnly` | 入参 `{ expectCid?: string }`；调用 `session.save(...)`，CAS 冲突时返回 `isError: false` + 结构化 `conflict` 载荷 |
| `close` | `["app"]` | 始终注册 | 触发优雅关闭，提交 `confirmedCid`（或 `inputCid`）；Agent 侧统一走 Daemon `session_close` |

---

## 3. 新旧 API 替换对照

| 旧 API（移除） | 新 API（目标） |
| --- | --- |
| `defineOpenApp` + `defineEditor` + `defineFormat` + `defineAction` + `defineMcpApp` + `runMcpApp` | `defineEditor({ name, version, model, codecs, operators, views, merge? })` + `runEditor({ editor })` |
| `session.checkpoint()` / `session.saveTarget()` | `session.save({ expectCid?, format?, signal? })` |
| `session.finish()` / `session.cancel()` | `session.close({ signal? })`（中断中止由 `runEditor` 信号处理内部调用 `cancelOpenSession`） |
| MCP 默认工具 `checkpoint` / `finish` / `cancel` + App 手写 `save` | SDK 默认工具 `session_state` + `save`（可写时）+ `close` |
| Node 侧 `renderHtml(session, ctx)` + 前端手写 `connectMcpAppView` / `subscribeOpenSessionUpdates` | Node 侧 `EditorViewDeclaration { resourceUri, entry }` + Browser 侧 `bootEditorView({ container, mount })` |

---

## 4. 示例与模板目标形态（`bundles/open-note` 与 `templates/open-app`）

- **`bundles/open-note`**：
  - 服务端：直接用 `defineEditor` 声明 `noteModel`、`codecs: [noteV1, noteV2]`、`operators: { read_entry, update_note }` 与 `views: [{ resourceUri, name, entry }]`，入口文件一行 `await runEditor({ editor: noteEditor })`；彻底删除手写的 `saveTargetTool` 与 `noteMcpApp` 包装。
  - 前端：通过 `bootEditorView` 挂载 `EditorViewMount<NoteModel>`，根据 `runtime.current.meta` 展示 `revision`、`dirty`、`confirmedCid` 与 `target`，工具栏仅保留 **Save**（有可写 Target 显示 Save to Target，无 Target 显示 Save Checkpoint）与冲突解决交互，关闭由壳层统一提供。
- **`templates/open-app`**：
  - 服务端：`defineEditor` + `runEditor`，零生命周期样板代码。
  - 前端：`bootEditorView` + 简洁的 `EditorViewMount`，提供编辑区、状态栏（`revision` / `dirty` / `confirmedCid`）与 **Save** / **Close** 按钮。



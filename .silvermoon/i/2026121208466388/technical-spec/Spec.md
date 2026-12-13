# 核心设计：面向 App 实现方的 `@ipab/open-sdk` 新旧 API 对比与迁移方案

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **配套补充设计**：[Supplemental.md](./Supplemental.md)（Host/IPC 边界、Daemon `detached` 超时回收、本机私有草稿 Hot Exit、CLI/MCP/UI 退出交互）

## 用户关注的问题（调研结果）

### 问题 1：面向 App 实现方的 `@ipab/open-sdk` 新旧 API 对比与变更设计

#### 1.1 总览：新旧心智与 API 映射表

| 维度 | 旧 API（当前 `0.1.0-rc.3`） | 新 API（目标设计） | 变化说明 |
| --- | --- | --- | --- |
| **内存同步水位** | `session.revision` | `session.revision`（不变） | 仍是同 Session 内多界面实时同步与乐观锁的唯一轻量版本号，不落 IPFS Store。 |
| **已确认版本号** | 无显式字段（仅内部 `savedCid` / `lastSavedRevision`） | `session.confirmedCid: string`、`session.confirmedRevision: number`、`session.dirty: boolean` | 初始 `confirmedCid === bundle.cid`（即 `inputCid`）、`confirmedRevision === 0`、`dirty === false`；每次成功 `save()` 推进。 |
| **保存 / 确认动词** | 3 个分散方法：`session.save()`（仅派生 CID）、`session.checkpoint()`（落 Store 记 checkpoint）、`session.saveTarget()`（派生 + CAS 写回） | 统一为单一 **`session.save(options?)`**（返回值即 Checkpoint 结果） | 合并 `checkpoint` 与 `saveTarget`：有可写 Target 时派生并 CAS 写回；无可写 Target 时仅本地派生并推进 `confirmedCid`；CAS 冲突时不推进 `confirmedCid`。 |
| **退出 / 结束动词** | 3 个方法：`session.finish()`（序列化脏草稿并提交 `outputCid`）、`session.cancel()`、`session.close()` | 统一为 **`session.close(options?)`**（正常退出）+ **`session.abort()`**（仅异常/中断内部撤销，不再暴露 `finish` / `cancel`） | 正常 `close()` **绝不对脏草稿隐式序列化**，而是提交 `confirmedCid`（未保存过即为 `inputCid`）作为最终 `outputCid`。 |
| **会话结束结果** | `OpenSessionOutcome = { status: "finished", bundleCid, revision } \| { status: "cancelled" \| "closed" }` | `OpenSessionOutcome = { status: "closed", bundleCid, revision, saved: boolean } \| { status: "aborted" }` | `status: "closed"` 始终携带权威 `bundleCid === confirmedCid`（`saved` 表示是否至少成功 `save` 过一次）。 |
| **默认注册的 MCP 生命周期工具** | `session_state`（app-only）、`checkpoint`、`finish`、`cancel`；`save` 由 App 自行 opt-in 注册 | **`session_state`**（app-only）、**`save`**（可写会话默认注册，只读隐藏）、**`close`**（app-only 或可配置） | **移除** `checkpoint`、`finish`、`cancel`；App 不再需要手写 `save` 工具样板代码，也可通过 `lifecycleTools` 覆写/关闭。 |
| **声明层（`defineApp` / `defineEditor` / `defineFormat` / `defineAction`）** | `defineOpenApp` / `defineEditor` / `defineFormat` / `defineAction` / `defineModel` | **完全不变** | App 业务模型、格式编解码与读写 Action 零破坏性改动。 |
| **View 侧实时同步** | `subscribeOpenSessionUpdates` 监听 `revision` + `targetBaseCid` | 保持兼容，新增感知 `confirmedCid` / `dirty` 与 `draft`（草稿恢复提示） | 现有 `subscribeOpenSessionUpdates` 调用方平滑兼容。 |

---

#### 1.2 `OpenSession` 核心接口变更（`@ipab/open-sdk`）

##### 1) 统一的 `OpenSaveResult`（每次成功 `save()` 产出的节点即 Checkpoint）

```ts
export interface OpenSaveOptions extends OpenOperationOptions {
  /** 仅允许原精确 Type CID；格式迁移仍显式拒绝。 */
  readonly format?: string;
  /** 仅在绑定可写 Target URI 时生效的 CAS 期望 CID；默认使用当前 target.baseCid。 */
  readonly expectCid?: string;
}

export type OpenSaveResult =
  | {
      /** 成功产出 Checkpoint；若绑定了可写 Target，则已同步 CAS 写回目标 URI。 */
      readonly status: "saved";
      readonly bundleCid: string;
      readonly revision: number;
      /** 是否写回了绑定的 Swarm Target URI。裸 CID / 本地快照模式下为 false。 */
      readonly targetUpdated: boolean;
      readonly uri: string | null;
      readonly previousCid: string;
    }
  | {
      /** 当前内存 model 与已确认内容一致，无需重复派生或写回。 */
      readonly status: "unchanged";
      readonly bundleCid: string;
      readonly revision: number;
      readonly targetUpdated: false;
      readonly uri: string | null;
    }
  | {
      /** 仅在绑定可写 Target URI 且远端 CAS 冲突时返回。不视为保存成功，不推进 confirmedCid。 */
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
      readonly revision: number;
    };
```

**关键不变量**：
- **有可写 Target（`session.target?.writable === true`）**：
  1. 派生当前 `model` 得到 `localCid`；若 `localCid === effectiveExpectCid` 且未显式指定 `expectCid`，返回 `unchanged`（`confirmedCid` 保持不变）。
  2. 调用 `storage.saveOpenTarget({ cid: localCid, expectCid })` 执行原子 CAS 写回。
  3. 仅当写回成功：`target.baseCid = localCid`，`confirmedCid = localCid`，`confirmedRevision = savedRevision`，`dirty` 归为 `false`，返回 `status: "saved", targetUpdated: true`。
  4. 若发生 CAS `conflict`：**不更新 `confirmedCid`、`confirmedRevision`、`target.baseCid`，也不清除 `dirty`**，返回 `status: "conflict"`（`localCid` 仅作为本次冲突解决的临时候选，由当前执行 owner 保留）。
- **无可写 Target（裸 CID、本地目录 / `.car` 快照，或只读 Target 路径）**：
  - 若当前 `format` 本身只读（无 `format.save` 或 `session.readOnly === true`）：拒绝 `save()` 并抛错（与旧行为一致）。
  - 若 `format` 可写但 `session.target === null`（或 `target.writable === false`）：仅在本地 Store 派生 `localCid`（若与当前 `confirmedCid` 一致则返回 `unchanged`），推进 `confirmedCid = localCid`、`confirmedRevision = savedRevision`，返回 `status: "saved", targetUpdated: false, uri: null`。

##### 2) `OpenSession` 接口前后对比

```ts
export interface OpenSession<
  Model = unknown,
  Actions extends Readonly<Record<string, OpenAction>> = Readonly<
    Record<string, OpenAction>
  >,
> {
  readonly editor: OpenEditor;
  readonly format: OpenFormat;
  readonly bundle: OpenBundleReader;
  readonly target: OpenTargetInfo | null;
  readonly model: Model;
  readonly revision: number;

  /** 新增：当前已确认的权威 Checkpoint CID（初始为 bundle.cid，仅在 save() 成功后推进）。 */
  readonly confirmedCid: string;
  /** 新增：confirmedCid 对应的内存 revision（初始为 0）。 */
  readonly confirmedRevision: number;
  /** 新增：当前内存 model 是否偏离已确认状态（!isDeepStrictEqual(model, confirmedModel)）。 */
  readonly dirty: boolean;

  readonly readOnly: boolean;
  /** 收敛为：open | closing | closed | aborted（移除 finishing / finished / cancelled）。 */
  readonly status: "open" | "closing" | "closed" | "aborted";
  readonly closed: Promise<OpenSessionOutcome>;

  snapshot(): OpenSnapshot<Model>;
  invoke<Name extends keyof Actions & string>(
    name: Name,
    input: ActionInput<Actions[Name]>,
    signal?: AbortSignal,
  ): Promise<ActionOutput<Actions[Name]>>;
  subscribe(listener: (snapshot: OpenSnapshot<Model>) => void): () => void;

  /** 唯一的显式确认动作（替代旧 save / checkpoint / saveTarget）。 */
  save(options?: OpenSaveOptions): Promise<OpenSaveResult>;

  /** 统一的优雅关闭：不序列化未确认脏草稿，直接提交 confirmedCid 作为最终 outputCid 并关闭。 */
  close(options?: OpenCloseOptions): Promise<OpenSessionOutcome>;

  /**
   * 仅用于被动空闲超时回收或 Daemon 正常重启前导出本机草稿。
   * 绝不推进 confirmedCid，绝不写回 Target，也不改变 session.dirty。
   */
  exportDraft(options?: OpenOperationOptions): Promise<OpenDraftSnapshot | null>;
}
```

其中新增类型：
```ts
export interface OpenCloseOptions extends OpenOperationOptions {
  /**
   * 由宿主在被动空闲超时回收时传入 true：若 session.dirty === true，
   * 先派生草稿供本机 Hot Exit 保存，再提交 confirmedCid 正常退出；
   * 用户主动关闭默认为 false（丢弃未保存脏草稿）。
   */
  readonly preserveDirtyDraft?: boolean;
}

export interface OpenDraftSnapshot {
  readonly draftCid: string;
  readonly baseCid: string;
  readonly revision: number;
}

export type OpenSessionOutcome =
  | {
      readonly status: "closed";
      /** 最终提交的权威输出 CID（最后一次成功 save 的 Checkpoint CID，或 inputCid）。 */
      readonly bundleCid: string;
      /** confirmedCid 对应的 revision。 */
      readonly revision: number;
      /** 会话期间是否至少成功 save 过一次且结果不同于初始状态。 */
      readonly saved: boolean;
      /** 若本次为被动休眠且存在脏草稿，携带导出的草稿 CID（不作为 outputCid）。 */
      readonly draftCid?: string;
    }
  | {
      /** 进程中断（SIGINT/SIGTERM）或致命异常导致的非正常中止，不提交 outputCid。 */
      readonly status: "aborted";
    };
```

##### 3) `OpenSessionReport` 与 `OpenStorage` 的变化

- **`OpenSessionReport`**（上报给 Daemon `SessionRegistry` 的类型化状态）：
  - `status`: `"open" | "closing" | "closed" | "aborted"`
  - 新增 `confirmedCid: string`、`confirmedRevision: number`（取代原 `lastSavedRevision` + `checkpoint` 的分裂字段），保留 `dirty: boolean`、`changedFromInput: boolean`、`targetBaseCid: string | null`。
- **`OpenStorage`**（供 Host 适配与单元测试 mock）：
  - 移除 `checkpoint(...)` 方法（已与 `save` 合并）。
  - 保留 `open(...)`、`save({ baseCid, files })`（底层派生 Bundle 原语）、`submit(bundleCid)`（`close()` 时提交 `confirmedCid`）、`reportOpenSession?`、`getOpenTarget?`、`saveOpenTarget?`。
  - 新增可选 `saveOpenDraft?(draft: { baseCid: string; draftCid: string; revision: number }, options?)`（仅用于被动超时回收时向本机 Host 登记草稿，详见 [Supplemental.md](./Supplemental.md)）。
- **`runOpenApp(...)` 返回句柄**：
  - 移除 `finish()` 与 `cancel()`，保留 `session`、`channel`、`closed`、`close(options?)`。
  - 收到 `SIGINT` / `SIGTERM` 或外部 `signal` 中止时，仍调用 `hostContext.cancelOpenSession()` 返回 `{ status: "aborted" }`，**绝不**把中断当成正常关闭提交 `outputCid`。

---

#### 1.3 `@ipab/open-sdk/mcp-apps` 默认生命周期工具变化

在 `createMcpAppServer` 中，SDK 自动注册的生命周期工具发生以下变化：

| 工具名 | 旧行为 | 新行为 | 可见性（`visibility`） |
| --- | --- | --- | --- |
| `session_state` | 返回 `{ model, revision, readOnly, status, target, bundle }` | 新增 **`confirmedCid`、`confirmedRevision`、`dirty`**（以及可选 `draft` 恢复上下文） | `["app"]` |
| `save` | **未默认注册**（每个 App 自己手写 `saveTargetTool`） | **SDK 默认注册**（当 `!session.readOnly` 且 `lifecycleTools.exposeSave !== false` 时）。入参：`{ expectCid?: string }`。自动适配有/无可写 Target，遇 CAS 冲突返回 `isError: false` + 结构化 `conflict` 载荷。 | `["model", "app"]` |
| `close` | 无（旧版为 `finish` + `cancel`） | **SDK 默认注册**（当 `lifecycleTools.exposeClose !== false` 时）。入参：`{}`（app 内部或 Agent 可触发优雅关闭，提交 `confirmedCid`）。 | `["app"]`（注：Agent 侧统一走 Daemon 的 `session_close`） |
| `checkpoint` | 默认注册（可写会话） | **移除** | — |
| `finish` | 默认注册（可写会话） | **移除** | — |
| `cancel` | 默认注册（可写会话） | **移除** | — |

`McpAppLifecycleToolsOptions` 对应调整为：
```ts
export interface McpAppLifecycleToolsOptions {
  readonly stateToolName?: string;
  /** 默认 true（只读会话自动忽略）。为 false 时由 App 自行定制 save 工具。 */
  readonly exposeSave?: boolean;
  /** 默认 true。为 false 时不自动注册 app-only close 工具。 */
  readonly exposeClose?: boolean;
}
```

> **为什么把 `save` 从 App opt-in 升级为 SDK 默认注册？**
> 此前 `checkpoint` / `finish` / `cancel` 是 SDK 默认注册，而 `save` 需要每个 App（如 `open-note`）重复写近 90 行校验与错误包装代码。合并之后，确认保存的唯一标准动作就是 `save`：SDK 统一提供后，所有 Open App 自动获得一致的 `save` 语义（含 CAS 冲突结构化返回和无 Target 降级提示），App 只需专注于自己的领域读写 Action 与冲突解决 UI；如果某个高级 App 需要自定义 `save` 行为，仍可通过声明同名 `save` 工具或设置 `exposeSave: false` 覆写。

---

#### 1.4 `@ipab/open-sdk/mcp-apps/view` 变更

- `OpenSessionUpdatedNotificationParams` 新增可选只读字段：
  - `confirmedCid?: string`
  - `dirty?: boolean`
- `subscribeOpenSessionUpdates`：
  - `syncState` 兼容现有 `{ revision?, targetBaseCid? }`，新增可选 `confirmedCid?`；
  - 终止状态判断兼容 `"closed"` 与 `"aborted"`（以及 Daemon 侧的 `"finished"` / `"crashed"`），收到终止事件后立即回调 `onSessionEnded` 切只读快照。
  - 现有 `onRemoteUpdate` / `onDirtyRemoteUpdate` / `isDirty` 签名保持 100% 向后兼容。

---

### 问题 2：App 实现方升级与示例适配（`open-note` 与 `templates/open-app`）

#### 2.1 `bundles/open-note` 迁移对比

1. **服务端（`bundles/open-note/src/note.ts`）**：
   - **删除**手写的 `saveTargetTool`（约 85 行样板代码）与 `saveNoteTargetInputSchema`——直接复用 SDK 默认注册的 `save` 工具。
   - `lifecycleTools` 从 `{ stateToolName: "session_state", exposeWriteLifecycle: true }` 简化为 `{ stateToolName: "session_state" }`（默认即开启 `save` 和 `close`）。
   - `show_note` 返回的 `structuredContent` 补充 `confirmedCid`、`dirty`，与 `session_state` 保持字段一致。
   - `bundles/open-note/src/app.ts`（`defineFormat` / `defineAction` / `defineEditor` / `defineOpenApp`）**零改动**。
2. **前端视图（`bundles/open-note/src/mcp-view.ts`）**：
   - **工具栏收敛**：移除 `Checkpoint` / `Finish` / `Cancel` 按钮，只保留 **Save** 按钮（有可写 Target 时显示“Save to Target”，无 Target 时显示“Save Checkpoint”，并展示当前 `confirmedCid` 与 `dirty` 徽标）以及依赖壳层提供的 **Close** 按钮。
   - **冲突解决流程不变**：调用 `save` 返回 `{ status: "conflict", baseCid, localCid, remoteCid }` 时，现有冲突横幅与“使用远端 / 强制覆盖（传 `expectCid: remoteCid`）”逻辑无缝复用，只是提示语更准确（明确本次冲突未更新 Checkpoint）。
   - **只读与无 Target 场景体验**：
     - 只读格式（`readOnly === true`）：SDK 不注册 `save`，UI 隐藏 Save 按钮与编辑框，仅保留浏览与关闭。
     - 无可写 Target（裸 CID / 本地目录快照）：SDK 依然注册 `save`，UI 展示 Save 按钮；点击后产出本地 Checkpoint CID，并在状态栏明确提示“已保存本地 Checkpoint（未写回 Swarm 路径）”，关闭会话后该 CID 即作为本次 Run 的 `outputCid`。

#### 2.2 `templates/open-app` 迁移对比

- **服务端（`templates/open-app/project/src/server/app.ts`）**：无需手工注册任何 `save` / `checkpoint` / `finish` / `cancel` 工具，零额外配置即可开箱获得 `session_state` + `save` + `close`。
- **前端（`templates/open-app/project/src/web/main.ts`）**：
  - 将旧模板中的 3 个按钮 `#checkpoint-btn`、`#finish-btn`、`#cancel-btn` 收敛为 1 个 `#save-btn`（调用 `view.callTool("save", {})`）和 1 个 `#close-btn`（若本地 `dirty` 先二次确认，再调用 `view.callTool("close", {})`）。
  - 接入 `subscribeOpenSessionUpdates` 展示标准多端同步写法，移除旧的 `finish` / `cancel` 模板代码。
- **迁移成本评估**：
  - 业务声明层（Model / Format / Action）**0 改动**；
  - MCP Server 层**净删代码**（删除手写 `save` 工具包装与旧生命周期开关）；
  - View 层只需把 `checkpoint`/`finish`/`cancel` 按钮替换为 `save`（以及可选的 `close`）。


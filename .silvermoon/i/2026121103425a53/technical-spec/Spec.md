# 核心设计

> 本文件聚焦回答 `research-scope`
> 中用户标记为「用户关注」的问题（**Q3、Q5、Q6**），与同目录的
> [Supplemental.md](./Supplemental.md)（Q1、Q2、Q4 补充设计）配套构成完整的
> `technical-spec`。

## 用户关注的问题（调研结果与设计方案）

### Q3. 多端共享 Session 的内存状态实时同步机制

#### 1. 总体链路：单一真源 + 统一事件通知协议

多端（CLI 本地浏览器 Host、MCP 嵌入式 `ui://ipab/session-host`、MCP
`session_call`）全部连接到同一个 Daemon 托管的 `OpenSession`
进程（单一内存真源）。实时同步链路分为三段，所有视图端接收**完全一致**的 JSON-RPC 通知协议
`ui/notifications/session-updated`：

```text
OpenSession (@ipab/open-sdk)
  └─ 状态变更 (revision / targetBaseCid / checkpoint / outcome)
       │ reportOpenSession (IPC)
       ▼
Daemon SessionRegistry (内存事件广播器，按 sessionId 维护单调 eventSeq)
  ├─► Browser Host: GET /ui/sessions/:id/events (同源 SSE)
  │     └─ postMessage → App iframe: ui/notifications/session-updated
  └─► MCP Shell (ui://ipab/session-host): app-only session_ui_wait (长等待)
        └─ postMessage → App iframe: ui/notifications/session-updated
```

#### 2. `revision` 来源与状态事件载荷（`SessionStateEvent`）

- **不新增运行时版本概念，复用既有内存 `revision`**：`OpenSession.revision`
  是 Phase 3 `@ipab/open-sdk` 原本就已存在的单调内存修改计数（初始为 `0`，每次
  `kind: "write"` 的 Action 实际改变内存模型时 `revision++`，并经既有
  `context.reportOpenSession(...)` IPC 上报给 Daemon），仅用于尚未 Save 到 Swarm
  Path 之前的内存草稿变更感知。
- **自定义 Open App 兜底**：若某个不基于 `@ipab/open-sdk` 的自定义 Open
  App 未调用 `reportOpenSession`，Daemon 在拦截到任意非只读 `tools/call`
  成功返回时同样递增 `eventSeq` 广播一次更新信号（此时 `revision` 可为
  `null`，视图端仍可感知变化并按需刷新）。

`SessionRegistry` 为每个活跃 Session 维护递增的 `eventSeq`
与订阅集合，当以下任一事件发生时立即广播：

- `reportOpenSession` 收到新
  `revision`、`lastSavedRevision`、`targetBaseCid`、`dirty` 或 `outcome`；
- `saveOpenTarget` 成功写回更新目标基线 CID；
- 自定义 Open App 完成非只读 `tools/call`；
- Session 状态发生转换（`starting` / `active` / `detached` / `closing` /
  `finished` / `crashed`）。

统一转发至 App View iframe 的通知载荷：

```json
{
  "jsonrpc": "2.0",
  "method": "ui/notifications/session-updated",
  "params": {
    "sessionId": "s1",
    "eventSeq": 4,
    "status": "active",
    "revision": 3,
    "targetBaseCid": "bafy...",
    "saved": false,
    "outputCid": null,
    "error": null
  }
}
```

#### 3. 浏览器 Host 与 MCP 嵌入式 Shell 的双通道推送

- **Daemon 本地浏览器 Host（`apps/cli/src/daemon-browser-host.ts`）**：
  - 新增同源 SSE 端点 `GET /ui/sessions/:id/events`（复用现有 Loopback
    Host/Origin 校验与 `ipab_ui_session` HttpOnly Cookie 鉴权，无额外端口）；
  - 浏览器外壳建立 `EventSource(config.eventsUrl)`
    连接，收到事件立即更新顶栏状态/终态 Banner，并向内层 `iframe` 转发
    `ui/notifications/session-updated`；
  - 保留低频 `/status` 轮询作为 SSE 断开重连期间的降级兜底。
- **MCP 嵌入式 `ui://ipab/session-host`（`apps/cli/src/daemon-mcp-shell.ts` +
  `daemon-mcp.ts`）**：
  - 嵌入式 iframe 处于离线沙箱 CSP 下无法直连 Daemon SSE，因此新增 app-only
    MCP 工具 `session_ui_wait({ sessionId, afterSeq, timeoutMs })`（默认
    `timeoutMs: 15000`，上限 `25000`）；
  - 若 `SessionRegistry` 中该会话已有 `eventSeq > afterSeq`
    的新事件则立即返回，否则挂起等待直到事件到达或超时；
  - Shell 收到新事件后同样向内层 `iframe` 转发
    `ui/notifications/session-updated`，并在会话进入终态或视图 teardown 时停止等待循环。

#### 4. `@ipab/open-sdk/mcp-apps/view` 订阅与 Dirty 保护

- 在 Layer 2 `@ipab/open-sdk/mcp-apps/view` 新增
  `subscribeOpenSessionUpdates(client, options)`（不修改 Layer 1
  `@ipab/mcp-apps-sdk`）：
  - 监听来自 Host 的 `ui/notifications/session-updated` 通知，对比本地已知
    `revision` / `targetBaseCid` / `status`；
  - 若处于终态（`finished` / `crashed`），触发 `onSessionEnded(event)`；
  - 若发生 `revision` 或 `targetBaseCid` 变化，合并防抖后自动调用
    `session_state` 拉取最新模型快照并回调 `onRemoteUpdate(snapshot)`；
  - 可选保留低频 fallback 轮询以兼容不支持推送通知的外部宿主。
- **Dirty 输入保护**：
  - App 视图（如 `open-note`）收到 `onRemoteUpdate` 后检查本地草稿是否
    `isDirty()`：
    - **非 dirty**：立即静默更新表单/展示内容为最新 `model` 与
      `revision`，实现真正的免刷新实时同步；
    - **dirty**：不覆盖用户正在输入的表单，实时显示“内容已在其他端更新至 revision
      N”提示条，提供“载入最新”与“保留本地草稿”操作。

---

### Q5. `@ipab/open-sdk`（Layer 2）Save 与 Conflict Resolution 接口设计

#### 1. 严格分层：不修改 Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk`

- Host 在 `open-session` 扩展上新增两个可选能力方法：`getOpenTarget()` 与
  `saveOpenTarget({ cid, expectCid })`（详见
  [Supplemental.md](./Supplemental.md) Q4）。
- `@ipab/open-sdk/src/host.ts` 定义 Layer 2 内部窄扩展类型
  `OpenTargetHostExtension`，从 `context` 按特征检测读取上述可选方法并适配进
  `OpenStorage`；Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk`
  零改动。

#### 2. `OpenSession` 目标模型与 Save / Checkpoint / Finish 职责三分

在 `@ipab/open-sdk/src/session.ts` 中扩展 `OpenTargetInfo` 与 `saveTarget`：

```ts
export interface OpenTargetInfo {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

export type OpenTargetSaveResult =
  | {
      readonly status: "saved";
      readonly uri: string;
      readonly bundleCid: string;
      readonly previousCid: string;
      readonly revision: number;
    }
  | {
      readonly status: "unchanged";
      readonly uri: string;
      readonly bundleCid: string;
      readonly revision: number;
    }
  | {
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
      readonly revision: number;
    };
```

三个核心操作职责严格分离：

1. **`session.saveTarget(options?: { expectCid?: string; signal?: AbortSignal }): Promise<OpenTargetSaveResult>`**（仅暴露给 Open
   App 后端的单一 Save API）：
   - 仅在 `!session.readOnly && session.target?.writable`
     时可调用（否则抛出明确错误）；
   - 在串行操作队列内执行：
     1. 调用内部 `saveSnapshot()` 派生当前模型的规范化 Bundle
        CID（`localCid`，自动完成 Format 序列化、原类型校验、round-trip 完整性检查及本地 Store 保留）；
     2. 计算 `effectiveExpectCid = options?.expectCid ?? currentTargetBaseCid`；
     3. 若 `localCid === effectiveExpectCid`（且未强制），返回
        `{ status: "unchanged", uri, bundleCid: localCid, revision }`，跳过冗余 Swarm 写入；
     4. 调用
        `storage.saveTarget({ cid: localCid, expectCid: effectiveExpectCid, signal })`（一律直接将新内容 Bundle
        CID 写入目标 Path，不包装 Version Bundle；消费与维护 Version
        Bundle 版本链归属在 `@ipab/open-sdk` 之上的更高层 SDK）；
     5. **成功（`saved`）**：更新
        `currentTargetBaseCid = localCid`、`savedModel`、`lastSavedRevision = revision`，触发
        `publish()` 与
        `scheduleReport()`（同步推送给所有已附着端），**Session 保持 `open`
        活跃状态**，可继续编辑并多次 Save；
     6. **CAS 冲突（`conflict`）**：返回
        `{ status: "conflict", uri, baseCid: effectiveExpectCid, localCid, remoteCid, revision }`；**目标 Swarm
        Path 不做任何变更**，**`localCid` 完整保留在本地 Store**，且
        **Session 保持 `open` 活跃状态**。
2. **`session.checkpoint()`**：保持既有语义——仅派生并保留不可变中间快照 CID，不写入目标 URI。
3. **`session.finish()`**：保持既有语义——停止接收写操作、派生并提交最终
   `outputCid`、flush 响应并关闭会话；**Host 不做 Finish 隐式自动回写**。

#### 3. App 自主 Conflict Resolution 与 Opt-in 工具暴露

Conflict Resolution 与 `save` 工具暴露完全由 App 自己掌控，SDK 保持极简边界：

1. **极简冲突返回（3-way CID 由 App 自行处理）**：
   - `session.saveTarget()` 遇到 CAS 冲突时，返回包含完整三方标识的结构化结果
     `{ status: "conflict", uri, baseCid, localCid, remoteCid, revision }`；
   - 冲突发生时目标 Path 不变更，且 `localCid` 仍保留在本地 Store、`remoteCid`
     可通过 `context.get(cid, ...)` 读取；
   - SDK **不额外内置** `loadRemoteModel` 或 `onSaveConflict` 钩子：如何根据
     `baseCid`（共同基线）、`localCid`（本次本地候选）与
     `remoteCid`（远端当前版本）拉取内容并呈现 merge
     UI 或自动做三路合并，完全属于 App 自身逻辑；
   - 解决冲突后，App 调用 `session.saveTarget({ expectCid: remoteCid })`
     即可完成写回。
2. **MCP / UI 工具层（`packages/open-sdk/src/mcp-apps/index.ts`）**：
   - `session_state` 响应中新增 `target: OpenTargetInfo | null`（裸 CID
     / 本地目录为
     `null`），供视图和 Agent 明确感知当前会话是否具备可写目标 URI 及当前基线
     `baseCid`；
   - SDK **不自动注册**默认 `save` 工具（opt-in by App only），由各个 App 在
     `defineMcpApp({ tools: [...] })` 中按需自行声明与暴露 `save` 工具；
   - 推荐约定：App 自行暴露的 `save` 工具遇到 CAS 冲突时，返回 `isError: false`
     的结构化 `status: "conflict"` 载荷（含
     `uri`、`baseCid`、`localCid`、`remoteCid`、`revision`），以便 UI 和 Agent 正常进入冲突解决流程而非误判为工具崩溃。

---

### Q6. 复用与多次 Save 下的会话生命周期与示例适配

#### 1. 复用附着时的多端语义

- `SessionRegistry.openSession` 返回
  `{ session, tools, views, reused: boolean }`。
- **命中可复用活跃 Session 时**：
  - 不创建新子进程、不重置内存模型与 `revision`、保留当前已更新的
    `targetBaseCid`；
  - 若调用方传入 `viewportId`（如 MCP Host 连接），将其追加至
    `session.attachedViewports`；若 Session 之前为 `detached`，立即恢复为
    `active`；
  - `openBrowser` 由本次调用方控制：
    - CLI `ipab open` 复用一个由 MCP 先打开的 Session 且未传 `--no-open`
      时，仍会打开/唤起本地浏览器访问该 Session 的 `webUrl`；
    - MCP `session_open` 复用一个由 CLI 先打开的 Session（默认
      `openBrowser: false`）时，不额外弹窗，直接绑定嵌入式 MCP Apps UI。
- **CLI 输出与 MCP 返回**：
  - CLI 人类可读输出明确提示新建或复用，例如：
    - `Opened session s1 (reused): http://127.0.0.1:<port>/ui/sessions/s1?token=...`
    - `--json` 输出包含
      `{ sessionId, mode, reused, status, target, bundleCid, appCid, webUrl, viewUri }`。
  - MCP `session_open` 返回的 `structuredContent` 与文本摘要同样明确包含
    `reused: true | false`。

#### 2. 会话终态与多端关闭通知

- 任一端触发 `finish`、`cancel`、`session_close`
  或子进程异常退出时，`SessionRegistry` 立即广播终态 `SessionStateEvent`；
- 浏览器 Host 收到 SSE 终态事件后立即更新顶栏与 Banner 并通知 iframe；MCP 嵌入式 Shell 通过
  `session_ui_wait` 立即收到终态事件并通知 iframe；
- 处于 `--wait` 模式的 CLI 立即解除阻塞，输出最终结果（`outputCid`
  / 错误信息）并以对应退出码返回。

#### 3. 内置示例与 Demo 适配

- **仓库内置标准示例 `bundles/open-note`**：
  - 视图接入 `subscribeOpenSessionUpdates`，实现多端免刷新实时同步 +
    dirty 输入保护；
  - 由 `open-note` 自身 opt-in 声明 `save` 工具，并根据
    `session_state.target?.writable` 条件渲染 **Save**
    按钮（支持多次 Save 并显示当前已保存基线 CID）；
  - 当 `save` 返回
    `status === "conflict"`（`isError: false`）时，在视图内展示冲突提示条（显示
    `baseCid`、`localCid`、`remoteCid`，提供“以远端为基线覆盖保存”或“放弃”交互）。
- **本机临时目录 Demo（`D:\Temp\ipab-phase3-demos\` 的 `open-memo` /
  `memo-doc`）**：
  - 在实现完成后用于端到端验证 CLI ↔
    MCP 双向复用、实时同步、CLI 即时返回/`--wait` 及可写 URI
    Save 与 CAS 冲突处理（不将临时目录文件提交至仓库）。

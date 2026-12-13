# 补充设计：Host/IPC 边界、Daemon 空闲回收、本机私有草稿（Hot Exit）与退出交互

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **配套核心设计**：[Spec.md](./Spec.md)

## 其他补充问题（调研结果）

### 补充问题 1：Host / IPC 层协议最小变更边界

核心原则：**不修改 Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk` 的通用底层抽象**。所有变更严格收敛在 Layer 2 `@ipab/open-sdk` 与 CLI Daemon 的 `open-session` 宿主扩展实现内：

1. **复用现有 `IpabOpenSessionExtension` 原语**：
   - `beginOpenSession(inputCid, { supportedTypes })`：不变，启动时锁定精确类型并进入显式 Bundle 结果模式。
   - `deriveBundle(inputCid, replacements)`：不变，同时服务于 `save()` 派生 Checkpoint 和被动休眠时 `exportDraft()` 派生本机草稿。
   - `submitBundleResult(cid)`：不变，但**调用时机改变**——从旧版 `finish()` 序列化脏草稿后提交，改为仅在正常 `close()` 时提交 `session.confirmedCid`（从未 `save` 过即为 `inputCid`）。
   - `cancelOpenSession()`：不变，仅在进程收到 `SIGINT`/`SIGTERM`、启动失败或未捕获异常时调用，确保非正常退出不产出 `outputCid`。
   - `getOpenTarget()` / `saveOpenTarget({ cid, expectCid })`：不变，保持对绑定可写 Swarm URI 的最小权限原子 CAS 写回。
2. **新增可选 Layer 2 Host 扩展方法 `saveOpenDraft`（与 `saveOpenTarget` 同构，不侵入 `@ipab/app-sdk`）**：
   - 在 `packages/open-sdk/src/host.ts` 的 `OpenTargetHostExtension`（或同级 `OpenDraftHostExtension`）上通过鸭子类型检测可选方法：
     ```ts
     saveOpenDraft?(
       params: { readonly baseCid: string; readonly draftCid: string; readonly revision: number },
       options?: { readonly signal?: AbortSignal },
     ): Promise<{ readonly status: "saved"; readonly draftPath: string }>;
     ```
   - 宿主侧（`apps/cli/src/context.ts` + `apps/cli/src/ipc.ts` + `apps/cli/src/daemon-api.ts`）校验 `draftCid` 属于当前会话 `knownBundleCids` 且通过 `validatedBundle` 类型一致校验，然后写入本机草稿记录并由独立草稿 owner retain。
   - 该操作**绝不调用 `submitBundleResult`**，也**绝不触碰目标 Swarm URI**。

---

### 补充问题 2：Daemon `SessionRegistry` 活跃度判定与 `detached` 空闲超时自动回收

1. **统一活跃度追踪（避免误判 detached）**：
   - 在 `SessionRegistry` 中，一个 `open` Session 的活跃客户端集合须同时计入：
     - **MCP 嵌入式视图 viewport**（现有 `attachedViewports`）；
     - **Browser Host SSE 连接**（`GET /ui/sessions/:id/events` 建立时 `attachBrowserClient(sessionId, clientId)`，连接 `close` 时移除）；
     - **近期 `session_call` / RPC 活动时间戳**（`lastActivityAt`）：每次 `session_call`、Browser Host `/rpc`、或 `session_view` 调用均刷新 `lastActivityAt`。
   - 当 `attachedViewports.size === 0 && attachedBrowserClients.size === 0` 时，Session 由 `active` 转入 `detached` 并记录 `detachedAt`。
   - 只要任意新 viewport、Browser Host SSE 连接进入，或有新的 `session_open` 复用命中，立即清除空闲回收定时器并恢复为 `active`。
2. **空闲超时自动优雅回收状态机**：
   - 新增可配置环境变量 `IPAB_SESSION_IDLE_TIMEOUT_MS`（默认建议 `10 * 60 * 1000`，即 10 分钟；设为 `0` 可禁用自动回收，测试可注入极短阈值如 `500ms`）。
   - Session 进入 `detached` 时启动单次定时器，到期前若 `Date.now() - Math.max(detachedAt, lastActivityAt) < idleTimeoutMs` 则按剩余时间重排。
   - **到期触发被动优雅关闭**（`closeSession({ sessionId, reason: "idle_timeout", preserveDirtyDraft: true })`）：
     - 若最新上报 `dirty === false`：直接通知下游执行 `close({ preserveDirtyDraft: false })`，提交 `confirmedCid`（或 `inputCid`），Run 正常结束，释放进程。
     - 若最新上报 `dirty === true`：通知下游执行 `close({ preserveDirtyDraft: true })`——App 先派生脏草稿并调用 `saveOpenDraft` 落盘登记，再调用 `submitBundleResult(confirmedCid)` 正常退出。
   - **Daemon 正常关闭 / 重启**：对所有活跃/detached 且 `dirty === true` 的 `open` Session，同样在优雅停机阶段触发 `preserveDirtyDraft: true` 的关闭，避免 Daemon 重启丢失未保存草稿。

---

### 补充问题 3：本机私有草稿（Hot Exit）的存储、系统关联路径、Retention 与恢复机制

1. **草稿关联键（`targetKey`）**：
   - 复用 `SessionRegistry` 现有的会话复用归一键（仅对具有稳定目标身份的会话启用草稿）：
     - Swarm URI：`uri:<normalizedSwarmUrl>:<normalizedPath>`
     - 本地目录 / `.car`：`local:<normalizedAbsPath>`
     - 裸 CID：`cid:<canonicalCid>`（可选支持，按 CID 关联）
2. **本机系统关联路径与元数据存储**：
   - 依托 Local Swarm 作为单机虚拟 OS 根域的约定，草稿数据保留在本机私有系统路径下：
     - **内容 Bundle 挂载路径（Local Swarm）**：`ipab://local/.ipab/drafts/<targetHash>/bundle`（指向 `draftCid`，通过 Local Swarm 路径绑定自然纳入本机强引用根，不依赖分散的 SQLite 孤立 hold，且用户/System Console 可直接通过 `ipab fs ls ipab://local/.ipab/drafts` 查看）。
     - **索引元数据（Daemon 本地状态表 `open_drafts` 或同路径 `.meta.json`）**：记录：
       ```ts
       interface LocalOpenDraftRecord {
         readonly targetKey: string;
         readonly targetHash: string;
         readonly targetUri: string | null;
         readonly appCid: string;
         readonly baseCid: string;     // 编辑起点（最后一次 confirmedCid 或 inputCid）
         readonly draftCid: string;    // 脏草稿 Content Bundle CID
         readonly revision: number;
         readonly updatedAt: string;
       }
       ```
   - **Retention 与滚动覆盖**：
     - 同一 `targetKey` 再次产生草稿时，原子更新 `ipab://local/.ipab/drafts/<targetHash>/bundle` 指向新 `draftCid`，旧 `draftCid` 自然解除路径引用。
     - 清理草稿时，删除 `open_drafts` 记录并移除 `ipab://local/.ipab/drafts/<targetHash>/bundle` 路径绑定，不触发自动 GC，由现有显式 GC 回收孤立块。
3. **草稿清理时机**：
   - 同一 `targetKey` 的会话成功执行 `save()` 后，Host 在 `saveOpenTarget` 成功（或上报 `confirmedCid` 推进）时自动清理对应草稿。
   - 用户主动关闭会话并选择“丢弃未保存修改”时，不写入新草稿，并清理该 `targetKey` 已有草稿。
   - 用户重开时选择“丢弃草稿”时，立即清理该草稿。
4. **再次 `open` 时的检测、恢复与三方冲突衔接**：
   - 当 `ipab open <target>` 或 MCP `session_open(target)` 启动新 Session（未命中已有活跃会话）时，Daemon 按 `targetKey` 查询 `open_drafts`：
     - 若存在草稿且 `draftCid` 在本地 Store 可达，将草稿元数据注入 Session 状态（`pendingDraft: { baseCid, draftCid, remoteCid: currentInputCid, updatedAt }`），并在 `session_state` 与 Browser Host / MCP Shell 顶部展示非阻塞恢复横幅：
       - **远端未变（`currentInputCid === baseCid`）**：提供「恢复草稿」/「丢弃草稿」操作；恢复时由 App 通过 `context.get(draftCid)` 读取草稿内容加载回内存 `model`（保持 `dirty === true`，`confirmedCid` 仍为 `currentInputCid`，需用户显式点击 `save` 才确认）。
       - **远端已变（`currentInputCid !== baseCid`）**：横幅提示远端已更新，同时提供 `(baseCid, draftCid, remoteCid)` 供 App 复用现有三方对比/合并逻辑，或选择放弃草稿采用远端版本。
   - **安全边界**：无论是否恢复草稿，草稿绝不自动触发 `save`，绝不覆盖 `outputCid`，也绝不自动发布到任何共享 Swarm。

---

### 补充问题 4：CLI、MCP 与 UI 壳层的统一优雅退出及 `dirty` 确认流程

1. **CLI 与 MCP 接口收拢**：
   - `ipab session close <sessionId>`：移除对 editable open session 强制要求 `--save` / `--discard` 的分支，统一执行优雅关闭（提交 `confirmedCid` 或 `inputCid`）。若存在未保存修改且未传 `--force` / `--discard`，交互式终端可给出提示（非交互/Agent 调用直接按优雅关闭丢弃未保存草稿，因未 `save` 即未确认）。
   - MCP `session_close({ sessionId })`：移除 `save: boolean` 必填校验（过渡期可对传入的旧参数给出清晰弃用错误或忽略提示，以最终实现为准），返回 `{ sessionId, status: "closed", outputCid, saved }`，其中 `outputCid` 严格为 `confirmedCid`（或 `inputCid`）。
   - MCP `session_kill` / 强杀逻辑保持不变，仅用于异常卡死兜底。
2. **Browser Host（`daemon-browser-host.ts`）与 System Console**：
   - 在 Browser Host 顶部栏增加明确的 **Close Session** 按钮（走同源 `POST /ui/sessions/:id/close`）。
   - 点击时读取当前会话 `dirty` 状态：
     - `dirty === false`：直接优雅关闭，顶部横幅显示最终 `outputCid`（以及是否保存过新版本）。
     - `dirty === true`：弹出确认框，提供三个清晰选项：
       1. **Save & Close**：先触发下游 `save` 工具（若返回 `conflict` 则中止关闭并留在页面解决冲突），成功后再执行优雅 `close`。
       2. **Discard & Close**：直接执行优雅 `close`（不保留草稿），提交此前的 `confirmedCid`（或 `inputCid`）。
       3. **Cancel**：留在会话中。
   - System Console 会话列表同步展示 `confirmedCid`、`dirty` 标记以及本机草稿列表（支持一键查看或清理本机草稿）。


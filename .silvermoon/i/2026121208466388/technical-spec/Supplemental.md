# 补充设计：Host/IPC 边界、Daemon 空闲回收、本机私有草稿（Hot Exit）与退出交互

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **配套核心设计**：[Spec.md](./Spec.md)

## 其他补充问题（调研结果）

### 补充问题 1：Host / IPC 层协议最小变更边界

核心原则：**不修改 Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk`
的通用底层抽象**。所有变更严格收敛在 Layer 2 `@ipab/open-sdk` 与 CLI Daemon 的
`open-session` 宿主扩展实现内：

1. **复用现有 `IpabOpenSessionExtension` 原语**：
   - `beginOpenSession(inputCid, { supportedTypes })`：不变，启动时锁定精确类型并进入显式 Bundle 结果模式。
   - `deriveBundle(inputCid, replacements)`：不变，同时服务于 `save()`
     派生 Checkpoint 和 SDK 内部被动休眠时派生草稿 DAG。
   - `submitBundleResult(cid)`：不变，但**调用时机改变**——从旧版 `finish()`
     序列化脏草稿后提交，改为仅在正常 `close()` 时提交
     `session.confirmedCid`（从未 `save` 过即为 `inputCid`）。
   - `cancelOpenSession()`：不变，仅在进程收到
     `SIGINT`/`SIGTERM`、启动失败或未捕获异常时调用，确保非正常退出不产出
     `outputCid`。
   - `getOpenTarget()` /
     `saveOpenTarget({ cid, expectCid })`：不变，保持对绑定可写 Swarm
     URI 的最小权限原子 CAS 写回。
2. **Host ↔ SDK 内部休眠与草稿原语（完全不暴露给 Editor 公共 API，不侵入
   `@ipab/app-sdk`）**：
   - **宿主侧触发被动休眠关闭**：Daemon 在空闲超时回收或优雅停机时，通过内部控制通知/隐藏控制通道告知
     `@ipab/open-sdk` 运行时进入休眠关闭（而非暴露 `preserveDirtyDraft`
     给 Editor）。
   - **SDK 内部导出并登记草稿**：`@ipab/open-sdk` 运行时检查
     `session.dirty === true` 时，直接取当前最新内存 `model`（最新
     `revision`），复用同一套 `format.save` + `deriveBundle`
     管道生成草稿 DAG，通过 Layer 2 可选宿主方法 `saveOpenDraft` 交给宿主挂载：
     ```ts
     saveOpenDraft?(
       params: { readonly baseCid: string; readonly draftCid: string; readonly revision: number },
       options?: { readonly signal?: AbortSignal },
     ): Promise<{ readonly status: "saved"; readonly draftPath: string }>;
     ```
   - 宿主侧（`apps/cli/src/context.ts` + `apps/cli/src/ipc.ts` +
     `apps/cli/src/daemon-api.ts`）校验 `draftCid` 属于当前会话
     `knownBundleCids` 且通过 `validatedBundle`
     类型一致校验，然后对称挂载到本机 IPAB system 路径。
   - 该操作**绝不调用 `submitBundleResult`**，也**绝不触碰目标 Swarm URI**。

---

### 补充问题 2：Daemon `SessionRegistry` 活跃度判定与 `detached` 空闲超时自动回收

1. **统一活跃度追踪（避免误判 detached）**：
   - 在 `SessionRegistry` 中，一个 `open` Session 的活跃客户端集合须同时计入：
     - **MCP 嵌入式视图 viewport**（现有 `attachedViewports`）；
     - **Browser Host SSE 连接**（`GET /ui/sessions/:id/events` 建立时
       `attachBrowserClient(sessionId, clientId)`，连接 `close` 时移除）；
     - **近期 `session_call` / RPC 活动时间戳**（`lastActivityAt`）：每次
       `session_call`、Browser Host `/rpc`、或 `session_view` 调用均刷新
       `lastActivityAt`。
   - 当 `attachedViewports.size === 0 && attachedBrowserClients.size === 0`
     时，Session 由 `active` 转入 `detached` 并记录 `detachedAt`。
   - 只要任意新 viewport、Browser Host SSE 连接进入，或有新的 `session_open`
     复用命中，立即清除空闲回收定时器并恢复为 `active`。
2. **空闲超时自动优雅回收状态机**：
   - 新增可配置环境变量 `IPAB_SESSION_IDLE_TIMEOUT_MS`（默认建议
     `10 * 60 * 1000`，即 10 分钟；设为 `0` 可禁用自动回收，测试可注入极短阈值如
     `500ms`）。
   - Session 进入 `detached` 时启动单次定时器，到期前若
     `Date.now() - Math.max(detachedAt, lastActivityAt) < idleTimeoutMs`
     则按剩余时间重排。
   - **到期触发被动优雅关闭**（Daemon 内部调用
     `closeSession({ sessionId, reason: "idle_timeout", suspendDirtyDraft: true })`）：
     - 若最新上报 `dirty === false`：直接通知下游正常关闭，提交
       `confirmedCid`（或 `inputCid`），Run 正常结束，释放进程。
     - 若最新上报 `dirty === true`：Daemon 通过 Host ↔ SDK 内部休眠控制信号通知
       `@ipab/open-sdk` 运行时——SDK 内部自动读取最新脏 `revision` 的
       `model`，走同一套 `format.save` + `deriveBundle` 管道生成草稿 DAG 并调用
       `saveOpenDraft` 对称挂载，再调用 `submitBundleResult(confirmedCid)`
       正常退出。
   - **Daemon 正常关闭 / 重启**：对所有活跃/detached 且 `dirty === true` 的
     `open`
     Session，同样在优雅停机阶段走上述内部休眠关闭流程，避免 Daemon 重启丢失未保存草稿。

---

### 补充问题 3：本机私有草稿（Hot Exit）的存储、IPAB System 对称挂载路径、Retention 与恢复机制

1. **复用 IPAB System 既有存储位置与对称路径映射**：
   - 依托 `local` Swarm 作为单机虚拟 OS 根域的既有系统布局（如已有的
     `ipab://local/.ipab/meta`、`ipab://local/runs/<YYYY-MM-DD>/<runId>/output`），本机草稿直接复用
     `ipab://local/.ipab/drafts/...`
     系统命名空间，**采用与源路径对称的挂载结构**，无需发明独立外部目录或分散的孤立 SQLite
     hold：
     - **Swarm URI 来源**（`ipab://<swarm>/<path>`）：对称挂载至
       `ipab://local/.ipab/drafts/swarms/<swarmKey>/<path>`
       （其中 `<swarmKey>` 为规范化的 Swarm 标识，如 `local`
       或远端 Swarm 的 canonical ID / alias 规范键，`<path>`
       与原 UnixFS 路径逐段对称）。
     - **本地目录 / `.car` 来源**：对称挂载至
       `ipab://local/.ipab/drafts/local-fs/<normalizedRelativePath>`。
     - **裸 CID 来源**（可选）：挂载至
       `ipab://local/.ipab/drafts/cids/<canonicalCid>`。
   - **对称找回与元数据**：
     - 挂载在对称路径上的节点本身就是完整的草稿 Content Bundle DAG（可直接用
       `ipab fs ls / cat` 检视）。
     - 少量关联元数据（`baseCid`、`appCid`、`revision`、`updatedAt`、`targetUri`）记录在 Daemon 既有本地状态库
       `open_drafts` 表中（以对称路径 / `targetKey`
       为主键），避免与原路径下可能存在的子路径产生 UnixFS 目录/文件命名冲突。
   - **Retention 与滚动覆盖**：
     - 直接复用 `local` Swarm 既有的 `local-swarm-head`
       原生树 GC 强引用保护机制：草稿挂载进 `ipab://local/.ipab/drafts/...`
       即天然受保护，无需另建独立 retention hold。
     - 同一路径再次产生草稿时，原子替换该对称路径指向新 `draftCid`，旧
       `draftCid` 自然解除路径引用。
     - 清理草稿时，删除 `open_drafts` 索引并移除 `local`
       Swarm 中对应的对称路径绑定，由现有显式 `ipab store gc` 回收孤立块。
2. **草稿清理时机**：
   - 同一路径的会话成功执行 `save()` 后，Host 自动清理对应对称路径草稿。
   - 用户主动关闭会话并选择“丢弃未保存修改”时，不写入新草稿，并清理该路径已有草稿。
   - 用户重开时选择“丢弃草稿”时，立即清理该草稿。
3. **再次 `open` 时的检测、恢复与三方冲突衔接（SDK 内部封装恢复）**：
   - 当 `ipab open <target>` 或 MCP `session_open(target)`
     启动新 Session（未命中已有活跃会话）时，Daemon 按对称路径查询是否存在本机草稿：
     - 若存在草稿且 `draftCid`
       可达，将草稿元数据注入 Session 状态（`pendingDraft: { baseCid, draftCid, remoteCid: currentInputCid, updatedAt }`），并在 Browser
       Host / MCP Shell 顶部展示非阻塞恢复横幅：
       - **远端未变（`currentInputCid === baseCid`）**：提供「恢复草稿」/「丢弃草稿」操作；恢复时由
         `@ipab/open-sdk` 内部直接复用 `Format.load` 从 `draftCid` 载入内存
         `model`（保持
         `confirmedCid === currentInputCid`、`dirty === true`，Editor 无需编写草稿加载代码），需用户显式点击
         `save` 才确认。
       - **远端已变（`currentInputCid !== baseCid`）**：横幅提示远端已更新，同时提供
         `(baseCid, draftCid, remoteCid)`
         供复用现有三方对比/合并流程，或选择放弃草稿采用远端版本。
   - **安全边界**：无论是否恢复草稿，草稿绝不自动触发 `save`，绝不覆盖
     `outputCid`，也绝不自动发布到任何共享 Swarm。

---

### 补充问题 4：CLI、MCP 与 UI 壳层的统一优雅退出及 `dirty` 确认流程

1. **CLI 与 MCP 接口收拢**：
   - `ipab session close <sessionId>`：移除对 editable open session 强制要求
     `--save` / `--discard` 的分支，统一执行优雅关闭（提交 `confirmedCid` 或
     `inputCid`）。若存在未保存修改且未传 `--force` /
     `--discard`，交互式终端可给出提示（非交互/Agent 调用直接按优雅关闭丢弃未保存草稿，因未
     `save` 即未确认）。
   - MCP `session_close({ sessionId })`：移除 `save: boolean`
     必填校验（过渡期可对传入的旧参数给出清晰弃用错误或忽略提示，以最终实现为准），返回
     `{ sessionId, status: "closed", outputCid, saved }`，其中 `outputCid`
     严格为 `confirmedCid`（或 `inputCid`）。
   - MCP `session_kill` / 强杀逻辑保持不变，仅用于异常卡死兜底。
2. **Browser Host（`daemon-browser-host.ts`）与 System Console**：
   - 在 Browser Host 顶部栏增加明确的 **Close Session** 按钮（走同源
     `POST /ui/sessions/:id/close`）。
   - 点击时读取当前会话 `dirty` 状态：
     - `dirty === false`：直接优雅关闭，顶部横幅显示最终
       `outputCid`（以及是否保存过新版本）。
     - `dirty === true`：弹出确认框，提供三个清晰选项：
       1. **Save & Close**：先触发下游 `save` 工具（若返回 `conflict`
          则中止关闭并留在页面解决冲突），成功后再执行优雅 `close`。
       2. **Discard & Close**：直接执行优雅 `close`（不保留草稿），提交此前的
          `confirmedCid`（或 `inputCid`）。
       3. **Cancel**：留在会话中。
   - System Console 会话列表同步展示 `confirmedCid`、`dirty`
     标记以及本机草稿列表（支持一键查看或清理本机草稿）。

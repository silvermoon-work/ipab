# 测试范围：统一 Session / Run 身份与可编辑便签

> **Idea ID**：`202612150113ed4c`（`session-run-id-and-notes`）
>
> **验收基准**：[需求规格](../requirements/Spec.md)（`AC-1`–`AC-8`）、[核心设计](../technical-spec/Spec.md)（`Q1`–`Q4`）与[补充设计](../technical-spec/Supplemental.md)（`Q5`–`Q8`）。

## 实现测试（自动化）

- **统一 Run / Session 身份与旧编号兼容迁移（`apps/cli`）**
  - **新建会话、CLI 注册与预检失败身份规则**
    - `auto-01-open-exec-embed-unified-uuid`（`open` / `exec`
      / 嵌入会话统一沿用 Run UUID）：验证 `open`、`exec` 与 `spawnEmbedSession`
      直接采用 `prepared.runId` 作为规范 `sessionId` 且不再分配
      `sN`，运行期、历史视图与父子嵌入引用共享同一 UUID，意外冲突时抛出
      `SESSION_ID_CONFLICT`。
    - `auto-02-cli-register-channel-identity`（CLI 通道与 HTTP 注册身份收敛）：验证
      `registerCliChannelSession` 与 `POST /v1/sessions/register` 在携带 `runId`
      时收敛为 `sessionId === runId`，未传 `runId` 时保留
      `runId: null`（沿用合法 UUID 或生成新 UUID）而不伪造
      `RunRecord`，传入不相等的 `runId` 与 `sessionId` 时返回
      `400 VALIDATION_ERROR`。
    - `auto-03-prepare-run-failure-no-live-session`（`prepareRun`
      失败不虚构活跃会话）：验证 `handleRunPrepare` 失败时仅按规则写入
      `status: "failed"` 历史 `RunRecord` 并释放容量槽位，绝不向
      `SessionRegistry` 写入活跃会话，且该历史记录在统一视图可见并支持维护便签。
  - **`sessions.json` v1/v2 → v3 迁移与旧 `sN` 兼容**
    - `auto-04-sessions-json-v1-v2-migration`（`sessions.json`
      v1/v2 向 v3 确定性迁移）：验证 `SessionRegistry.init()` 将带 `runId` 的旧
      `sN` 迁为原 `runId`（保留旧别名且合并重复 `runId` 冲突）、对缺少 `runId`
      的旧 `sN` 按 SHA-256 确定性派生 RFC 4122 UUID 且不伪造
      `RunRecord`，并在损坏记录或回写失败时显式抛出 `INVALID_SESSION_STATE`。
    - `auto-05-legacy-id-compat-and-browser-redirect`（旧 `sN`
      查找兼容与浏览器宿主 302 重定向）：验证旧 `sN` 经 `resolveSessionId`
      透明兼容 HTTP、CLI/MCP、`embedOpen` 与 Console 查询并输出规范 UUID，访问
      `/ui/sessions/:legacyId?token=...` 返回 `302 Found`
      重定向至规范 UUID，会话显式删除后旧别名立即失效返回 `404`。
- **SQLite 持久化模型、输入规范化与历史查询（`apps/cli` — `State` /
  `session-note`）**
  - **Schema 迁移与输入边界校验**
    - `auto-06-sqlite-schema-v2-to-v3-migration`（`state.sqlite` Schema v2 →
      v3 无损迁移）：验证已有 v2 状态库自动升级至
      `STATE_SCHEMA_VERSION = 3`，幂等创建 `session_notes` 与
      `session_note_events`（主键 `(session_id, seq)`）并保持 WAL 模式与既有
      `runs`、`holds` 数据完好。
    - `auto-07-note-input-validation-normalization`（便签类型、控制字符、空白与长度边界校验）：验证
      `normalizeSessionNote` 拒绝非 `string | null` 与非法 C0/DEL 控制字符（允许
      `\t`/`\n`/`\r`）、将 `\r\n` 与孤立 `\r` 规范化为
      `\n`、修剪首尾空白并将空串/纯空白归为 `null`，以及强制校验 `4096`
      Unicode 码点与 `16384` UTF-8 字节上限（超限返回 `NOTE_TOO_LONG`）。
  - **原子写入、同值幂等与事件分页**
    - `auto-08-note-atomic-write-events-and-idempotency`（当前值与事件原子提交、重启恢复及同值幂等）：验证
      `State.setSessionNote` 在单次 `BEGIN IMMEDIATE`
      事务内原子更新当前便签并追加递增 `seq`
      的前后值事件（覆盖设置、修改、清空）且重启后完整恢复，并在先验
      `expectedNoteVersion`
      通过后对同值（含规范化等价文本与重复清空）短路不追加事件、不改
      `noteUpdatedAt` 与 `noteVersion`。
    - `auto-09-note-history-pagination-and-params`（便签变更历史正/倒序分页与参数校验）：验证按
      `(session_id, seq)` 直接查询历史支持
      `order`（`desc`/`asc`）、`limit`（`1..200`）、`beforeSeq`/`afterSeq` 与
      `nextCursorSeq` 判定，无事件返回空数组，非法参数或冲突游标组合返回
      `400 VALIDATION_ERROR`。
- **全生命周期编辑、解耦不变量与并发/故障协调（`apps/cli` — `DaemonService`）**
  - **全生命周期准入、严格解耦与已删记录拦截**
    - `auto-10-note-full-lifecycle-editing`（全状态与历史记录可编辑便签）：验证记录仍被保留时，无论处于
      `starting`、`active`、`detached`、`closing`、`disconnected`、`finished`、`interrupted`、`crashed`
      还是仅存于 `State.runs`
      的历史记录（含预检失败），均可设置、修改与清空便签。
    - `auto-11-note-decoupled-from-runtime-and-guards`（写便签与运行态、复用键及关闭保护解耦）：验证修改便签不激活
      `detached`、不刷新 `lastActivityAt`
      或重置闲置计时、不复活/重连进程或调用 App、不修改
      `status`/`endedAt`/`updatedAt`/`outputCid`/`dirty`/`pendingDraft`，且不影响
      `reuseKey`、关闭协商、`computeControlVersion`、`allowedCloseActions` 与
      `assessOutputGuard`。
    - `auto-12-note-reject-missing-and-deleted-records`（拒绝不存在或已删记录并随显式删除原子清理）：验证不存在、已删或无权限目标读写便签均明确失败（`404`
      / 鉴权错误）且绝不重建记录或写入事件，显式 `session rm`
      或无残留 Session 的 `history rm` 同事务清理 `session_notes` 与
      `session_note_events`（若 `SessionRegistry`
      仍保留终态记录则删历史不误删其便签）。
  - **并发冲突、竞态协调与存储故障回滚**
    - `auto-13-note-concurrency-cas-conflict`（并发编辑乐观锁
      `409 NOTE_VERSION_CONFLICT` 与快照回传）：验证并发写入或持过期
      `expectedNoteVersion`
      写入（含目标文本恰好与最新值相同的情况）均拒绝覆盖并返回
      `409 NOTE_VERSION_CONFLICT` 及最新 `currentNote`、`currentNoteUpdatedAt`
      与 `currentNoteVersion`。
    - `auto-14-note-race-with-delete-and-run-finish`（写便签与显式删除及运行结束的并发竞态协调）：验证写便签与
      `session rm`/`removeHistory` 并发受每 ID 互斥锁与 `deletingSessionIds`
      墓碑保护而绝不产生孤立事件，写便签与 `handleRunFinish`/`handleRunCancel`
      并发无可见性空窗且互不篡改运行结果与便签数据。
    - `auto-15-note-sqlite-failure-rollback`（SQLite 持久化失败全回滚与诚实非
      `2xx`
      错误）：验证注入 SQLite 写失败后单次事务全量回滚保证当前表与事件表无半提交且内存与磁盘零分叉，HTTP/MCP/CLI 均返回
      `NOTE_PERSIST_FAILED`（`500`/`503`、`isError: true`、非零退出码）。
- **全端契约一致、System Console 交互与既有回归（`apps/cli` &
  `bundles/system-console`）**
  - **Daemon HTTP、CLI 与 Daemon MCP 一致性**
    - `auto-16-daemon-http-note-endpoints-and-auth`（Daemon
      HTTP 便签接口契约与既有鉴权复用）：验证
      `GET/PUT /v1/sessions/:id/note`、`GET /v1/sessions/:id/note/history` 与
      `GET /v1/sessions`、`GET /v1/sessions/:id`
      统一投影三元便签字段，完整复用 loopback `Host`/`Origin` 与 `Bearer`
      鉴权并准确映射错误状态码。
    - `auto-17-cli-session-note-list-show`（CLI `session note` / `session list`
      / `session show` 契约）：验证 `ipab session note`
      覆盖查询、自动版本 CAS 设置、显式
      `--expect-version`、`--clear`、`--history`
      分页与互斥参数校验，`session list` 渲染截断 `NOTE` 列，`session show`
      独立展示便签及更新时间且无便签时不添加噪音。
    - `auto-18-daemon-mcp-note-tools`（Daemon
      MCP 便签读写、历史与列表/详情工具）：验证静态工具
      `session_note_set`、`session_note_history` 与增强后的
      `session_list`/`session_inspect` 与 HTTP 语义一致，冲突和校验错误返回
      `isError: true` 且 `structuredContent` 保留结构化 `code` 与 `details`。
  - **System Console 权限、界面区分与既有工作流回归**
    - `auto-19-console-ipc-permission-and-host-bridge`（Console
      `edit-session-note` 最小权限与 IPC 桥接）：验证仅受信任内置
      `builtin://console` 获得 `edit-session-note`
      写权限、第三方或无权限调用被拒，`sessionNoteHistory` 走 `observe`
      权限查询，且关闭预览/提交路径不读取或修改便签。
    - `auto-20-console-ui-list-inspector-conflict-and-history`（Console 列表摘要、详情编辑/冲突恢复与历史展示）：验证列表仅在有便签时显示单行摘要并支持本地筛选、无便签保持既有展示，详情独立便签区块支持全生命周期编辑/清空、将
      `noteUpdatedAt` 与
      `endedAt`/运行状态/保存成果清晰区分且不呈为安全关闭信号，冲突时保留草稿并提供「加载最新」与「以新版本覆盖保存」，历史支持展开与分页加载。
    - `auto-21-existing-flows-regression`（复用、双入口、关闭协商与脏保护无退化回归）：验证统一 UUID 与便签接入后，既有
      `open` 会话复用、浏览器与 MCP Apps 双入口、关闭协商、未保存修改 Hot
      Exit 保护、嵌入引用与显式清理全部无退化。

## 部署测试（端到端／手工）

- **全量门禁、构建与本机真实 Daemon 切换**
  - **构建与状态库升级**
    - `deploy-01-build-gate-and-local-daemon-refresh`（全量质量门禁与真实 Daemon 构建切换）：运行
      `pnpm check`
      与内置 Console/CLI 产物构建，重启切换本机真实 Daemon 并确认现有
      `state.sqlite` 与 `sessions.json` 平滑升级至 v3 且服务健康可用。
- **本机真实 CLI + Daemon + System Console 端到端实机验证**
  - **全生命周期身份统一与多端便签同步**
    - `deploy-02-active-and-ended-session-notes-cross-surface`（活跃与已结束会话的统一 UUID 及四端便签一致性）：在真实 CLI、Daemon
      MCP 与 System Console（浏览器 Web UI 与 MCP
      Apps 双入口）上对同一新建会话验证运行期与结束后历史共享同一 UUID，并在活跃态与终态编辑、修改、清空便签，核对四端当前值、`noteUpdatedAt`
      与 `endedAt`/运行状态的清晰区分及完整变更历史。
  - **重启持久化、并发冲突恢复与显式删除清理**
    - `deploy-03-daemon-restart-persistence-and-conflict-recovery`（重启持久化、多端冲突处理与删除拦截实测）：在写入多条便签与清空事件后重启真实 Daemon 核验数据无丢失，制造 CLI 与 Console 并发写入冲突实测草稿保留与两种冲突恢复动作，以及执行
      `session rm` 后拒绝再写且无残留记录。
  - **旧编号迁移兼容与浏览器链接重定向**
    - `deploy-04-legacy-session-id-migration-and-redirect`（旧 `sN` 状态迁移与
      `/ui/sessions/sN` 重定向实测）：使用含带 `runId` 与缺 `runId` 旧 `sN`
      记录的 `sessions.json`
      v2 启动真实 Daemon，实测自动迁移为 v3 后旧编号仍可经 CLI/HTTP/Console 定位原会话，且浏览器打开旧
      `/ui/sessions/sN?token=...` 链接经 302 重定向至规范 UUID 正常加载。
  - **既有核心工作流回归走查**
    - `deploy-05-normal-open-save-close-regression`（既有打开、保存、协商关闭与嵌入流程实机回归）：在真实本机环境中执行新建
      `open` 编辑、正常保存、脏态 Hot
      Exit 协商关闭、嵌入子会话与显式清理，确认全流程体验无退化。

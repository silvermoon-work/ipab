# Built-in Local Swarm Technical Design

## 当前 CLI 写入语义

`fs set PATH CID` 是原始绑定；互斥的 `fs set PATH --source SOURCE` 显式
准备有效 Bundle 并直接绑定 `result.cid`。`publish NAME SOURCE [--expect E]`
总是新 Artifact（包括 App／Meta），准确旧 target E 原样成为 previous，
payload 相同也迭代。`--snapshot` 已移除，早期退出 2 并指引 source FS；
FS same-target no-op 不等同于旧 initial-only snapshot。
准备、stage 和路径提交由一次受保护 Daemon 操作完成，durable ownership
接管后才释放临时归属。local HEAD owner 保护当前原生树；publication owner
另保护准确 previous 历史／App source 字符串依赖。当前 payload 只有普通 CID
pin，不因新 Artifact 自动永久保留；解除 Name／pin 后可显式 GC 回收。
`fs rm` 不释放其他 owners 或 GC，不触及已有数据／远程协议／用户 daemon。

## 1. 背景与目标

当前使用 IPAB 的核心能力（`publish`、`unpublish`、`search`、`register`、`open`、`templates`、`skills`、`pin ipab:///...`）必须先接入外部 HTTPS
Scope/Variable 服务并准备 managed Kubo 与后台 daemon，新用户上手门槛高。

本方案引入**设备级全局唯一内置的 `local` Swarm**（一等公民单机 Swarm），目标：

- **开箱即用、零外部依赖**：无需 Variable 服务、无需
  `pointers.service`/`apiKey`、无需 Kubo、无需手动配置远端 daemon、无需 HOME
  Ed25519 身份（CLI 常规命令统一经同 `state-dir` 按需拉起的本机单实例 daemon
  回环 API 执行，不安装系统／登录自启；`--help`/`--version`、`doctor`、前台
  `daemon`、`build --no-import` 及纯本地 `.car` 的 `bundle inspect` 不拉起后台
  daemon）。
- **完全复用 v7 Swarm 协议与数据模型**：底层仍是标准 v7
  UnixFS 根树（`dag-pb`）和本机 Local
  Store（`@ipab/ipfs-store`），上层命令语义与远端 Swarm 保持一致。
- **清晰边界**：明确隔离单机 Swarm 与远端协作 Swarm，绝不向 `.invalid`
  发起任何网络请求或启动 Kubo，daemon 远端同步循环也完全跳过 `local`。

## 2. 核心设计约定

### 2.1 身份、常量与保留规则

- **保留别名**：`LOCAL_SWARM_ALIAS = "local"`
- **Canonical
  URL**：`LOCAL_SWARM_URL = "https://example.invalid/v1/0000000000000000/0000000000000000"`
  - 使用 RFC 2606 保留域 `example.invalid`，且符合现有 `/v1/<16-hex>/<16-hex>`
    路径格式。
  - 天然兼容现有 `swarmUrl()` 校验、`ipab://`
    URI 编解码、SQLite 键（`swarm_search_*`、`content_pins`）以及 JSON
    `reference` 输出。
- **固定元数据**：
  - 名称固定为 `"Local"`，描述固定为 `"Built-in single-machine Swarm"`（不支持
    `swarm update` 修改）。
  - 不可创建第二个，不可删除（`swarm remove local` 显式拒绝）。
- **保留冲突拦截**：
  - `swarm set` / `registerSwarm` / `checkSwarmAlias` 拒绝将别名 `local`
    分配给任何远端 Swarm。
  - `swarm set` / `registerSwarm` 拒绝注册 `LOCAL_SWARM_URL` 或任意 `.invalid`
    域名作为远端 Swarm。
  - `swarm create --alias local` 拒绝占用 `local` 别名。
- **网络硬拦截**：
  - 所有远端控制面/网络操作在识别到 `isLocalSwarm(url)`（或 `.invalid`
    host）时立即报错，禁止发起 HTTP 请求、Kubo 启动或 daemon 激活。

### 2.2 默认 Swarm 与 URI 语义

- **默认选中**：当用户未在 SQLite `config` 表中显式设置 `swarm.default`
  时，有效默认 Swarm 为
  `LOCAL_SWARM_URL`（`defaults["swarm.default"] = LOCAL_SWARM_URL`，source 为
  `"default"`）。
- **URI 语义不变**：`ipab:///PATH` 严格遵循 `--swarm` >
  `swarm.default`，绝不隐式 fallback 到 `local`。
- **与远端 Swarm 共存**：
  - 用户执行 `ipab swarm set <alias> <url>` 或 `ipab swarm create` 时，如果
    `config` 表中尚未显式保存
    `swarm.default`，仍保持现有行为将其设为新注册的远端 Swarm（覆盖默认值）；
  - 用户可随时通过 `ipab swarm use local` 显式切回 `local`，或通过
    `ipab config reset swarm.default` 恢复默认。

### 2.3 `State` 层隔离与持久化

1. **远端列表与全量列表分离**（[apps/cli/src/state.ts](../apps/cli/src/state.ts)）：
   - `state.swarms()` 保持仅返回 SQLite `swarms` 表中的远端注册 Swarm，确保
     `swarmDaemon`、`updateAccountProfile`、`doctor`
     等遍历远端 Swarm 的逻辑天然跳过 `local`。
   - 新增 `state.allSwarms()`（或在 `RegisteredSwarm` 中支持
     `local?: boolean`），返回包含内置
     `{ cid: LOCAL_SWARM_URL, alias: "local", local: true }` 在内的完整列表，供
     `swarm list` 和 `search --all` 使用。
   - `state.resolveSwarm(ref)` 与 `state.registeredSwarm(ref)` 显式识别
     `"local"` 与 `LOCAL_SWARM_URL`。
   - `state.useSwarm("local")` 支持将 `swarm.default` 设为 `LOCAL_SWARM_URL`。
   - `state.removeSwarm("local")` / `state.removeSwarm(LOCAL_SWARM_URL)`
     明确报错拒绝。

2. **本地 HEAD 持久化表**（SQLite `local_swarm`）：

   ```sql
   CREATE TABLE IF NOT EXISTS local_swarm (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     head_cid TEXT NOT NULL,
     value_cid TEXT NOT NULL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   ```
   - `head_cid`：当前 v7 UnixFS 根 CID（`dag-pb`）。
   - `value_cid`：`valueCid({ root: head_cid })`，复用现有 `BoundHead`
     的 CAS 语义。
   - 在 `State` 提供原子读写方法：
     - `localSwarmHead(): LocalSwarmRecord | undefined`
     - `initLocalSwarmHead(record: LocalSwarmRecord): { record: LocalSwarmRecord; inserted: boolean }`（使用
       `BEGIN IMMEDIATE` + `INSERT OR IGNORE`，确保并发懒初始化安全）
     - `compareAndSwapLocalSwarmHead(expectedValueCid: string, next: { headCid: string; valueCid: string; updatedAt: string }): boolean`（使用
       `BEGIN IMMEDIATE` +
       `UPDATE ... WHERE id = 1 AND value_cid = ?`，返回是否命中 CAS）

3. **GC 保护（Store Retention Hold）**：
   - 使用固定持久化 owner（如 `local-swarm-head`）在本地 Store 中保留当前
     `head_cid`。
   - 写入新 HEAD 时：先为新根 `retain` + `confirmRetained`，再执行 SQLite
     CAS 提交；CAS 成功后将 hold 收敛到仅保留新
     `head_cid`；CAS 冲突或失败时清理未提交的临时 retain，确保崩溃或并发冲突均不丢失已提交块。

### 2.4 懒初始化（Lazy Seed）

- **触发时机**：首次对 `local`
  Swarm 执行需要读取或写入其内容/HEAD 的操作时触发（如
  `publish`、`unpublish`、`fs ls/stat/set/rm`、`search`、`register`、`open`、`templates`、`skills`、`pin ipab://local/...`、`swarm status`）。
- **禁止触发的场景**：
  - `ipab doctor`（严格只读，绝不创建数据库或写入 `local_swarm`）
  - `ipab swarm list`（即使尚未初始化，也直接列出内置 `local`
    项，不触发 seed 写入）
  - `ipab daemon`（完全忽略 `local` Swarm）
- **Seed 内容**：
  - 复用 `createSwarm`
    现有的 seed 逻辑：导入 4 个内置模板 CAR（`seedTemplateNames`）和内置 `ipab`
    Skill（`ipab/skills/global/ipab`）；
  - 不预置任何 App 注册；
  - 使用 `writeV7RootBundle(store, LOCAL_SWARM_URL, defaultSwarmMeta(), names)`
    写入标准 v7 UnixFS 根；
  - 计算 `valueCid({ root })`，先 retain 根 CID，再调用
    `state.initLocalSwarmHead(...)`。若并发进程已率先初始化，则使用已落库的记录并清理本次多余 hold。

### 2.5 读写与搜索路径（[apps/cli/src/swarm.ts](../apps/cli/src/swarm.ts)）

1. **HEAD 读取（`localHeader` / `swarmHeader`）**：
   - 当 `isLocalSwarm(configUrl)` 时，直接走本地分支：
     - 调用 `ensureLocalSwarm(context)` 获取当前 `head`（`{ root, cid }`）；
     - 直接从 `context.store` 调用
       `readHeaderSnapshot(context.store, head.root, LOCAL_SWARM_URL)`；
     - 构造合成的本地 `Organization` 元数据（`v: 3`, `name: "Local"`,
       `description: "Built-in single-machine Swarm"`, 无远端依赖）和
       `SwarmHeader`（`source: "cache"`，与现有类型兼容）；
     - 刷新本机订阅该 Swarm 的 `content_pins`（`refreshNamePins`）；
     - **不调用**
       `approvedMembership`、`fetchConfig`、`lazyPrivateSource`、`ensureDaemon`、`contextIdentity`。

2. **HEAD 写入（`pointer` / `writeNamesHead`）**：
   - `pointer(context, LOCAL_SWARM_URL)` 返回本地 `BoundHead`：
     - `read()`：调 `ensureLocalSwarm` 并返回 `{ root, cid }`；
     - `write(root, expectedCid, _key)`：在本地 Store 中 retain 新根 -> 执行
       `state.compareAndSwapLocalSwarmHead(expectedCid, ...)` -> 若 CAS 返回
       `false`，抛出 `new ScopeApiError(412, "cas_conflict", ...)`
       以复用现有重试循环 -> 若成功，更新 hold 为仅保留新根；
     - `writeWithReceipt()`：直接抛出不支持错误（本地写永远直写，无需 Pivot
       receipt）。
   - `writeNamesHead(context, url, head, root, cid)` 在 `isLocalSwarm(url)`
     时直接调用 `head.write(root, cid, uniqueId())`，跳过 Pivot receipt、Kubo
     `provideContent` 和 `confirmPublication`。

3. **搜索（`searchNames`）**：
   - 对 `LOCAL_SWARM_URL`：
     - 不走 `searchV7ViaPivot`；
     - 先读取当前 `head.root`（`headCid`），若
       `state.searchIndexState(LOCAL_SWARM_URL)?.headCid !== headCid`，直接调用现有
       `indexV7UnixfsSwarm(state, context.store, LOCAL_SWARM_URL, headCid, { skipRootFiles: v7RootSkipFiles(header.snapshot) })`
       增量更新本地 SQLite 索引；
     - 再调用 `queryLocalSearchIndex(state, LOCAL_SWARM_URL, validated)`
       返回完全一致的 `SearchApiResponse`。
   - `ipab search QUERY --all`：使用 `state.allSwarms()`，自动包含 `local`
     Swarm。

4. **状态与成员查询**：
   - `inspectSwarmStatus(context, LOCAL_SWARM_URL, options)`：
     - 纯本地执行，无需 HOME identity、Kubo 或网络；
     - 返回 `mode: "local"`、名称 `"Local"`、描述、当前 `head`（`root` /
       `valueCid`）、`configUrl: LOCAL_SWARM_URL`、以及本地已有内容统计；`--local`
       也不尝试读取 Kubo 节点或成员凭证。
   - `swarmMembers(context, LOCAL_SWARM_URL)`：
     - 纯本地返回，标识
       `mode: "local"`，成员仅为本机单用户（无公钥/PeerID 强制要求，不触发 HOME 身份生成）。

5. **显式拒绝的命令**：
   - 统一 helper `rejectLocalSwarm(url, action)`，对以下操作返回明确错误（说明
     `local` 是内置单机 Swarm，不支持该操作）：
     - `swarm update`
     - `swarm request`
     - `swarm export`
     - `swarm approve`
     - `swarm exclude`
     - `swarm resume`
     - `swarm profile`
     - `swarm networking`
     - `swarm remove`（已在 `State.removeSwarm` 层拦截）
     - `grantPivotAuthority` / `handlePivotReceiptRequest` /
       `syncPivotPublications`

### 2.6 CLI 表现（[apps/cli/src/cli.ts](../apps/cli/src/cli.ts)）

- **`swarm list`**：
  - 始终包含 `local`（放在列表首位）；
  - 文本输出明确标注内置单机标识（如 `local` 类型列或 `[local]`
    标记），并与当前默认标记（`*`）配合展示；
  - `--json` 输出每项包含 `local: boolean`（`local` 项为 `true`，远端项为
    `false`）。
- **`swarm status` / `swarm members`**：
  - 文本与 JSON 输出适配 `local` 模式，不打印无意义的 `ownerFingerprint` /
    `peerId` / `Pivot` 报错提示。
- **帮助文案与错误提示**：
  - 更新 `cli.ts` 帮助文本及 README / docs，说明 `local`
    Swarm 开箱即用且默认为当前 Swarm。

## 3. 涉及文件清单

- `apps/cli/src/config.ts`：`LOCAL_SWARM_ALIAS`、`LOCAL_SWARM_URL`、`isLocalSwarm()`、`isReservedLocalHost()`、`defaults["swarm.default"]`。
- `apps/cli/src/state.ts`：`local_swarm`
  表、CAS/初始化方法、`allSwarms()`、保留别名与 URL 保护、`resolveSwarm`/`registeredSwarm`/`useSwarm`/`removeSwarm`。
- `apps/cli/src/swarm.ts`：懒初始化 `ensureLocalSwarm`、本地
  `localHeader`/`swarmHeader`/`pointer`/`writeNamesHead`、`searchNames`
  本地索引路径、`inspectSwarmStatus`/`swarmMembers`
  本地路径、不适用命令拦截、`swarmDaemon` 跳过 `local`。
- `apps/cli/src/cli.ts`：`swarm list` 特殊显示、`search --all` 包含
  `local`、`swarm status`/`swarm members` 渲染适配、帮助文本更新。
- `apps/cli/test/*`：补充完整单元与集成测试，并调整假设 `swarm.default === null`
  的存量测试。
- 文档更新：`README.md`、`apps/cli/README.md`、`docs/onboarding.md`（按需更新相关段落）。

## 4. 测试与验证计划

1. **全新环境开箱即用（无 HOME 身份、无 Kubo、无网络、无 pointers 配置）**：
   - `ipab swarm list` 显示 `local` 且标记为默认和本地内置；
   - `ipab templates list` 自动懒初始化并列出 4 个内置模板；
   - `ipab skills list` 列出内置 `ipab/skills/global/ipab`；
   - `ipab publish` / `ipab get ipab:///...` / `ipab unpublish` 完整闭环；
   - `ipab fs ls` / `ipab fs stat` / `ipab fs set` /
     `ipab fs rm`（含根元数据保护与空父目录自动裁剪）在 `local`
     Swarm 下零网络请求直接通过 SQLite CAS 提交；
   - `ipab register set` / `ipab register list` / `ipab open` 完整闭环；
   - `ipab search QUERY` 与 `ipab search QUERY --all` 均能命中 `local`
     中的内容；
   - `ipab pin ipab://local/...` 订阅与跟随更新正常；
   - `ipab swarm status` 与 `ipab swarm members`
     正常输出且不生成 HOME 身份、不启动 daemon/Kubo。
2. **保护与边界**：
   - `swarm set local <url>`、`swarm set foo https://example.invalid/...`、`swarm remove local`、`swarm update`、`swarm request`、`swarm approve`、`swarm exclude`、`swarm resume`、`swarm profile`、`swarm networking`
     均明确报错拒绝；
   - 并发写 `local` Swarm 触发 CAS 冲突时正确重试，无静默覆盖；
   - `ipab doctor` 在全新目录下保持只读，不触发 `local_swarm` 初始化；
   - 切换到远端 Swarm（`swarm use work`）后，`ipab:///...` 指向
     `work`，不隐式 fallback 到 `local`；`swarm use local` 可切回；
   - `ipab daemon` 忽略 `local` Swarm。
3. **仓库标准门禁**：
   - 严格通过
     `pnpm --filter @ipab/cli typecheck`、`lint`、`format-check`、`test`、`test-coverage`
     以及根 `pnpm check`。

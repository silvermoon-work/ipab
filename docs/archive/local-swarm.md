# Built-in Local Swarm Technical Design

> **历史归档提示（0.3.0）**：本文档记录的是前代内置单机 Local Swarm 与旧版 TS
> 回环 Daemon 的设计实现，已被 0.3.0 **L0 `ipab-kernel` + 零 TCP L1 本地宿主壳**
> 取代。仅供历史溯源参考，**不代表当前 0.3.0 实现契约**。

## 当前 CLI 写入语义

`fs set PATH CID` 直接绑定已有 CID；互斥的 `fs set PATH --source SOURCE` 显式
准备本地路径、CAR 或来源 URI 并直接绑定目标 CID。覆盖已有路径须显式提供当前精确
CID 的 `--expect OLD_CID` 或 `--replace`（二者互斥，CAS 冲突返回退出码 3）。
准备、stage 和路径提交由一次受保护 Daemon 操作完成，durable ownership
接管后才释放临时归属。local HEAD owner 保护当前原生树及 App `source.cid`
真实依赖；内核不再自动包装或保留 Artifact `previous` 版本链。内容保留由 UnixFS
树与 GC Roots 统一保障；解除路径后可显式 `ipab store gc` 回收。
`fs rm` 不释放其他 owners 或 GC，不触及已有数据／远程协议／用户 daemon。

### 本机状态初始化与私有写入

Daemon 初始化失败时释放自身创建的 State／Store，保留调用方提供的资源并返回
原始初始化错误。无标记旧状态库仅通过有界只读检查 SQLite schema B-tree 与 WAL
识别；不为识别任意目录而打开 SQLite，也不绕过目录与文件权限验证。
Windows 原子私有文件写入先验证父目录的账号独占可继承 ACL，再继承创建文件，
并在提权管理员会话下仅将新建文件的 `BUILTIN\Administrators` 属主归正为当前用户
SID（不封闭继承 DACL）；验证失败不修复父目录或覆盖原文件。POSIX 保留逐文件权限保护。

## 1. 背景与目标

当前使用 IPAB 的核心能力（`fs set`、`fs rm`、`fs search`、`binding`、`open`、`template`、`skill`）无需先接入外部服务，开箱即用。

本方案引入**设备级全局唯一内置的 `local` Swarm**（一等公民单机 Swarm），目标：

- **开箱即用、零外部依赖**：无需外部服务、无需 Kubo、无需手动配置远端 daemon、无需 HOME
  Ed25519 身份（CLI 常规命令统一经同 `state-dir` 按需拉起的本机单实例 daemon
  回环 API 执行，不安装系统／登录自启；`--help`/`--version`、`doctor`、前台
  `daemon run`、`bundle assemble --no-import` 及纯本地 `.car` 的
  `bundle inspect` 不拉起后台
  daemon）。
- **完全复用 Swarm 协议与数据模型**：底层仍是标准 UnixFS 根树（`dag-pb`）和
  本机内容存储（历史 0.1/0.2 阶段使用 `@ipab/ipfs-store`，该 TypeScript 包现已
  退出主仓源码与交付，0.3.0 线改为由托管 L0 `ipab-kernel` / Rust `ipab-store`
  承担），上层命令语义与远端 Swarm 保持一致。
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
  - 不可创建第二个，不可删除（`swarm rm local` 显式拒绝）。
- **保留冲突拦截**：
  - `swarm join` / `swarm connect` / `registerSwarm` / `checkSwarmAlias`
    拒绝将别名 `local`
    分配给任何远端 Swarm。
  - `swarm join` / `swarm connect` / `registerSwarm` 拒绝注册 `LOCAL_SWARM_URL`
    或任意 `.invalid`
    域名作为远端 Swarm。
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
  - 用户执行 `ipab swarm connect ... --alias <alias>` 时，如果
    `config` 表中尚未显式保存
    `swarm.default`，可将其设为新注册的远端 Swarm（或通过
    `ipab swarm use <alias>` 切换）；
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
   - `head_cid`：当前 UnixFS 根 CID（`dag-pb`）。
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
  `fs ls/stat/cat/get/set/rm`、`fs search`、`binding`、`open`、`template`、`skill`、`swarm status`）。
- **禁止触发的场景**：
  - `ipab doctor`（严格只读，绝不创建数据库或写入 `local_swarm`）
  - `ipab swarm list`（即使尚未初始化，也直接列出内置 `local`
    项，不触发 seed 写入）
  - `ipab daemon run` / `start`（远端同步循环跳过 `local` Swarm）
- **Seed 内容**：
  - 复用 `createSwarm`
    现有的 seed 逻辑：导入 4 个内置模板 CAR（`seedTemplateNames`）和内置 `ipab`
    Skill（`ipab/skills/global/ipab`）；
  - 不预置任何 App 注册；
  - 使用 `writeSwarmRootBundle(store, defaultSwarmMeta(), LOCAL_SWARM_URL)`
    写入标准 UnixFS Swarm 根；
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
   - `ipab fs search QUERY --all-swarms`：使用 `state.allSwarms()`，自动包含
     `local` Swarm。

4. **状态与成员查询**：
   - `inspectSwarmStatus(context, LOCAL_SWARM_URL, options)`：
     - 纯本地执行，无需 HOME identity、Kubo 或网络；
     - 返回 `mode: "local"`、名称 `"Local"`、描述、当前 `head`（`root` /
       `valueCid`）、`configUrl: LOCAL_SWARM_URL`、Meta 摘要以及本地已有内容统计。
   - `swarmMembers(context, LOCAL_SWARM_URL)`（`ipab swarm member list`）：
     - 纯本地返回，标识
       `mode: "local"`，成员仅为本机单用户（无公钥/PeerID 强制要求，不触发 HOME 身份生成）。

5. **显式拒绝的命令**：
   - 统一 helper `rejectLocalSwarm(url, action)`，对不适用于单机 `local`
     Swarm 的操作返回明确错误：
     - `ipab profile show --swarm local` /
       `ipab profile set --swarm local`（单机
       `local` 直接使用账号级 `ipab profile show` / `ipab profile set`）
     - `ipab swarm rm local`（已在 `State.removeSwarm` 层拦截）
     - Hub 远程管理操作（`swarm member set/rm`、`swarm request *`、`swarm authority update`）

### 2.6 CLI 表现（[apps/cli/src/cli.ts](../apps/cli/src/cli.ts)）

- **`swarm list`**：
  - 始终包含 `local`（放在列表首位）；
  - 文本输出明确标注内置单机标识（如 `local` 类型列或 `[local]`
    标记），并与当前默认标记（`*`）配合展示；
  - `--json` 输出每项包含 `local: boolean`（`local` 项为 `true`，远端项为
    `false`）。
- **`swarm status` / `swarm member list`**：
  - 文本与 JSON 输出适配 `local` 模式。
- **帮助文案与错误提示**：
  - 更新 `cli.ts` / `cli-spec.ts` 帮助文本及 README / docs，说明 `local`
    Swarm 开箱即用且默认为当前 Swarm。

## 3. 涉及文件清单

- `apps/cli/src/config.ts`：`LOCAL_SWARM_ALIAS`、`LOCAL_SWARM_URL`、`isLocalSwarm()`、`isReservedLocalHost()`、`defaults["swarm.default"]`。
- `apps/cli/src/state.ts`：`local_swarm`
  表、CAS/初始化方法、`allSwarms()`、保留别名与 URL 保护、`resolveSwarm`/`registeredSwarm`/`useSwarm`/`removeSwarm`。
- `apps/cli/src/swarm.ts`：懒初始化 `ensureLocalSwarm`、本地
  `localHeader`/`swarmHeader`/`pointer`/`writeNamesHead`、`searchNames`
  本地索引路径、`inspectSwarmStatus`/`swarmMembers`
  本地路径、不适用命令拦截、`swarmDaemon` 跳过 `local`。
- `apps/cli/src/cli.ts` / `apps/cli/src/cli-spec.ts`：`swarm list`
  特殊显示、`fs search --all-swarms` 包含
  `local`、`swarm status`/`swarm member list` 渲染适配、帮助文本更新。
- `apps/cli/test/*`：补充完整单元与集成测试，并调整假设 `swarm.default === null`
  的存量测试。
- 文档更新：`README.md`、`apps/cli/README.md`、`docs/self-hosted-hub.md`（按需更新相关段落）。

## 4. 测试与验证计划

1. **全新环境开箱即用（无 HOME 身份、无 Kubo、无网络）**：
   - `ipab swarm list` 显示 `local` 且标记为默认和本地内置；
   - `ipab template list` 自动懒初始化并列出内置模板；
   - `ipab skill list` 列出内置 `ipab/skills/global/ipab`；
   - `ipab fs set` / `ipab fs get ipab:///...` / `ipab fs rm` 完整闭环；
   - `ipab fs ls` / `ipab fs stat` / `ipab fs set` /
     `ipab fs rm`（含根元数据保护与空父目录自动裁剪）在 `local`
     Swarm 下零网络请求直接通过 SQLite CAS 提交；
   - `ipab binding set` / `ipab binding list` / `ipab open` 完整闭环；
   - `ipab fs search QUERY` 与 `ipab fs search QUERY --all-swarms` 均能命中
     `local`
     中的内容；
   - `ipab swarm status` 与 `ipab swarm member list`
     正常输出且不生成 HOME 身份、不启动外部服务。
2. **保护与边界**：
   - `swarm rm local`、`profile show|set --swarm local` 以及 Hub 管理子命令对
     `local`
     均明确报错拒绝；
   - 并发写 `local` Swarm 触发 CAS 冲突时正确重试，无静默覆盖；
   - `ipab doctor` 在全新目录下保持只读，不触发 `local_swarm` 初始化；
   - 切换到远端 Swarm（`swarm use work`）后，`ipab:///...` 指向
     `work`，不隐式 fallback 到 `local`；`swarm use local` 可切回；
   - 远端同步循环忽略 `local` Swarm。
3. **仓库标准门禁**：
   - 严格通过
     `pnpm --filter @ipab/cli typecheck`、`lint`、`format-check`、`test`、`test-coverage`
     以及根 `pnpm check`。

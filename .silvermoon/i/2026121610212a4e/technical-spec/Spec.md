# 核心设计：Windows ACL 预检提速、多目录 Bundle 启动优化与嵌入超时契约修复

> Idea：`2026121610212a4e`（alias：`windows-acl-startup-embed-timeout`）。
> 上游：`research-scope`（`80678819705b5a55fe949a8b6e9140e59d594795`）。
> 配套补充设计见 [Supplemental.md](./Supplemental.md)（回应 Q6–Q7）。

## 用户关注的问题（调研结果）

### Q1：Windows 状态存储与受保护文件 ACL 校验/保护如何消除高频拉起 `powershell.exe` 带来的数秒级开销，同时完整保持既有安全不变量？

#### 1. 现状剖析与备选方案比选

在当前实现中，Windows 端每触发一次状态目录或受保护文件 ACL 检查/修复，均重新拉起一次独立的
`powershell.exe` 进程（`.NET CLR` + PowerShell Host 冷启动约
`400–597 ms`；若修复既有目录 ACL 还会经 `Add-Type -TypeDefinition` 现场调用
`csc.exe` 编译 C#，叠加二次递归校验达 `1,386 ms`）。在隔离 `--state-dir`
冷启动（`ensureDaemon` → `daemon run` → `new State` → `serveDaemon` →
`SessionRegistry.persist`）路径上，连续触发 5–8 次 `powershell.exe`
启动，仅此项即消耗 `2.5s–4.5s`。

对三种备选方案在本机 Windows（Node `v26.13.1`）做了实测与安全等价性比选：

| 方案                                                                                          | 单次实测耗时                                                                                                      | 安全等价性评估                                                                                                                                                                                                                                                                     | 结论     |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| A. 替换为 `icacls.exe` + `whoami.exe`                                                         | `whoami` `63 ms`，`icacls /save` `45–56 ms`                                                                       | **不满足**：(1) `icacls /save` 仅输出 DACL（`D:...`），不含 Owner（`O:...`），无法验证 `GetOwner === currentUserSid`；(2) `icacls /inheritance:r /grant:r` 经 `SetNamedSecurityInfo` 会向既有子文件传播可继承 ACE，违反 `state-storage.test.ts` 中「不改动既有子文件权限」的不变量 | **否决** |
| B. 引入 `node-gyp` 原生 C++ Addon                                                             | `< 1 ms`                                                                                                          | 满足，但 `@ipab/bundle` 与 `@ipab/cli` 为纯 ESM/TS 交付包，引入原生编译工具链/多平台预编译二进制会显著破坏交付与跨平台安装模型                                                                                                                                                     | **否决** |
| C. **无模块持久化 PowerShell ACL Worker + 单趟校验复用子目录缓存 + `daemon.ts` 继承路径修正** | Worker 懒启动 `452 ms`（每进程至多一次），首次请求 `42–60 ms`，后续请求 **`0.66–0.78 ms`**（缓存命中 **`0 ms`**） | **100% 等价**：完全沿用 `.NET System.Security.AccessControl`、`WindowsIdentity.GetCurrent().User`、`RawSecurityDescriptor` 与非传播 `SetKernelObjectSecurity` 语义，零原生依赖                                                                                                     | **采用** |

#### 2. 方案设计（三层协同，零安全降级）

1. **`packages/bundle/src/pointer/protected-files.ts` 引入无模块持久化 Windows
   ACL Worker**：
   - 将 `accessIO()` 中 `acl()` 与 `aclMany()` 的异步 Windows
     ACL 检查/保护改为通过进程内懒启动、串行排队的单个 `powershell.exe`
     持久化 Worker 执行（参数保持
     `["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", <base64>]`
     与 `windowsHide: true`，并剥离 `PSModulePath`）。
   - **零模块加载协议**：摒弃会触发加载 `Microsoft.PowerShell.Utility`
     模块（增加 ~200ms）的 `ConvertFrom-Json`，改为单行制表符分隔 + UTF-8
     Base64 路径帧：
     - 请求：`protect\t<b64Path>` 或
       `check\t<0|1 inherit>\t<b64Path1>[\t<b64Path2>...]`
     - 响应：`OK` 或 `ERR\t<b64ErrorMessage>`
     - 路径全程仅作为 Base64 数据传递，绝不拼接至 PowerShell 代码，免疫引号、方括号、空格、换行与任意 Unicode。
   - **安全语义 100% 保持不变**：Owner
     SID 核对、DACL 仅允许当前用户 SID、目录继承检查（`FullControl` +
     `InheritanceFlags === 3` +
     `PropagationFlags === 0`）、受保护继承（`SetAccessRuleProtection($true, $false)`）、fail-closed 抛错均与既有逻辑逐条等价。
   - **不阻塞进程退出**：Worker 启动后维护空闲定时器（`15_000 ms`，已
     `.unref()`）；无在途请求时对子进程及 stdio 管道执行
     `.unref()`，有在途请求时
     `.ref()`，保证短生命周期 CLI 命令完成即退出，绝不挂起。Worker 异常退出或管道断开时，当前在途请求 fail-closed 拒绝并清空槽位，下次调用按需重建。
2. **`apps/cli/src/state-storage-windows.ts` 与 `apps/cli/src/state-storage.ts`
   单趟校验同步预热受管子目录缓存**：
   - 保持 `openStateStorage()` 既有快路径（已存在 `.ipab-state-v1` 与
     `state.sqlite` 时直接返回，`0 ms`、零 `powershell.exe`）。
   - 保持
     `windowsStateAccess(root, entries, action, managed, onVerifiedPrivateDirs?)`
     前 4 个参数与 `boolean`
     返回值完全向后兼容（保障全部既有单测 Mock 零破坏）。
   - 在 `windowsStateAccess`
     单次 PowerShell 校验中，对已存在的受管子目录（`swarm-daemon`、`runtime`、`logs`）一并只读核验是否满足「属于当前用户 + 仅当前用户
     `FullControl` 且具备
     `ContainerInherit,ObjectInherit`（`InheritanceFlags === 3`,
     `PropagationFlags === 0`）+ 无多余 Allow
     ACE」（注意：仅用于判断是否可安全写入进程内缓存，不改变 `state-storage.ts`
     对 `swarm-daemon`
     等目录的原有修复/拒绝边界），将通过核验的子目录名随 stdout 结构化行返回给
     `onVerifiedPrivateDirs`。
   - `state-storage.ts` 在 `windowsStateAccess` 成功返回后，除调用
     `recordVerifiedPrivateDirectorySync(directory)` 外，还对
     `onVerifiedPrivateDirs` 报告的受管子目录逐一调用
     `recordVerifiedPrivateDirectorySync(join(directory, sub))`。
   - 效果：`daemon run` 启动阶段 `new State(stateDir)` 完成
     `prepareStateStorage` 后，`swarm-daemon` 已凭 `dev:ino:birthtimeMs`
     身份安全入缓存，随后的 `serveDaemon` 写入 `endpoint.json` 与
     `SessionRegistry.persist()` 写入 `sessions.json` 全部直接命中
     `private-parent-cache`（`0 ms`），彻底消除二次拉起 `powershell.exe`。
3. **`apps/cli/src/daemon.ts` 修正 `daemon.log` 继承标记**：
   - `ensureDaemon()` 在 `privateDirectory(resolvedStateDir, "swarm-daemon")`
     之后创建 `daemon.log`（第 940 行），当前调用 `await secureNew(logfile)`
     未传 `{ inherit: true }`，导致额外拉起一次
     `protectAccountOnly(logfile)`（`~400 ms`）。
   - 改为 `await secureNew(logfile, false, { inherit: true })`（`secureNew`
     内部会经 `inheritingParent(directory)` 校验父目录 `swarm-daemon`
     为可继承 account-only 目录，缓存命中时 `0 ms`，未命中时走持久化 Worker
     `< 1 ms`）。

---

### Q2：`validatedBundle` 与 `loadApp` 移除逐块 `owner.retain` 的安全性证明与重复校验消除

#### 1. 现状 O(N²) 根因与本机实测数据

`apps/cli/src/space.ts:71-90` 当前逻辑：

1. 先以 `shallow: true` 调用 `openBundle` 判定是否为 v7 Swarm 根；
2. 若非 Swarm 根，调用 `await owner.retain([root], signal)` 递归保留整棵 DAG；
3. 随后调用 `openBundle(cid, { resolveCid })`，却在 `resolveCid`
   回调内对被访问的**每一个子块 `key`** 再次执行
   `await owner.retain([key.toV1().toString()], options.signal)`。

每次 `owner.retain([key])` 均会：(a) 经 `retentionPort().prepare(key)` 对 `key`
的整个子树重新遍历与 SHA-256 校验（导致对多级目录树退化为
**O(N²)**）；(b) 对启用了 `PRAGMA synchronous=FULL` 的 `state.sqlite` 与
`retention.sqlite` 执行同步落盘 fsync。

本机 Windows 实测对比（仅移除 `resolveCid` 中的逐块 `owner.retain`，保留
`await owner.retain([root], signal)`）：

| 测试 Bundle 规模                             | 总块数 | 现状 `validatedBundle` | `owner.roots` 条数 | 仅根保留 + `openBundle` |    加速比 |
| -------------------------------------------- | -----: | ---------------------: | -----------------: | ----------------------: | --------: |
| 24 目录 / 42 文件（1 KB）                    |     75 |             `1,028 ms` |                 74 |                `124 ms` |  **8.3×** |
| 46 目录 / 140 文件（1 KB）                   |    199 |             `3,667 ms` |                198 |                `323 ms` | **11.4×** |
| 46 目录 / 140 文件 / 12.7 MB（含大文件分片） |    219 |         **`4,883 ms`** |                218 |            **`597 ms`** |  **8.2×** |

#### 2. 安全性与完整性严格证明（回应 Review 重点 1）

逐项核验 `packages/bundle/src/bundle.ts`（`openBundle`）与
`packages/ipfs-store`（`Retention`）源码：

1. **`openBundle` 访问的每一个 CID 均严格属于 `root` 的传递 IPLD 后代**：
   - `packages/bundle/src/bundle.ts` 中 `options.resolveCid`
     仅有两处调用点：第 287 行（`operation()` 内部的
     `source.block.get`）与第 190 行（`reader()` 内部的 `openContent`）。
   - `operation()` 仅将 `source` 传入
     `prepareContent(source, cid.toString(), access)`（第 413 行）与
     `openContent(source, "${cid}/${path}", access)`（第 331 行）；两者均以
     `root`（`cid`）为唯一起点，仅沿 `@ipld/dag-pb` 的 `Links` 与
     `@ipld/dag-cbor` 原生 CID 链接向下遍历。
   - `.bundle.yaml`、`manifest.type`、`manifest.entry`、`manifest.preview`、thumbnail 与 snapshots 均受
     `safePath` 约束为 Bundle 根内相对路径；`encodeSchema` 仅在内存中对
     `.bundle-type.yaml` 编码计算 Schema CID，绝不向 `resolveCid`
     传入任何外部 CID。
   - 因此，**不存在任何跨 `root` DAG 外部引用的边界情形**：集合
     `{ key | openBundle(root) calls resolveCid(key) }` 严格满足
     `⊆ Closure_IPLD(root)`。
2. **`await owner.retain([root], signal)` 已 100% 覆盖 `Closure_IPLD(root)` 与
   `AbortSignal`**：
   - `Ownership.retain([root], signal)` →
     `store.retain(owner, [root], { signal })` →
     `retentionPort().prepare(root, signal)` →
     `prepareContent(backend, root, { signal })`：遍历并校验
     `Closure_IPLD(root)`
     内全部块的本地可达性与 SHA-256 完整性，且在每块读取与协调等待中响应
     `signal` 取消。
   - `Retention` 将 `root` 登记在**递归** `owners` 表（非
     `direct_owners`）；GC 执行
     `localClosure`（`packages/ipfs-store/src/store.ts:471`）时从 `owners` 中的
     `root` 递归展开 `Closure_IPLD(root)`，保护所有后代块免受回收。
   - 因此，在 `await owner.retain([root], signal)`
     之后，`openBundle(cid, { resolveCid: (key, options) => store.block.get(key.toString(), options) })`
     的 retention 安全性、完整性校验与 `AbortSignal` 取消语义 **100% 无损**。
3. **防御性边界约束**：
   - 若未来 `openBundle`
     扩展出显式外部引用解析能力，该能力必须使用独立回调而非 UnixFS 树
     `resolveCid`；本变更同时在测试中显式断言 `owner.retain`
     仅被调用一次且参数为 `[root]`，以及持有 `root` 期间 GC 不得回收任何子块。

#### 3. 消除 `resolveScopedTarget` 与 `handleRunPrepare` 间的重复 `loadApp` 校验

- **现状冗余**：`embed_open`（`scoped-app`）路径下，`DaemonService.resolveScopedTarget()`（`apps/cli/src/daemon-api.ts:6618`）先执行
  `loadApp(appCid, store, run.owner, signal)`，随后 `spawnOpenTargetForEmbed()`
  → `handleRunPrepare()`（`apps/cli/src/daemon-api.ts:7196`）再次执行完整
  `loadApp(appCid, swarmCtx.store, owner, signal)`；每次 `openSession`
  打开同一 App 时也会重复整包验证与读取 `app.cjs`。
- **方案**：在 `DaemonService`
  内引入有界、不可变的已验证 App 元数据与源码缓存（`validatedAppCache`，按 canonical
  `appCid` 索引，上限 `16` 项且总字节数上限 `32 MiB`，按 LRU 淘汰）：
  - 命中缓存时，**必须先执行
    `await owner.retain([canonicalAppCid], signal)`**（确保当前新 run 真实持有该 App
    DAG 的 retention 所有权，且底层块仍存在于本地存储，否则 fail-closed）；
  - `owner.retain([canonicalAppCid], signal)`
    成功后，基于 CIDv1 的不可变性直接返回缓存的
    `{ path, source, supportedSchemas, capabilityDeclaration }`（返回 `source`
    只读视图，不暴露可变引用）；
  - 未命中时调用 `loadApp()` 校验并按容量上限写入缓存。
- **收益**：`embed_open` 与重复打开同一 App 时跳过整次重复 `loadApp` /
  `openBundle` 扫描，同时严格保有每次 run 独立的 retention 所有权与
  `AbortSignal` 取消语义。

---

### Q3：`ContextHandler`（`apps/cli/src/ipc.ts`）多目录 Bundle 遍历优化与 `@ipab/open-sdk` 边界

#### 1. 消除普通 Content Bundle 每次 `get` / `read` 的重复 `openBundle(shallow)` 与 `owner.retain`

- **现状**：`ContextHandler`（`apps/cli/src/ipc.ts:281`）仅将 v7 Swarm 根缓存到
  `this.shallowRoots`，对普通 Content Bundle 每次
  `get`（列目录 / 查文件元信息）与 `read`（打开文件流）均重新执行
  `openBundle(CID.parse(root), { shallow: true })` 与
  `owner.retain([root])`。对 46 目录 / 140 文件的 Bundle（`listBundleFiles()`
  55 次 `get` + 全量读文件 286 次
  `get`/`read`），累计产生 341 次冗余整包浅打开与 SQLite 查询。
- **设计**：
  - 在 `ContextHandler` 内新增三组按不可变 canonical CIDv1 索引的会话级缓存：
    - `private readonly retainedRoots = new Set<string>()`：已判定为非 Swarm
      Root 的普通根 CID；
    - `private readonly retainedCids = new Set<string>()`：已成功交由当前
      `this.owner.retain()` 保留的 CID；
    - `private readonly verifiedDirectoryRoots = new Set<string>()`：已验证为 UnixFS 目录的根 CID（消除
      `operation === "read"` 第 766 行在每次读文件前重复 `this.store.read(root)`
      核查是否为目录的开销）。
  - `retainIfNotShallowRoot(root, signal, retainCids)` 执行顺序：
    1. 若 `this.shallowRoots.has(root)` → 立即返回；
    2. 若 `!this.retainedRoots.has(root)` → 执行一次
       `openBundle(CID.parse(root), { signal, shallow: true, ... })`；若为 v7
       Swarm Root 则写入 `this.shallowRoots` 并返回；
    3. 计算 `missing = retainCids.filter((c) => !this.retainedCids.has(c))`；若
       `missing.length > 0`，调用
       `await this.owner.retain(missing, signal)`，成功后将 `missing` 全部写入
       `this.retainedCids`；
    4. 将 `root` 写入 `this.retainedRoots`。
  - **并发安全**：若同一 `root` 上并发触发多个 `get`/`read`，由于操作幂等，在
    `await` 完成后再写入 `Set`，失败绝不写入缓存（保持 fail-closed）。

#### 2. 优化目录 `get` 子条目读取吞吐

- **现状**：`ContextHandler.handle("get")`（`apps/cli/src/ipc.ts:396`）在目录分支中对每个
  `entry` 串行执行 `await this.store.read(entry.cid, { signal })`。
- **设计**：
  - 先从 `node.entries({ signal })`
    收集目录链接列表（保留原始顺序，同时继续以字节预算上限提前拦截超大目录）；
  - 使用**受控并发池（`DIRECTORY_ENTRY_READ_CONCURRENCY = 8`）**并发读取
    `this.store.read(entry.cid, { signal })` 并按原索引位置回填
    `DirEntry[]`（保证输出顺序确定性、不耗尽文件描述符、`signal`
    中止时立即停止派发新任务并抛出中止错误）；
  - 维持 `MAX_DIR_RESPONSE_BYTES`（1 MiB）响应上限检查不变。

#### 3. 与外部 `@ipab/open-sdk`（`silvermoon-work/ipab-sdk`）的接口边界

- 经核查已安装的 `@ipab/open-sdk`（`dist/host.js:23`），`listBundleFiles()`
  通过串行 DFS 调用标准 Layer 0 `context.get(cid, dirPath)`。
- 本 Idea 严守单仓边界，**不修改 `silvermoon-work/ipab-sdk` 源码，也不变更 Layer
  0 `get`/`read`
  协议签名**。完成上述内核侧三项优化后，55 目录串行 DFS 在 Windows 上可稳定收敛至
  `< 200 ms`，已完全不再构成启动瓶颈。后续如需进一步优化超大型 Bundle（数百目录），可另行建议
  `silvermoon-work/ipab-sdk` 在 `listBundleFiles()`
  中引入同层目录受控并发（零协议变更）。

---

### Q4：`openEmbed` 超时分层契约、独立错误码拆分与跨层兼容性（回应 Review 重点 2）

#### 1. 超时分层设计（彻底消除 8s vs 15s 倒挂，且 100% 兼容 `TC-E01`）

经核查前置 Idea `20261214012076fc`
设计规格，**`DEFAULT_EMBED_LIMITS_CONFIG.initHandshakeTimeoutMs = 8_000`
原意是浏览器侧 iframe `ui/initialize` 握手超时**，且已被
`TC-E01`（`apps/cli/test/daemon-embed-session.test.ts:737`
全字段精确断言）及外部
`@ipab/mcp-apps-sdk`（`DEFAULT_EMBED_LIMITS_CONFIG`）锁定为 8 个字段。

问题源于
`EmbedSessionManager.openEmbed()`（`apps/cli/src/daemon-embed-session.ts:1656`）将包含目标解析与冷启动派生子进程（`spawnOpenTargetForEmbed`，预算
`DEFAULT_STARTUP_TIMEOUT_MS = 15_000`）在内的整条服务端 `openReserved()`
链路都塞进了 `initHandshakeTimeoutMs`（`8_000 ms`）下。

**分层预算方案**：

1. **保持 `EmbedLimitsConfig` 与 `DEFAULT_EMBED_LIMITS_CONFIG`
   的 8 个字段和默认值完全不变**（`TC-E01` 与 `@ipab/mcp-apps-sdk` 零破坏）。
2. **扩展 `EmbedRegistryHost` 与 `EmbedSessionManager`
   以按操作类型分层计算服务端 `openEmbed` 超时预算**：
   - `EmbedRegistryHost` 新增可选只读方法
     `getStartupTimeoutMs?(): number`（`SessionRegistry` 实现为返回
     `this.startupTimeoutMs`，默认 `15_000 ms`）；
   - `EmbedSessionManager` 构造函数新增可选第 3 参数
     `options?: { readonly spawnOpenTimeoutMs?: number }`（向后兼容所有双参调用方）：
     - **`kind: "session"`（复用附着已有活跃会话，无子进程冷启动）**：预算 =
       `this.limits.initHandshakeTimeoutMs`（默认 `8_000 ms`）；
     - **`kind: "target"`（可能触发目标解析 + `ephemeral_spawn` 子进程冷启动 +
       MCP 发现 + `fetchViewHtml`）**：
       - 若显式传入 `options.spawnOpenTimeoutMs`（正整数校验）→ 直接采用该值；
       - 否则采用
         `Math.max(this.limits.initHandshakeTimeoutMs, (this.host.getStartupTimeoutMs?.() ?? DEFAULT_STARTUP_TIMEOUT_MS) + this.limits.initHandshakeTimeoutMs)`（默认
         `15_000 + 8_000 = 23_000 ms`；当 `SessionRegistry` 配置自定义
         `startupTimeoutMs` 如 `2_000 ms` 时自动联动为 `10_000 ms`）。
   - `DEFAULT_STARTUP_TIMEOUT_MS` 维持
     `15_000 ms`：配合 Q1–Q3 的根治性提速，Windows 冷启动与大型自闭环 Bundle 就绪时间将远低于
     `15_000 ms`，既确保充足余量，又保留对真正卡死 App 的及时止损能力。

#### 2. 错误码拆分：`EMBED_INIT_TIMEOUT` 与 `EMBED_REVOKED` 严格解耦

1. **新增错误码 `EMBED_INIT_TIMEOUT`**（加入
   `apps/cli/src/daemon-embed-session.ts` 的 `EmbedErrorCode` 联合类型）：
   - 语义：服务端 `openEmbed()`
     在预算时间内未能完成目标解析、子会话冷启动或视图就绪握手。
   - 错误实例：`new EmbedSessionError("EMBED_INIT_TIMEOUT", \`Embedding
     initialization timed out after \${String(timeoutMs)}ms.\`, { timeoutMs,
     kind: spec.kind })`。
   - JSON-RPC 映射：`mapErrorToJsonRpc()` 将 `EMBED_INIT_TIMEOUT` 映射为
     `-32000` 并携带
     `data: { errorCode: "EMBED_INIT_TIMEOUT", timeoutMs, kind }`（与
     `createEmbedKernelChannelHandler` 通道错误编码完全一致）。
2. **`openEmbed()` 内严格区分触发源与优先级**：
   - 使用显式状态 `let abortKind: "revoked" | "timeout" | null = null`：
     - 父 `scope` 中止、`authorized?.() === false`、或已注册附件被撤销 →
       `abortKind = "revoked"` → 抛出
       `EmbedSessionError("EMBED_REVOKED", "Embedding scope was revoked.")`；
     - 定时器触发（且此前未被撤销、且
       `scope?.aborted !== true && authorized?.() !== false`）→
       `abortKind = "timeout"` → 抛出 `EMBED_INIT_TIMEOUT`；
     - **优先级规则**：若在检查点同时满足吊销条件（例如父会话已关闭），**`EMBED_REVOKED`
       优先**，确保真实权限吊销绝不被误判为超时。
   - 既有所有真实吊销路径（父会话退出、通道关闭、附件解绑、`embedToken`
     过期/无效、HTTP `/ui/sessions/:id/embed*` 鉴权失败）100% 维持
     `EMBED_REVOKED`。
3. **跨层兼容性核验（回应 Review 重点 2）**：
   - **`apps/cli/src/daemon-browser-host.ts`**：其两处 `EMBED_REVOKED`
     均用于 HTTP Surface B 的 `embedToken`
     过期/解绑鉴权拒绝（403），语义属于真实吊销，保持不变。
   - **`@ipab/mcp-apps-sdk`（已安装实测核验
     `dist/embedded-session-host.js:17-41`）**：
     - `isTerminalEventErrorCode()` 仅将 `"EMBED_REVOKED"` 与
       `"EMBED_FORBIDDEN"` 视为终态吊销；因此返回 `"EMBED_INIT_TIMEOUT"`
       **不会**被既有 SDK 客户端误判为终态吊销；
     - 运行时 JS 透传任意 `error.code` 字符串无阻断；`silvermoon-work/ipab-sdk`
       中 TypeScript 类型联合 `EmbedErrorCode` 增补 `"EMBED_INIT_TIMEOUT"`
       记为非阻塞跨仓协作事项（见 [Supplemental.md](./Supplemental.md)）。
   - **既有 `TC-E01` 及全部现有单测**：`DEFAULT_EMBED_LIMITS_CONFIG`
     保持 8 字段精确一致，所有既有吊销测试继续断言
     `EMBED_REVOKED`，仅新增独立超时断言用例覆盖 `EMBED_INIT_TIMEOUT`。

#### 3. 超时/取消后的确定性清理与防泄漏设计

1. **全链路 `AbortSignal` 透传**：
   - 将 `pending.controller.signal` 同步透传至：
     - `callerAccess.resolveTarget(spec, pending.controller.signal)`（已透传）；
     - `this.host.resolveOpenTargetForEmbed(spec, pending.controller.signal)`（新增可选
       `signal` 参数）；
     - `this.host.spawnOpenTargetForEmbed(spec, preResolved, parentSessionId, pending.controller.signal)`（新增可选
       `signal` 参数）。
2. **`SessionRegistry.spawnOpenTargetForEmbed` 取消协作与防共享误杀**：
   - 若 `signal?.aborted` 在进入 `prepareRun`
     前已触发，立即抛出取消错误，绝不占用或泄漏 `reserveCapacitySlot()`；
   - `prepareRun` 接收 `signal`（超时/撤销立即中止 `prepareRun` 并触发
     `cleanupOnFailure`）；
   - 对于**非共享派生**（`spec.newSession === true` 或无其他等待方合并到同一
     `inFlightOpenByKey` 项），当 `signal` 在 `launchDaemonSession` 等待
     `managedApp.ready` / `ensureDownstreamConnected`
     期间中止时，立即终止正在启动的子进程并取消 run，释放容量槽位；
   - 对于**多父合并等待同一 `reuseKey`**
     的场景，若仅父 A 超时而父 B 仍在等待，不终止共享派生；若所有等待方均退出（`launch.refs === 0`），`openReserved()`
     的 `finally` 块在派生落定后确定性执行
     `closeSessionForEmbed(current.sessionId, "embed_parent_cleanup")`
     回收孤儿临时子会话；
   - 无论因超时还是吊销中止，`pending.release()` 在 `abort` 事件与 `finally`
     中幂等执行，确保父会话 `pending` 配额槽位零泄漏，立即允许后续合法
     `embed_open`。

---

### Q5：Windows 端到端性能与第三方 `session.embed` 回归验证方案（回应 Review 重点 3）

在后续 `test-scope` / `test-spec` / `implementation` 中分两层构建回归门禁：

1. **单元与集成自动化层（纳入日常 `pnpm check` / `test-ci`）**：
   - **Windows
     ACL 安全与性能**：覆盖持久化 Worker 的路径编码（含空格/引号/方括号/Unicode）、并发串行化、异常崩溃 fail-closed 与自动重建、空闲
     `unref` 不阻塞退出，以及 `state-storage` 单趟验证预热受管子目录缓存；
   - **`validatedBundle` / `loadApp` 与 `ContextHandler`**：断言
     `validatedBundle` 对多目录/多文件 Bundle 仅调用一次
     `owner.retain([root])`、GC 不回收任意子块、`AbortSignal` 即时中止；断言
     `ContextHandler` 对普通 Bundle 多次 `get`/`read`
     仅执行一次浅打开与保留，目录并发读取保序且严守 1 MiB 上限；
   - **`openEmbed` 分层超时与错误码**：验证 `kind: "session"` 使用
     `initHandshakeTimeoutMs`、`kind: "target"` 使用 `spawnOpenTimeoutMs`（默认
     `>= startupTimeoutMs + initHandshakeTimeoutMs`，不再被 8s 截断）；验证超时返回
     `EMBED_INIT_TIMEOUT`（含 `timeoutMs`/`kind` 详情、JSON-RPC `-32000`）而非
     `EMBED_REVOKED`，且确定性释放 `pending`
     配额槽位与回收孤儿临时子会话；验证真实父关闭/通道断开/权限失效仍返回
     `EMBED_REVOKED`。
2. **Windows 真实环境端到端性能与 `session.embed` 闭环回归**：
   - **大型自闭环 Content Bundle 启动回归**：动态构建含 40+ 目录、100+ 文件、~12
     MB 数据的单根自闭环 Content Bundle，在真实 `DaemonService` + 隔离
     `--state-dir` 上通过 `@ipab/open-sdk` Open App 打开，验证稳定在
     `DEFAULT_STARTUP_TIMEOUT_MS`（15s）内快速就绪（且记录本机实测毫秒数，预期
     `< 5s`），彻底不复现 15s 启动超时；
   - **第三方 `IPAB_SESSION_EMBED_ALLOWLIST` 嵌入闭环回归**：在隔离
     `--state-dir` Daemon 配置
     `IPAB_SESSION_EMBED_ALLOWLIST=<parentAppCid>`，启动第三方容器 Open
     App，端到端执行冷启动 `embed_open` → `embed_rpc`（含调用子 Editor `save`
     产出新版本并在 `events` 快照观测
     `retainedBundleCid`，回收子会话后父会话仍可读取）→
     `detach`；同时分别验证真实超时路径返回 `EMBED_INIT_TIMEOUT`（非
     `EMBED_REVOKED`）与真实吊销路径返回 `EMBED_REVOKED`。

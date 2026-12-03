# 调研范围：Swarm UnixFS 操作层与 `ipab fs` 命令

## 调研目标与已确认约束

围绕已接受的需求基线 [requirements/Spec.md](../requirements/Spec.md)（tree ID
`83ba3dfcad904044c4afa3826a33e95196cee0ed`），本阶段在进入 `technical-spec`
前，全面梳理仓库中与 State v7 UnixFS 树操作、旧版 v2–v6 快照兼容、根元数据保护、
浅 CAR 提供、Pivot Receipt、HEAD CAS 重试、本地 `local`
Swarm 以及 CLI 命令注册与
`--json` 输出相关的代码现状、耦合点与待定设计边界。

- **定位与依赖约束**：本 Idea 是 `commands-on-unixfs` 与
  `bundle-type-skill-association` 的前置基础，无外部前置依赖。
- **职责分层约束**：Swarm UnixFS 操作层仅负责路径校验与规范化、CID 链接读写删、
  空父目录裁剪、根元数据保护、浅 CAR 提供、Pivot Receipt 与 HEAD CAS 原子提交；
  **不耦合**具体业务 Bundle 类型校验（如 App / Template / Skill
  Schema）或 Artifact
  版本链包装。
- **范围边界约束**：
  - 不在本 Idea 中重构现有 `publish`、`register`、`templates`、`skills` 实现；
  - 不在本 Idea 中引入 `ipab/skills/global/` 与 `ipab/skills/types/` 目录拆分；
  - 不对已有旧版 Swarm（v2–v6）执行隐式数据迁移。

---

## 1. 涉及模块与关键符号清单

### 1.1 `apps/cli/src/unixfs-tree.ts`（底层纯 UnixFS DAG 原语）

已实现无副作用或仅写本地 `IpfsStore` 的 O(depth) 浅树操作，不感知 Swarm、HEAD 或
Pivot：

- `decodeUnixfsDirectory(bytes)` / `encodeUnixfsDirectory(links)`：编解码
  `dag-pb` + `ipfs-unixfs` directory 块，规范化为 CIDv1，并在编码时按
  `bytes.byteLength + sum(link.Tsize)` 计算目录 `Tsize`。
- `resolveUnixfsPath(store, rootCid, path)`：沿路径段逐层读取目录块，不触碰兄弟子
  树；任一段非目录或缺失返回 `undefined`。
- `listUnixfsDirectory(store, dirCid)`：读取单个目录块的直接子项
  `Map<string, CID>`，不拉取子块。
- `setUnixfsPath(store, rootCid, path, targetCid)`：单路径写入/覆盖，保留兄弟链接
  与 `Tsize`，自底向上重建并 `store.put` 祖先目录块，返回
  `{ newRootCid, createdDirCids }`（`createdDirCids`
  按根到叶父目录排序）。若任一
  祖先已存在且非目录块，抛 `HostError`。
- `deleteUnixfsPath(store, rootCid, path)`：单路径删除，自动向上裁剪空中间父目录
  （`i > 0 && level.links.size === 0`）且永不删除根 `/`，返回
  `{ newRootCid, createdDirCids, removedCid }`。
- `walkUnixfsNames(store, rootCid, options)`：有界尽力遍历（默认
  `maxDepth = 16`、
  `maxNodes = 2048`），支持
  `skipRootFiles`、`prefix`、`stopAtBundle`；遇到不可达
  子块时累加 `skippedSubtrees` 而不中断。

### 1.2 `apps/cli/src/swarm.ts`（Swarm 快照、HEAD CAS、Pivot Receipt 与分散的 v7 逻辑）

- **快照解析与版本判定**：
  - `readSnapshot(store, root, configUrl)`：若 `root` 为 `dag-pb` 则走
    `readV7Root`（`openBundle(canonical, { shallow: true })` +
    `isSwarmRootSchema` + `parseSwarmRootState`），返回带有
    `stateBundle.unixfsRoot = { version: 7, entryFile, typeFile }` 的
    `Snapshot`；
    否则走旧版 `readPublication` + `readState`（覆盖 v2–v4 `dag-cbor` 与 v5/v6
    State Bundle）。
  - `isV7Snapshot(snapshot)`、`v7RootSkipFiles(snapshot)`：当前
    `v7RootSkipFiles`
    返回 `Set([".bundle.yaml", root.typeFile, root.entryFile])`。
  - `resolveSnapshotName(store, snapshot, name)`、`listSubtreeNames(store, snapshot, prefix, flatOnly)`：
    封装 v7 与旧版 `snapshot.names` 的只读查询分支。
- **HEAD 缓存与刷新**：
  - `swarmHeader(context, configUrl, force, mode)`、`readSwarmHeader`、`cachedHeader`、
    `localHeader`、`lazyPrivateSource`：管理 HEAD 缓存（默认 TTL
    300s）、`--refresh` / `--no-refresh` 语义、以及 `local-first`
    模式下 v7 子目录块本地缺失时按需拉起私
    有 Kubo 源的逻辑（见 `resolveReference` 中的 `ensureLazyForV7`）。
- **Local Swarm 适配**：
  - `ensureLocalSwarm`、`readLocalSwarmHeader`、`localSwarmPointer`：内置
    `local` Swarm 原生使用 v7 UnixFS 根，通过 SQLite
    `state.compareAndSwapLocalSwarmHead`
    实现本地 HEAD CAS（冲突抛 `ScopeApiError(412, "cas_conflict")`），由
    `LOCAL_SWARM_HOLD_OWNER` 负责本地 `store.retain` /
    `reconcile`，跳过浅 CAR 上
    传与 Pivot Receipt。
- **分散的 v7 写入与提交路径**：
  - `prepareV7PathSet` / `prepareV7PathDelete`（L6799–6857）：调用
    `setUnixfsPath` / `deleteUnixfsPath`，非 `local` Swarm 调用
    `provideShallowContent` 并失效本地 header 缓存。
  - `writeNamesHead` / `requestPivotWriteReceipt` /
    `handlePivotReceiptRequest`：
    在 `state-pin-<sha256(url)>` 私有文件锁（`withPrivateLock`）内向已授权独立
    Pivot 节点请求签名写回执（单人自 Pivot 时返回 `null` 回退直接
    `head.write`），
    最终调用 `head.writeWithReceipt(receipt)` 或 `head.write`。
  - `publishContent`、`editSwarmAssociation`、`removeSwarmTemplate`、`unpublish`：
    四处各自重复实现 `attempt < 8` 的 HEAD CAS 重试循环、`412` 重试判断、以及
    `PIVOT_PIN_FAILED` / `HEAD_UNCONFIRMED` / `PIN_STALE` 错误包装。

### 1.3 `apps/cli/src/content-provider.ts` 与 `apps/cli/src/pivot-service.ts`

- `shallowContentCar(store, directBlocks, recursiveRoots, signal)`：仅打包
  `directBlocks` 单块（非递归）与 `recursiveRoots` 的完整 DAG 闭包，受
  `bundleLimits`（`depth`、`blocks`、`bytes`）约束。
- `provideShallowContent(store, options)`：
  1. 在本地 `IpfsStore` 对 `retainedDirect` 调用 `retainDirect` +
     `confirmDirectRetained`，对 `retainedRecursive` 调用 `retain` +
     `confirmRetained`；
  2. 向受管 Kubo `POST /api/v0/dag/import?pin-roots=false` 导入浅 CAR；
  3. 逐个调用 `/api/v0/pin/add?recursive=false`（目录块）与
     `/api/v0/pin/add?recursive=true`（内容根）。
- `pinPublication(store, roots, node, signal, fetcher)`（`pivot-service.ts`）：当
  `roots.length === 1` 且为 `dag-pb`（v7 根）时，Pivot 节点直接调用
  `pinAdd(node, roots[0], true, signal, 120_000, fetcher)` 递归 pin 新根（依赖
  Pivot 本地已持有的历史兄弟子树，仅从写入方 Kubo 拉取新增目录块与目标 DAG）。

### 1.4 路径规范与 CLI 入口

- `apps/cli/src/space-path.ts`（`relativePath`）、`apps/cli/src/name-reference.ts`
  （`formalName`、`parseNameReference`、`formatNameReference`）、
  `packages/bundle/src/swarm-state-contract.ts`（`swarmRootType`、`parseSwarmRootState`、
  `swarmStatePath`）。
- `apps/cli/src/cli.ts`：`commands`、`groups`、`commandHelp`、`parse()`（全局
  `--swarm`/`--json`、子命令
  `booleans`/`values`/`counts`、`validateRefreshOptions`）、
  `performCli()` 分发与 `emit(result, human)`、`runCli()` 统一错误退出码处理。
- `apps/cli/src/publish-source.ts`（`publicationSource`）与
  `apps/cli/src/get.ts`
  （`getBundle`）：现有本地源导入为 Bundle 与导出 Bundle 到本地目录的实现。
- `apps/cli/src/host-error.ts`：`HostError` 退出码约定（常规失败
  `1`、参数语法错误
  `2 / INVALID_ARGUMENT`、写冲突 `3 / EDIT_CONFLICT`）。

### 1.5 下层公共包

- `packages/bundle/src/bundle.ts`：`openBundle(..., { shallow: true })`
  支持只验证
  根块及 `.bundle.yaml` / `type` / `entry` 而不遍历整个目录树，是 v7 Root Bundle
  能够作为共享 UnixFS 根挂载任意子树的前提。
- `packages/ipfs-store/src/store.ts`：`block.get`、`put`、`read`（UnixFS 节点读取，
  区分 `file`/`raw`/`directory`）、`retain`/`retainDirect`、`confirmRetained`/
  `confirmDirectRetained`、`reconcile`/`reconcileDirect` 已完整支持浅保留与 GC
  标记。

---

## 2. 现有机制、缺口与约束梳理

1. **缺少多路径原子写／删原语**：
   `unixfs-tree.ts` 仅有单路径 `setUnixfsPath` 与
   `deleteUnixfsPath`。若在同一 HEAD
   CAS 中执行多路径更新（如同时写入多条路径，或混合写入与删除），逐次调用会在本地
   `store` 写入大量废弃中间目录块，且 `createdDirCids`
   难以准确剔除已被后续操作替换
   的中间块，缺少父子路径冲突与重复路径前置校验。
2. **根元数据保护仅停留在读侧过滤，写／删侧缺失防线**：
   `v7RootSkipFiles(snapshot)` 目前只用于 `walkUnixfsNames` 遍历过滤（如
   `inspectSwarmStatus`、`searchNames`、`dependencies`、`frozenPublicationClosure`）。
   `setUnixfsPath` 与 `deleteUnixfsPath` 本身不拦截
   `.bundle.yaml`、`root.typeFile`
   （通常 `.bundle-type.yaml`）和 `root.entryFile`，若直接开放给 FS 操作层或
   `ipab fs`，可能覆盖或删除 Swarm Root Bundle 结构导致整个 Swarm HEAD 失效。
3. **HEAD CAS 重试与 Pivot Receipt 流程分散且存在不一致**：
   - `publishContent`、`editSwarmAssociation`、`removeSwarmTemplate`、`unpublish`
     四
     处重复编写 8 次 CAS 重试与错误分类逻辑；
   - `unpublish`（`swarm.ts` L7161）直接调用 `head.write(...)` 而绕过了
     `writeNamesHead(...)`（即跳过了 `state-pin` 私有锁与 Pivot Receipt），与
     `removeSwarmTemplate` / `editSwarmAssociation` 行为不一致；
   - `prepareV7PathSet` 在 `local` Swarm 下不会调用
     `state.invalidateSwarmHeader`
     （`local`
     走 SQLite 直读故无缓存问题），但联网 Swarm 下每次 CAS 尝试均先上传
     浅 CAR 再写 HEAD，冲突重试时旧 `publication:<cid>` direct
     pin 的清理边界需明确。
4. **`walkUnixfsNames` 混杂了 Bundle 语义**：
   `walkUnixfsNames` 会自动识别目录内 `.bundle.yaml`
   并将其作为条目输出，同时跳过其
   内部 `.bundle.yaml`/`.bundle-type.yaml`
   且对 Bundle 内普通文件不再展开。该语义适
   合业务 Name 发现，但纯 FS 列举／遍历是否应保持纯 UnixFS 目录视图（仅按目录/文件/
   节点展示，或通过可选标记识别 Bundle）需要清晰划分。
5. **路径校验存在四套略有差异的规则**：
   - `unixfs-tree.ts` `splitPath`：仅禁空串、空段、`.`、`..`；
   - `space-path.ts` `relativePath`：禁 `\`、`%`、控制字符、`:*?"<>|`、尾部
     `.`/空
     格，上限 1024 字节；
   - `name-reference.ts` `formalName`：复用 `relativePath`，上限 256 且禁
     `builtin:`；
   - `swarm-state-contract.ts` `swarmStatePath`：上限 256（meta 路径 196）。
     FS 层必须统一路径规范（含根目录 `/` 表示、前导/尾随 `/`
     处理、跨平台安全字符集
     与长度上限）。
6. **非 Bundle 内容的依赖闭包与浅提供边界**：
   `publishContent` 通过 `dependencies(store, content)`
   要求目标是合法 Bundle（默认
   `allowNonBundle = false`），且会递归收集 `Artifact.previous` 与
   `App.source`。
   FS 层不耦合业务 Bundle 语义，写入的 `targetCid`
   可能是普通 UnixFS 文件、普通目录、
   raw 块、任意 Bundle 或已存在于 Swarm 中的 CID，因此 `recursiveRoots`
   只需提供该
   目标节点自身（及其 DAG 闭包，或当已存在/纯引用时可选择性校验本地可达性）。
7. **现有测试与文档基线**：
   - 单元测试：`apps/cli/test/unixfs-tree.test.ts`（浅 O(depth) 读写删与浅 CAR）、
     `apps/cli/test/local-swarm.test.ts`（`local` Swarm v7 读写与 CAS）、
     `apps/cli/test/swarm.test.ts`、`apps/cli/test/swarm-workflow.test.ts`、
     `apps/cli/test/swarm-workflow-catalog.test.ts`；
   - 文档：`docs/reference.md`、`docs/local-swarm.md`、`docs/design-overview.md`、
     `docs/swarm-explorer.md`。

---

## 3. 待在技术规格阶段明确的关键设计问题与边界

进入 `technical-spec` 前，需逐项明确以下核心设计决策：

### Q1. `ipab fs` 子命令集合、参数与根目录语法

- 具体子命令命名与职责划分：例如 `ipab fs ls [PATH]`、`ipab fs stat PATH`（或
  `resolve`）、`ipab fs put PATH SOURCE`（或 `set` /
  `link`）、`ipab fs rm PATH`、
  是否包含 `ipab fs cat` / `get` 等内容读取命令？
- 根目录表示法：是否同时接受省略路径、`/` 或 `.` 表示根目录？带前导 `/` 的路径
  （如 `/docs/a`）是否自动规范化为相对路径 `docs/a`，还是严格拒绝？
- 多路径原子提交的 CLI 暴露范围：多路径原子操作是仅作为内部 FS 操作层原语（供
  `commands-on-unixfs` 与 `bundle-type-skill-association` 调用），还是也在
  `ipab fs`
  中提供显式批量子命令（如 `ipab fs batch` 或重复参数）？

### Q2. 写入源（`SOURCE`）与节点类型边界

- `ipab fs`
  写入命令是否仅接受已有 CID（纯链接语义），还是同时支持本地文件／目录／
  CAR？
- 若支持本地文件／目录，是将其作为普通原始 UnixFS 文件／目录导入（不自动封装
  `.bundle.yaml` 与 Artifact 包装），还是复用
  `publicationSource`？明确“FS 层不耦合
  Bundle 校验与 Artifact 包装”在本地输入时的具体表现。
- 写入已有 CID 时，本地 `IpfsStore`
  若缺失该 CID 的块（例如仅传一个远端或悬空 CID），
  是强制要求本地可读并打包进浅 CAR，还是允许纯 CID 链接（需评估 `nodeTsize` 与
  Pivot `pinAdd(recursive=true)` 对不可达 CID 的失败风险）？

### Q3. 旧版 Swarm（v2–v6）的读取与写入兼容边界

- **写／删操作**：在 v2–v6 Swarm 上是否统一明确失败并提示需使用 v7
  Swarm（符合“不对
  旧版 Swarm 执行隐式数据迁移”的非目标）？
- **读／列举操作**：`fs ls` / `fs resolve`（及 FS 操作层读取 API）在 v2–v6
  Swarm 上
  是提供基于 `snapshot.names`
  的只读虚拟目录视图，还是明确返回不支持 v2–v6 的错误？
  需同步考虑下游 `commands-on-unixfs` 是否依赖 FS 层统一读取旧版 Swarm。

### Q4. 根元数据保护范围与冲突校验（`--expect`）语义

- 保护集合：除 `.bundle.yaml`、`root.typeFile`、`root.entryFile`（以及根 `/`
  本身不
  可删除/覆盖）外，是否还需禁止以这些保留名作为根下第一级目录前缀（如
  `.bundle.yaml/foo`）？
- 冲突校验语义：
  - 写入已有路径时，默认拒绝覆盖还是要求 `--expect OLD_CID`（或提供 `--force` /
    `--replace`）？
  - 删除路径时，是否要求 `--expect OLD_CID`（与 `templates remove` / `unpublish`
    一
    致），还是允许无 `--expect` 删除、传入 `--expect` 时做精确比对？
  - 多路径原子提交中，如何表达每条路径的期望前置条件（不存在 / 精确等于某 CID
    / 任
    意）并在不满足时整批中止、返回退出码 `3 / EDIT_CONFLICT`？

### Q5. 多路径原子操作语义与内存树构建策略

- 同一批次内的校验规则：如何处理重复路径、以及互为父子前缀的路径（例如同时写入
  `a`
  与 `a/b`，或同时删除 `a` 与写入 `a/b`）？
- 构建方式：采用“按需加载受影响路径祖先目录块到内存树 → 应用全部 set/delete 与空父
  目录裁剪 → 单次自底向上编码并 `store.put`
  最终目录块”，确保不产生冗余中间目录块、
  `createdDirCids` 严格精确、且不触碰未涉及的兄弟子树。
- 幂等／无变化（no-op）场景：当批量操作最终产生的新根 CID 与当前 `head.root`
  完全
  相同时，是否直接返回成功而跳过浅 CAR 上传、Pivot Receipt 与 HEAD CAS 写入？

### Q6. `ls` / `stat` 节点元信息与远端读取成本控制

- 单层 `ls` 仅需读取目标目录 1 个块即可获得直接子项的
  `name`、`cid`、`tsize`；若要
  区分每个子项是 `directory`、`file`、`raw` 还是
  `bundle`，需要额外读取每个子项的头
  块（O(N) 块读取）。
- 需明确 `ls`
  默认是否只做单块读取（仅返回名称、CID、size，或仅对本地已有块标注类型）
  还是按需探测子块类型，以及 `--recursive` 的深度/节点上限与 `truncated` /
  `skippedSubtrees` 在 `--json` 中的结构化字段设计。
- 根目录下 `ls`
  默认是否隐藏根元数据文件（`.bundle.yaml`、`typeFile`、`entryFile`）
  并提供 `--all` 显示？

### Q7. 浅 CAR 提供、Pivot Receipt、HEAD 缓存与错误处理一致性

- FS 操作层的统一提交器应全部经由 `writeNamesHead`（覆盖 `local`
  直写、单人自 Pivot
  直写、多节点 Pivot Receipt + `state-pin` 私有锁），不再出现类似 `unpublish`
  跳过
  Pivot Receipt 的分支；
- 提交成功后是否统一执行 `swarmHeader(context, configUrl, true)` 刷新缓存与订阅
  pin，并在刷新失败时按既有 `PIN_STALE` 语义报错；
- 明确 `--json` 输出的稳定字段契约（如 `swarm`、`headCid`、`previousHeadCid`、
  `path`、`cid`、`entries` 等）及所有失败场景下的退出码与错误码映射。

---

## 4. 调研结论交付标准

进入 `technical-spec`
并完成技术规格设计时，应对以下交付项给出明确、可测试的约定：

1. **Swarm
   UnixFS 操作层模块边界与 TypeScript 接口契约**：明确模块位置（如独立模块
   `apps/cli/src/swarm-fs.ts` 与 `apps/cli/src/unixfs-tree.ts`
   的分工）、单路径与多路
   径原子操作类型、期望前置条件（`expect`）、只读查询接口、以及与 `swarm.ts` 中
   `pointer` / `readSnapshot` / `writeNamesHead` / `swarmHeader` 的协作方式；
2. **根元数据保护与路径规范化规则**：覆盖
   `/`、保留根文件名、字符集、长度上限与跨平
   台安全校验；
3. **旧版 v2–v6 快照与 `local`
   Swarm 的精确行为矩阵**（读、列举、写、删分别允许还是
   拒绝，以及精确错误提示）；
4. **`ipab fs` 完整 CLI 规格**：子命令列表、参数与选项（含全局
   `--swarm`、`--json`、
   `--refresh`/`--no-refresh`）、人类可读输出与 `--json` schema、退出码；
5. **测试策略映射**：明确 `unixfs-tree.test.ts`、新建 `swarm-fs`
   单元测试、`local` Swarm 集成测试、以及带 fake Pivot Receipt / HEAD CAS
   412 重试的测试切入点，并确认
   需同步更新的 `docs/` 文档清单。

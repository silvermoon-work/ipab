# 技术规格：Swarm UnixFS 操作层与 `ipab fs` 命令

## 1. 基线与已锁定设计决策

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)
- **前置调研**：[research-scope/Spec.md](../research-scope/Spec.md)
- **下游依赖衔接**：本规格的内部 API 同步覆盖后续两个依赖 Idea 的核心诉求：
  - `commands-on-unixfs`（`202612031208d54f`）：CAS 重试循环内的动态 planner 回调（支持
    `meta.*Path` 漂移检测）、幂等 no-op 早退、`recursiveRoots` 与
    `retainedRecursive`
    分离、按领域保留历史错误码与可选提交后刷新、旧版快照（v2–v6）领域写入兼容（不误拦旧版
    `ipab publish ipab`）、以及只读结果保留快照元数据供 Store retention 使用；
  - `bundle-type-skill-association`（`202612031208b041`）：同次 HEAD
    CAS 多路径原子 `set`／`delete` 组合提交与自动空父目录裁剪。
- **已确认设计决策**：
  1. **`ipab fs`
     最小完备子命令集**：`ipab fs ls [PATH]`、`ipab fs stat PATH`、`ipab fs set PATH CID [--expect OLD_CID | --replace]`、`ipab fs rm PATH [--expect OLD_CID]`，支持全局
     `--swarm`、`--json` 及读命令的 `--refresh | --no-refresh`。
  2. **纯 CID 链接语义**：`ipab fs set`
     仅接受已有规范 CID（不自动打包本地文件／目录），且要求目标 CID 块（联网 Swarm 下包含其 DAG 闭包）在本地
     `IpfsStore` 可用，缺失时明确报错。
  3. **多路径原子提交范围**：仅作为内部原语 API 暴露，本 Idea 不新增 CLI 批量语法。
  4. **旧版 Swarm（v2–v6）兼容策略**：`fs set`／`fs rm` 明确报错（仅支持 v7
     UnixFS 根，不隐式迁移）；`fs ls`／`fs stat` 基于 `snapshot.names`
     提供只读虚拟视图（复用 `listSubtreeNames`／`resolveSnapshotName`）。
  5. **根元数据保护**：v7 根下的保留元数据名（`.bundle.yaml`、`root.typeFile`、`root.entryFile`）禁止通过 FS 层写入、覆盖或删除，且禁止作为根下一级目录前缀；`fs ls`
     根目录默认隐藏这些文件，传 `--all` 时显示。
  6. **范围边界**：本 Idea 仅落地 `unixfs-tree.ts` 批量原语、独立模块
     `apps/cli/src/swarm-fs.ts` 与 `ipab fs` CLI 命令；**不修改**现有
     `publish`、`register`、`templates`、`skills` 的调用实现。

---

## 2. 分层架构与文件改动清单

### 2.1 三层职责划分

```text
apps/cli/src/cli.ts              ← CLI 入口：ipab fs ls|stat|set|rm 参数解析、人类可读与 --json 输出
        │
        ▼
apps/cli/src/swarm-fs.ts         ← Swarm UnixFS 操作层：路径规范化、根元数据保护、只读查询（含 v2–v6 虚拟视图）、
        │                          带 planner 回调的通用 HEAD CAS 事务提交原语、fs 高层 API
        ├────────────────────────┐
        ▼                        ▼
apps/cli/src/unixfs-tree.ts   apps/cli/src/swarm.ts + content-provider.ts
(纯 UnixFS DAG O(depth) 树)   (Swarm 快照、HEAD pointer、writeNamesHead、shallowContentCar/provideShallowContent)
```

- **Layer 0 — `apps/cli/src/unixfs-tree.ts`**：纯 `IpfsStore` UnixFS `dag-pb`
  树操作，无 Swarm、HEAD、Pivot 或业务 Bundle 概念。新增批量原子变换
  `applyUnixfsMutations` 与纯 FS 有界遍历 `walkUnixfsTree`。
- **Layer 1 — `apps/cli/src/swarm-fs.ts`**：独立 Swarm
  UnixFS 操作层，封装快照读取（`active`／`local-first`、`localHeader` +
  `lazyPrivateSource`、cache-miss 单次强制刷新）、v7 根元数据保护、旧版 v2–v6 虚拟只读投影、通用 CAS 事务提交器
  `commitSwarmPaths` 以及面向 `ipab fs` 的单路径便捷 API。
- **Layer 2 — `apps/cli/src/cli.ts`**：仅负责 `ipab fs` 命令注册、语法校验、调用
  `swarm-fs.ts`、格式化文本／`--json` 输出与统一退出码。

### 2.2 新增与修改文件清单

| 文件路径                                   | 变更类型 | 变更摘要                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/cli/src/unixfs-tree.ts`              | 修改     | 新增 `UnixfsMutation`、`ApplyUnixfsMutationsResult`、`applyUnixfsMutations`、`listUnixfsDirectoryLinks`、`WalkUnixfsTreeOptions`、`WalkUnixfsTreeResult`、`walkUnixfsTree`；保留现有 `setUnixfsPath`/`deleteUnixfsPath`/`walkUnixfsNames` 签名与语义不变。                                                                                                                                             |
| `apps/cli/src/swarm.ts`                    | 最小修改 | 仅导出内部已存在且供 `swarm-fs.ts` 复用的符号：`BoundHead`、`writeNamesHead`、`isV7Snapshot`、`v7RootSkipFiles`、`resolveSnapshotName`、`listSubtreeNames`、`localHeader`、`lazyPrivateSource`、`missingContent`、`prepareNamesPublication`、`invalidateSwarmHeader`（从 `withState` 封装）。**不修改** `publishContent`/`editSwarmAssociation`/`removeSwarmTemplate`/`unpublish`/`swarmSkills` 实现。 |
| `apps/cli/src/swarm-fs.ts`                 | 新增     | 独立 Swarm UnixFS 操作层模块：路径规范化与根元数据保护、快照读取与保留元数据返回、`readSwarmFsPath`/`statSwarmFsPath`/`listSwarmFsPath`、通用 CAS 事务原语 `commitSwarmPaths`、以及 `setSwarmFsPath`/`removeSwarmFsPath`。                                                                                                                                                                             |
| `apps/cli/src/cli.ts`                      | 修改     | 注册 `groups.fs`、`commands["fs ls"                                                                                                                                                                                                                                                                                                                                                                    | "fs stat" | "fs set" | "fs rm"]`、`commandHelp`、`parse()` 选项/位置参数校验、`performCli()` 分发与输出渲染。 |
| `apps/cli/test/unixfs-tree.test.ts`        | 修改     | 补充 `applyUnixfsMutations`（多路径混合 set/delete、冲突检测、空父目录裁剪、幂等 no-op、兄弟子树不读取）与 `walkUnixfsTree` 单测。                                                                                                                                                                                                                                                                     |
| `apps/cli/test/swarm-fs.test.ts`           | 新增     | 覆盖 `swarm-fs.ts`：`local` Swarm、联网 Swarm（mock Pivot Receipt + 412 CAS 重试）、根元数据保护、旧版 v2–v6 只读视图与写入拒绝、planner 漂移/幂等/`retainedRecursive` 分离。                                                                                                                                                                                                                          |
| `apps/cli/test/fs-cli.test.ts`             | 新增     | 覆盖 `ipab fs ls/stat/set/rm` CLI 语法、参数互斥、退出码（0/1/2/3）、文本与 `--json` 输出。                                                                                                                                                                                                                                                                                                            |
| `docs/reference.md`、`docs/local-swarm.md` | 修改     | 补充 `ipab fs` 命令参考、旧版 Swarm 边界说明与 `local` Swarm 示例。                                                                                                                                                                                                                                                                                                                                    |

> **循环依赖说明**：本 Idea 中依赖方向严格单向：`cli.ts → swarm-fs.ts → swarm.ts`（`swarm.ts`
> 不反向导入 `swarm-fs.ts`）。进入 Idea
> 2（`commands-on-unixfs`）将领域命令迁移至 `swarm-fs.ts` 时，只需将
> `BoundHead`/`writeNamesHead`/`readSnapshot`/`swarmHeader`
> 等底层传输原语下沉至内部模块（如
> `swarm-head.ts`）或由调用方注入，即可保持零循环依赖且不破坏 `swarm-fs.ts`
> 公开契约。

---

## 3. Layer 0：`apps/cli/src/unixfs-tree.ts` 批量原子树原语

### 3.1 核对后的现有符号基线

当前 `apps/cli/src/unixfs-tree.ts`（共 365 行）已导出：

- `decodeUnixfsDirectory(bytes: Uint8Array): DecodedUnixfsDirectory`（L14）
- `encodeUnixfsDirectory(links: Iterable<dagPb.PBLink>): Promise<{ cid: CID; bytes: Uint8Array; tsize: number }>`（L43）
- `resolveUnixfsPath(store: IpfsStore, rootCid: CID, path: string): Promise<CID | undefined>`（L89）
- `listUnixfsDirectory(store: IpfsStore, dirCid: CID): Promise<Map<string, CID>>`（L114）
- `setUnixfsPath(store: IpfsStore, rootCid: CID, path: string, targetCid: CID): Promise<{ newRootCid: CID; createdDirCids: string[] }>`（L131）
- `deleteUnixfsPath(store: IpfsStore, rootCid: CID, path: string): Promise<{ newRootCid: CID; createdDirCids: string[]; removedCid: CID }>`（L195）
- `walkUnixfsNames(store: IpfsStore, rootCid: CID, options?: WalkUnixfsNamesOptions): Promise<WalkUnixfsNamesResult>`（L277）

### 3.2 新增导出接口与函数

```ts
export type UnixfsMutation =
  { op: "set"; path: string; targetCid: CID } | { op: "delete"; path: string };

export interface ApplyUnixfsMutationsResult {
  /** 变换后的新根目录 CIDv1；若无实际变化则等于规范化后的 rootCid */
  newRootCid: CID;
  /** 新根 CID 是否与原 rootCid 不同 */
  changed: boolean;
  /** 本次实际新写入 store 的目录块 CIDv1 列表（前序：根优先，子目录按段字典序，已去重） */
  createdDirCids: string[];
  /** 每个 delete 操作被移除的原始目标 CIDv1（key 为操作 path） */
  removedCids: Map<string, CID>;
}

/**
 * 批量 O(affected depth) 原子树变换：在内存叠加树上一次性应用所有 set/delete
 * 与空父目录裁剪，仅对最终发生变化的目录块执行单次编码与 store.put。
 */
export async function applyUnixfsMutations(
  store: IpfsStore,
  rootCid: CID,
  mutations: readonly UnixfsMutation[],
): Promise<ApplyUnixfsMutationsResult>;

/**
 * 读取单个 UnixFS 目录块的直接子链接（含 Tsize），不拉取子块。
 */
export async function listUnixfsDirectoryLinks(
  store: IpfsStore,
  dirCid: CID,
): Promise<Map<string, { cid: CID; tsize: number | undefined }>>;

export interface WalkUnixfsTreeOptions {
  /** 根目录跳过的文件名（例如 v7 根元数据文件）；传空集合表示不过滤 */
  skipRootFiles?: ReadonlySet<string>;
  /** 输出 path 前缀（不含前导/尾随斜杠） */
  prefix?: string;
  /** 最大遍历深度（默认 16） */
  maxDepth?: number;
  /** 最大访问目录块数量（默认 2048） */
  maxNodes?: number;
}

export interface WalkUnixfsTreeEntry {
  path: string;
  name: string;
  cid: string;
  size: number | undefined;
  /** 仅基于已读头块判断；不可达子节点不降级伪造 */
  kind: "directory" | "file" | "raw" | "other";
}

export interface WalkUnixfsTreeResult {
  entries: WalkUnixfsTreeEntry[];
  truncated: boolean;
  skippedSubtrees: number;
}

/**
 * 纯 UnixFS 有界递归遍历：不因 `.bundle.yaml` 折叠或跳过目录内文件，
 * 供 `ipab fs ls --recursive` 使用；现有 `walkUnixfsNames` 保持不变。
 */
export async function walkUnixfsTree(
  store: IpfsStore,
  rootCid: CID,
  options?: WalkUnixfsTreeOptions,
): Promise<WalkUnixfsTreeResult>;
```

### 3.3 `applyUnixfsMutations` 核心不变量与算法

1. **空批次快路径**：若 `mutations.length === 0`，直接返回
   `{ newRootCid: rootCid.toV1(), changed: false, createdDirCids: [], removedCids: new Map() }`，不读不写
   `store`。
2. **前置路径校验与排序冲突检测（写入任何块之前全部完成）**：
   - 对每条 `mutation.path` 调用 `splitPath(mutation.path)` 得到
     `segments: string[]`；
   - 按**段数组字典序**（`compareSegments(a, b)`，逐段比较而非直接按整串比较，避免
     `a-b` 夹在 `a` 与 `a/b` 之间漏检）排序后线性扫描相邻项：
     - 若两项完全相同 → 抛
       `HostError("Duplicate UnixFS mutation path: <path>")`；
     - 若前一项是后一项的严格前缀（`a.length < b.length && a.every((s, i) => s === b[i])`），无论两者是
       `set`/`set`、`set`/`delete` 还是 `delete`/`delete` → 抛
       `HostError("Conflicting ancestor/descendant UnixFS mutation paths: <a> and <b>")`。
3. **目标块预解析**：
   - 对所有 `op === "set"`，提前将 `targetCid` 规范化为 `CIDv1` 并调用
     `nodeTsize(store, canonicalTarget)`；若本地 `store`
     缺失任一目标块，在修改任何目录块之前即失败。
4. **按需加载内存叠加树（绝不触碰无关兄弟子树）**：
   - 根节点初始加载 `rootCid.toV1()`（校验为合法 UnixFS directory），构造
     `MutableDirNode { originalCid?: CID; links: Map<string, dagPb.PBLink>; children: Map<string, MutableDirNode>; dirty: boolean }`；
   - 对每条 `set`：沿 `segments[0..k-2]`
     按需加载并缓存已存在的祖先目录块（任一祖先非 `dag-pb` 或非目录则抛
     `HostError("Cannot write path '<path>': ancestor '<prefix>' is not a directory.")`）；缺失的中间目录在内存中创建空
     `MutableDirNode`（`originalCid: undefined`）；在叶父节点设置
     `links.set(leaf, { Name: leaf, Hash: canonicalTarget, Tsize: targetTsize })`
     并标记沿途祖先 `dirty = true`；
   - 对每条 `delete`：沿 `segments[0..k-1]`
     按需加载并缓存祖先目录块，任一祖先非目录或叶链接缺失则抛
     `HostError("Path does not exist: <path>")`；记录
     `removedCids.set(path, link.Hash.toV1())`，从叶父节点删除 `leaf`
     并标记沿途祖先 `dirty = true`。
5. **单次自底向上编码与空父目录裁剪**：
   - 对内存树中 `dirty === true`
     的节点执行后序遍历（子节点按名称字典序稳定遍历）：
     - 若非根节点处理后 `node.links.size === 0`，向上返回
       `pruned = true`，父节点调用
       `parent.links.delete(childName)`；**根节点永不裁剪**（即便
       `root.links.size === 0` 也保留合法空目录块）；
     - 否则调用 `encodeUnixfsDirectory(node.links.values())`：
       - 若 `!node.originalCid || !encoded.cid.equals(node.originalCid)`，执行
         `await store.put(encoded.cid, encoded.bytes)`，并在当前节点记录新编码结果；
       - 若 `encoded.cid.equals(node.originalCid)`（例如覆盖了相同 CID 且
         `Tsize` 未变，或增删抵消回原状态），不调用 `store.put`，不计入
         `createdDirCids`；
   - 最终前序收集本次实际新写入的目录块至
     `createdDirCids`（根优先，按子路径字典序去重），保证不产生任何中间废弃目录块；
   - `changed = !finalRootCid.equals(rootCid.toV1())`；当 `changed === false` 时
     `createdDirCids` 必为空数组。
6. **既有原语兼容性**：`setUnixfsPath` 与 `deleteUnixfsPath`
   保持现有函数签名、错误文案与返回类型完全不变（内部可委托
   `applyUnixfsMutations` 或维持等价实现）。

---

## 4. Layer 1：`apps/cli/src/swarm-fs.ts` 精确 TypeScript 契约

### 4.1 路径规范化与根元数据保护

```ts
export interface NormalizedFsPath {
  /** 规范化相对路径；根目录为 "" */
  path: string;
  /** 路径段数组；根目录为 [] */
  segments: string[];
  /** 是否为根目录 "/" */
  isRoot: boolean;
}

/**
 * 规范化用户或上层传入的 FS 路径：
 * - 允许 "/"、"." 或空串（仅当 allowRoot: true 时，如 ls / stat）；
 * - 剥离至多一个前导 "/"（如 "/docs/a" -> "docs/a"）；
 * - 若 allowTrailingSlash 为 true（如 ls / stat），剥离至多一个尾随 "/"；
 * - 拒绝连续斜杠 "//"、反斜杠 "\"、"%"、控制字符、':*?"<>|'、"."/".." 段、段尾 "." 或空格、以及 >1024 字符；
 * - 语法非法时抛出 HostError(message, 2, "INVALID_ARGUMENT", "arguments") 或 PATH_INVALID。
 */
export function normalizeSwarmFsPath(
  input: string | undefined,
  options?: { allowRoot?: boolean; allowTrailingSlash?: boolean },
): NormalizedFsPath;

/**
 * 返回 v7 快照根下受保护的元数据文件名集合：
 * Set([".bundle.yaml", root.typeFile, root.entryFile])。
 * 非 v7 快照返回空集合。
 */
export function protectedRootNames(snapshot: Snapshot): ReadonlySet<string>;

/**
 * 校验路径在 v7 快照下是否触碰受保护根元数据：
 * - 仅在 isV7Snapshot(snapshot) === true 时生效（绝不拦截旧版 v2–v6 的 `ipab` 等 Name）；
 * - 若 path === ""（根自身）或 segments[0] 命中 protectedRootNames(snapshot)
 *   （包括精确命中如 ".bundle.yaml" 以及作为一级目录前缀如 ".bundle.yaml/foo"），
 *   抛出 HostError(..., 1, "PROTECTED_PATH", "state")。
 */
export function assertWritableSwarmFsPath(
  snapshot: Snapshot,
  normalized: NormalizedFsPath,
): void;
```

> **根元数据保护与旧版 `publish ipab` 的隔离**：`protectedRootNames(snapshot)`
> 仅包含 v7 `snapshot.stateBundle.unixfsRoot` 声明的
> `.bundle.yaml`、`typeFile`（通常 `.bundle-type.yaml`）、`entryFile`（通常
> `swarm-root.json`）。旧版 v2–v6 快照 `isV7Snapshot(snapshot) === false`，其
> `protectedRootNames` 为空，因此不会误拦
> `ipab publish ipab META_SOURCE`。即使在 v7 快照下，`ipab`
> 也不是根元数据保留名。

### 4.2 快照读取与元数据上下文（服务 `ipab fs` 与 Idea 2 只读／Retention）

```ts
export type SwarmReadMode = "active" | "local-first";

export interface SwarmFsSnapshotContext {
  configUrl: string;
  header: SwarmHeader;
  snapshot: Snapshot;
  /** 规范化后的快照根 CID（v7 为 UnixFS 根目录 CID，旧版为 header.stateCid） */
  rootCid: string;
  isV7: boolean;
  isLocal: boolean;
  source: "cache" | "network";
  verifiedAt: string;
  /** 仅在 local-first 命中缓存且遇到本地缺失块时按需拉起私有 Kubo 源 */
  ensureLocalSource(): Promise<void>;
}

export interface ReadSwarmSnapshotOptions {
  mode?: SwarmReadMode;
  forceRefresh?: boolean;
  /**
   * 可选：当命中缓存（source === "cache"）且非 local Swarm 时，
   * 若回调返回 true，则自动执行一次 forceRefresh = true 重试读取。
   * 服务 Idea 2 中 swarmSkills / swarmTemplates / swarmAssociation 的 cache-miss 单次刷新需求。
   */
  shouldRefresh?: (ctx: SwarmFsSnapshotContext) => Promise<boolean> | boolean;
}

export async function readSwarmFsSnapshot(
  context: SwarmContext,
  configUrl: string,
  options?: ReadSwarmSnapshotOptions,
): Promise<SwarmFsSnapshotContext>;
```

- 在 `mode: "local-first"` 下，复用 `swarm.ts` 的 `localHeader` +
  `lazyPrivateSource` + `swarmHeader(..., mode)`，并内置
  `ensureLocalSource()`（等价于当前 `resolveReference` L6202 的
  `ensureLazyForV7`），确保 v7 子目录块本地缺失时按需触发一次私有拉取而不必在热路径提前启动后台源。
- 返回完整的 `SwarmFsSnapshotContext`（含
  `snapshot`、`rootCid`、`header`、`isV7`、`source`），使 Idea 2 的
  `swarmSkills`、`syncSwarmTemplates`、`syncSwarmRegistry` 可直接基于
  `ctx.rootCid` 与 `ctx.isV7` 执行
  `retainDirect`／`registerOwnerAsync`，保留 Store GC 安全边界。

### 4.3 只读 FS 查询 API（`resolve` / `stat` / `ls`）

```ts
export type SwarmFsNodeKind = "directory" | "file" | "raw" | "cbor" | "other";

export interface SwarmFsStatResult {
  swarm: string;
  headCid: string;
  rootCid: string;
  path: string;
  /** 实际节点 CIDv1；旧版 v2–v6 合成的虚拟中间目录为 null */
  cid: string | null;
  kind: SwarmFsNodeKind;
  /** 单块或目录 Tsize；虚拟目录或未读取时为 null */
  size: number | null;
  /** 仅当 kind === "directory" 时提供直接子项数（v7 根含/不含隐藏由 metadata 体现） */
  entryCount?: number;
  /** 当节点为目录且包含 `.bundle.yaml` 时为 true（仅检视当前块链接，不递归） */
  isBundle?: boolean;
  /** 是否为旧版 v2–v6 虚拟只读视图 */
  virtual: boolean;
  readOnly: boolean;
  snapshotVersion: "v7" | "legacy";
  source: "cache" | "network";
  verifiedAt: string;
}

export interface SwarmFsListEntry {
  name: string;
  path: string;
  /** v7 下恒为 CIDv1；旧版 v2–v6 虚拟中间目录为 null */
  cid: string | null;
  /** v7 非递归单块列举为 PBLink.Tsize ?? null；递归或旧版按可用值返回 */
  size: number | null;
  /**
   * v7 非递归单块列举不拉取子块，固定返回 "unknown"；
   * v7 `--recursive` 返回已读头块判定类型；
   * 旧版虚拟视图对中间目录返回 "directory"，对叶 Name 返回 "link"。
   */
  kind: SwarmFsNodeKind | "link" | "unknown";
  /** v7 根目录下当 `--all` 显示受保护元数据文件时标为 true */
  protected?: boolean;
}

export interface SwarmFsListResult {
  swarm: string;
  headCid: string;
  rootCid: string;
  path: string;
  cid: string | null;
  recursive: boolean;
  all: boolean;
  entries: SwarmFsListEntry[];
  truncated: boolean;
  skippedSubtrees: number;
  virtual: boolean;
  readOnly: boolean;
  snapshotVersion: "v7" | "legacy";
  source: "cache" | "network";
  verifiedAt: string;
}

export async function statSwarmFsPath(
  context: SwarmContext,
  configUrl: string,
  path: string,
  options?: { mode?: SwarmReadMode; forceRefresh?: boolean },
): Promise<SwarmFsStatResult>;

export async function listSwarmFsPath(
  context: SwarmContext,
  configUrl: string,
  path?: string,
  options?: {
    all?: boolean;
    recursive?: boolean;
    maxDepth?: number;
    maxNodes?: number;
    mode?: SwarmReadMode;
    forceRefresh?: boolean;
  },
): Promise<SwarmFsListResult>;
```

- **读取成本控制**：
  - `listSwarmFsPath` 默认
    `recursive: false`：在 v7 下严格执行 $O(\text{depth})$
    `resolveUnixfsPath` + 单块
    `listUnixfsDirectoryLinks`，**不拉取任何子块**，子项 `kind` 返回
    `"unknown"`、`size` 取自父块 `PBLink.Tsize ?? null`。
  - `listSwarmFsPath` 当 `recursive: true` 时调用 `walkUnixfsTree`（默认
    `maxDepth = 16`、`maxNodes = 2048`），返回 `truncated` 与
    `skippedSubtrees`。
  - 若 `statSwarmFsPath` 或 `listSwarmFsPath` 命中缓存且目标不存在，在非 `local`
    Swarm 且未显式
    `--no-refresh`（`forceRefresh !== false`）时，自动强制刷新一次 HEAD 再确认（与
    `resolveReference` 语义一致）；`local-first` 遇到 v7 本地缺块时调用
    `ensureLocalSource()` 重试一次。
- **旧版 v2–v6 只读虚拟视图**：
  - `listSwarmFsPath`（`recursive: false`）：扫描 `snapshot.names`（或复用
    `listSubtreeNames`）：
    - `path === ""` 时遍历所有 `name`，取首段：单段为叶条目
      `{ name, path: name, cid, size: null, kind: "link" }`，多段折叠为去重虚拟目录
      `{ name: seg0, path: seg0, cid: null, size: null, kind: "directory" }`；
    - `path !== ""` 时过滤 `name.startsWith(`${path}/`)`；若无任何匹配且
      `resolveSnapshotName` 也不存在，抛
      `HostError("Path does not exist: ...", 1, "PATH_NOT_FOUND")`；若
      `resolveSnapshotName` 命中叶节点而非目录，抛
      `HostError("Path is not a directory: ...", 1, "NOT_A_DIRECTORY")`；否则按剩余段提取直接子项与虚拟子目录。
  - `listSwarmFsPath`（`recursive: true`）：返回匹配前缀的全部 `snapshot.names`
    叶条目（字典序）。
  - `statSwarmFsPath`：
    - `path === ""` → 返回虚拟根
      `{ cid: ctx.rootCid, kind: "directory", virtual: true, readOnly: true, entryCount }`；
    - `resolveSnapshotName` 命中 → 尝试读取目标块判断 `kind`（`dag-pb` 解码区分
      `directory`/`file` 及 `isBundle`、`raw`、`dag-cbor`）与
      `size`；若块未在本地缓存且非 `local`，在 `ensureLocalSource`
      后仍不可达则报错；
    - 否则若存在 `${path}/` 前缀条目 → 返回虚拟目录
      `{ cid: null, kind: "directory", virtual: true, readOnly: true, entryCount }`；
    - 否则抛 `HostError("Path does not exist: ...", 1, "PATH_NOT_FOUND")`。

### 4.4 通用 HEAD CAS 事务提交原语（核心抽象）

为同时满足 `ipab fs`（单路径）、Idea
2（`publish`／`register`／`templates`／`unpublish`）与 Idea 3（多路径原子
`skills set/remove`），操作层暴露带 `planner` 回调的通用事务原语：

```ts
export interface SwarmFsMutationPlan<TResult = void> {
  kind: "commit";
  /** 同次 HEAD CAS 内原子应用的路径变更列表（支持混合 set / delete） */
  operations: readonly UnixfsMutation[];
  /**
   * 联网 Swarm 上传浅 CAR 与 Kubo recursive pin 所需的根集合；
   * 若省略，默认取所有 op === "set" 的 targetCid 去重集合。
   */
  recursiveRoots?: Iterable<string>;
  /**
   * 本地 IpfsStore 递归 retain 的根集合；
   * 若省略，默认等于 recursiveRoots。
   * （显式分离以精确承接 Idea 2 publishContent 中 roots vs retained 差异。）
   */
  retainedRecursive?: Iterable<string>;
  /**
   * 可选：对旧版 v2–v6 快照的 names 映射变更（仅当 allowLegacyNames: true 时允许）。
   * 若省略且 allowLegacyNames: true，则自动将 operations 映射到 snapshot.names。
   */
  legacyNames?: Record<string, CID>;
  /** 随提交结果透传给调用方的领域附加信息 */
  result: TResult;
}

export interface SwarmFsNoopPlan<TResult = void> {
  kind: "noop";
  /** 幂等早退：不修改树、不上传浅 CAR、不请求 Pivot Receipt、不写 HEAD */
  result: TResult;
}

export type SwarmFsPlan<TResult = void> =
  SwarmFsMutationPlan<TResult> | SwarmFsNoopPlan<TResult>;

export interface SwarmFsPlanContext {
  attempt: number;
  configUrl: string;
  head: Variable & { root: string; etag: string };
  snapshot: Snapshot;
  isV7: boolean;
  isLocal: boolean;
  /** 基于本次 snapshot 的路径只读解析辅助 */
  resolve(path: string): Promise<CID | undefined>;
}

export interface CommitSwarmPathsOptions<TResult> {
  /** 最大 CAS 尝试次数，默认 8 */
  maxAttempts?: number;
  /**
   * 是否允许写入旧版 v2–v6 快照（默认 false）。
   * - `ipab fs` 保持 false：遇到 v2–v6 立即抛 UNSUPPORTED_SWARM_VERSION；
   * - Idea 2 领域命令设为 true：无缝兼容旧版 Swarm 与 `publish ipab`。
   */
  allowLegacyNames?: boolean;
  /**
   * 提交成功后是否执行 swarmHeader(context, configUrl, true) 刷新本地缓存与订阅 pin。
   * 默认 true（fs set/rm、publish、templates remove 均为 true；register 传 false）。
   */
  refreshAfterCommit?: boolean;
  /**
   * 每次 CAS 尝试调用的规划回调：可动态读取 swarmMeta、检测路径漂移、
   * 校验 --expect / --replace、或返回 noop 早退。
   */
  plan: (ctx: SwarmFsPlanContext) => Promise<SwarmFsPlan<TResult>>;
  /** 可选错误文案定制（供 Idea 2 100% 保留历史错误文案与错误码） */
  messages?: {
    unconfirmed?: (cause: unknown, configUrl: string) => string;
    pinStale?: (cause: unknown, configUrl: string) => string;
    headBusy?: (configUrl: string) => string;
  };
}

export interface CommitSwarmPathsResult<TResult> {
  swarm: string;
  previousHeadCid: string;
  previousRootCid: string;
  headCid: string;
  rootCid: string;
  changed: boolean;
  attempts: number;
  createdDirCids: string[];
  removedCids: Map<string, CID>;
  result: TResult;
}

export async function commitSwarmPaths<TResult = void>(
  context: SwarmContext,
  configUrl: string,
  options: CommitSwarmPathsOptions<TResult>,
): Promise<CommitSwarmPathsResult<TResult>>;
```

#### `commitSwarmPaths` 执行流程与不变量

1. 调用 `const head = await pointer(context, configUrl)`（`local` Swarm 返回
   `localSwarmPointer`，联网 Swarm 返回经 `readyMembership` 验证的
   `BoundHead`）。
2. 循环 `attempt = 0 .. maxAttempts - 1`（默认 8）：
   1. `const currentHead = await head.read()`；
   2. `const snapshot = await readSnapshot(context.store, currentHead.root, configUrl)`；
   3. `const isV7 = isV7Snapshot(snapshot)`；若
      `!isV7 && !options.allowLegacyNames`，立即抛出：
      `HostError("Swarm uses legacy state format; ipab fs write/delete operations require a State v7 UnixFS root.", 1, "UNSUPPORTED_SWARM_VERSION", "state")`；
   4. 调用 `const planned = await options.plan(planCtx)`；
   5. 若 `planned.kind === "noop"` → 直接返回
      `{ changed: false, headCid: currentHead.cid, rootCid: currentHead.root, previousHeadCid: currentHead.cid, previousRootCid: currentHead.root, attempts: attempt + 1, createdDirCids: [], removedCids: new Map(), result: planned.result }`；
   6. **v7 分支**：
      - 对 `planned.operations` 中每条路径执行
        `assertWritableSwarmFsPath(snapshot, normalizeSwarmFsPath(op.path, { allowRoot: false }))`，保护根元数据不被改写或作为前缀；
      - 调用
        `const applied = await applyUnixfsMutations(context.store, CID.parse(snapshot.stateBundle!.cid), planned.operations)`；
      - 若 `!applied.changed`（变换后新根 CID 与原根完全一致）→ 幂等早退返回
        `changed: false`，跳过浅 CAR、Pivot Receipt 与 HEAD 写入；
      - 若 `!isLocalSwarm(configUrl)`：
        - 计算
          `recursiveRoots = [...new Set(planned.recursiveRoots ?? defaultSetTargetCids)]`；
        - 计算
          `retainedRecursive = [...new Set(planned.retainedRecursive ?? recursiveRoots)]`；
        - 调用
          `provideShallowContent(context.store, { directBlocks: applied.createdDirCids, recursiveRoots, retainedDirect: applied.createdDirCids, retainedRecursive, endpoint: context.node!.api, fetcher: context.fetch, authorizationToken: context.node!.auth, owner: "publication:" + applied.newRootCid.toString() })`；
        - 调用 `invalidateSwarmHeader(context, configUrl)`；
      - `nextRoot = applied.newRootCid.toString()`。
   7. **旧版 v2–v6 分支（仅 `allowLegacyNames: true`）**：
      - 计算 `names`（取 `planned.legacyNames` 或按 `planned.operations` 增删
        `snapshot.names`），调用
        `prepareNamesPublication(context, configUrl, snapshot, names, recursiveRoots, retainedRecursive)`
        得到 `nextRoot`；
   8. **统一 HEAD 提交**：
      - 调用
        `const written = await writeNamesHead(context, configUrl, head, nextRoot, currentHead.cid)`（`local`
        Swarm 经 SQLite CAS 直写；联网 Swarm 统一在 `state-pin-<sha256(url)>`
        私有锁内走 `confirmPublication` 或 `requestPivotWriteReceipt` →
        `head.writeWithReceipt`，单人自 Pivot 时自动回退
        `head.write`；**不再**出现绕过 Pivot Receipt 的写入路径）；
      - 捕获异常：
        - `HostError` 且 `code === "PIVOT_PIN_FAILED"` → 原样上抛；
        - `ScopeApiError` 且 `status === 412` → `continue` 进入下一次 CAS 重试；
        - 其他错误 → 抛
          `HostError(messages?.unconfirmed?.(...) ?? ..., 1, "HEAD_UNCONFIRMED", "publication")`；
   9. **可选提交后刷新**（默认 `refreshAfterCommit !== false`）：
      - 调用 `await swarmHeader(context, configUrl, true)`；
      - 失败抛
        `HostError(messages?.pinStale?.(...) ?? ..., 1, "PIN_STALE", "publication")`；
   10. 返回 `CommitSwarmPathsResult`（其中 `headCid` 取自 `writeNamesHead`
       返回的新 HEAD `Variable.cid`；注：`writeNamesHead` 当前返回
       `Promise<void>`，需微调为返回 `Promise<Variable>`，与
       `head.write`/`head.writeWithReceipt` 返回类型一致）。
3. 超过 `maxAttempts` 仍 412 冲突 → 抛
   `HostError(messages?.headBusy?.(configUrl) ?? "HEAD is busy for <configUrl>; retry the operation.", 1, "OPERATION_FAILED", "publication")`。

### 4.5 面向 `ipab fs` 的单路径高层写入／删除 API

```ts
export interface SetSwarmFsPathOptions {
  /** 精确期望当前路径上的旧 CIDv1；与 replace 互斥 */
  expect?: string;
  /** 允许覆盖已存在的不同 CID；与 expect 互斥 */
  replace?: boolean;
}

export interface SetSwarmFsPathResult {
  swarm: string;
  path: string;
  cid: string;
  previousCid: string | null;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
}

export async function setSwarmFsPath(
  context: SwarmContext,
  configUrl: string,
  path: string,
  targetCid: string,
  options?: SetSwarmFsPathOptions,
): Promise<SetSwarmFsPathResult>;

export interface RemoveSwarmFsPathOptions {
  expect?: string;
}

export interface RemoveSwarmFsPathResult {
  swarm: string;
  path: string;
  removedCid: string;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
}

export async function removeSwarmFsPath(
  context: SwarmContext,
  configUrl: string,
  path: string,
  options?: RemoveSwarmFsPathOptions,
): Promise<RemoveSwarmFsPathResult>;
```

- **`setSwarmFsPath` 前置校验与冲突矩阵**：
  1. `normalizeSwarmFsPath(path, { allowRoot: false, allowTrailingSlash: false })`；
  2. `canonicalTarget = exactCid(targetCid)`；若 `expect`
     存在，`expected = exactCid(expect)`；若 `expect && replace` 抛
     `syntax("--expect and --replace are mutually exclusive.")`；
  3. **本地块存在性预检**：调用 `await context.store.block.get(canonicalTarget)`
     验证目标块在本地 `IpfsStore`
     存在；若缺失（`missingContent(cause)`），在请求网络或加锁前立即抛
     `HostError("Target CID <cid> is not available in the local store. Import or build the content first.", 1, "CONTENT_NOT_FOUND", "state")`（联网 Swarm 在浅 CAR 阶段还会验证完整 DAG 闭包在本地可用且不超
     `bundleLimits`）；
  4. 进入 `commitSwarmPaths`（`allowLegacyNames: false`,
     `refreshAfterCommit: true`）：
     - 读取 `existing = (await planCtx.resolve(normalized.path))?.toString()`；
     - 传 `--expect`：`existing !== expected` → 抛
       `HostError(..., 3, "EDIT_CONFLICT", "publication")`；若
       `existing === canonicalTarget` → 返回 `noop`；
     - 传 `--replace`：若 `existing === canonicalTarget` → 返回 `noop`；否则
       `set`；
     - 无 `--expect` 且无 `--replace`：
       - `!existing` → `set`；
       - `existing === canonicalTarget` → 返回 `noop`（幂等）；
       - `existing !== canonicalTarget` → 抛
         `HostError("Path \"<path>\" already exists with CID <existing>; use --expect <existing> or --replace.", 3, "EDIT_CONFLICT", "publication")`。
- **`removeSwarmFsPath` 前置校验与冲突矩阵**：
  1. `normalizeSwarmFsPath(path, { allowRoot: false, allowTrailingSlash: false })`；
  2. 若 `expect` 存在，`expected = exactCid(expect)`；
  3. 进入 `commitSwarmPaths`（`allowLegacyNames: false`,
     `refreshAfterCommit: true`）：
     - 读取 `existing = (await planCtx.resolve(normalized.path))?.toString()`；
     - 若 `!existing`：
       - 传 `--expect` 时抛
         `HostError("Edit conflict for <path>: path does not exist.", 3, "EDIT_CONFLICT", "publication")`；
       - 未传 `--expect` 时抛
         `HostError("Path \"<path>\" does not exist.", 1, "PATH_NOT_FOUND", "state")`；
     - 若 `expected !== undefined && existing !== expected` → 抛
       `HostError("Edit conflict for <path>: expected <expected>, found <existing>.", 3, "EDIT_CONFLICT", "publication")`；
     - 执行
       `{ op: "delete", path: normalized.path }`，自动裁剪空中间父目录但不删
       `/`；`recursiveRoots: []`。

---

## 5. Layer 2：`ipab fs` CLI 规格

### 5.1 命令树与语法

- **命令分组**：`groups.fs = "Inspect and modify paths in a Swarm UnixFS tree"`
- **全局选项**：`--swarm URL_OR_ALIAS`（至多 1 次，位于子命令前；省略时使用默认 Swarm）、`--json`、`--state-dir`、`--store-gateway`。
- **子命令清单**：

| 子命令    | 完整语法                                                                                       | 位置参数个数 | 子命令选项                                                                               |
| --------- | ---------------------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------- |
| `fs ls`   | `ipab [--swarm SWARM] [--json] fs ls [PATH] [--all] [--recursive] [--refresh \| --no-refresh]` | `[0, 1]`     | `booleans: ["all", "recursive", "force", "no-force"]`（自动扩展 `refresh`/`no-refresh`） |
| `fs stat` | `ipab [--swarm SWARM] [--json] fs stat PATH [--refresh \| --no-refresh]`                       | `[1, 1]`     | `booleans: ["force", "no-force"]`（自动扩展 `refresh`/`no-refresh`）                     |
| `fs set`  | `ipab [--swarm SWARM] [--json] fs set PATH CID [--expect OLD_CID \| --replace]`                | `[2, 2]`     | `booleans: ["replace"]`, `values: ["expect"]`                                            |
| `fs rm`   | `ipab [--swarm SWARM] [--json] fs rm PATH [--expect OLD_CID]`                                  | `[1, 1]`     | `values: ["expect"]`                                                                     |

### 5.2 参数解析与前端语法校验（`parse()` 阶段，退出码 `2` / `INVALID_ARGUMENT`）

- `validateRefreshOptions` 校验 `--refresh` 与 `--no-refresh`（及别名
  `--force`/`--no-force`）互斥；
- `fs ls`：若提供 `PATH`，通过
  `normalizeSwarmFsPath(path, { allowRoot: true, allowTrailingSlash: true })`
  校验；
- `fs stat`：通过
  `normalizeSwarmFsPath(path, { allowRoot: true, allowTrailingSlash: true })`
  校验；
- `fs set`：
  - `normalizeSwarmFsPath(positional[0], { allowRoot: false, allowTrailingSlash: false })`；
  - `exactCid(positional[1])`；
  - 若提供 `--expect`，校验 `exactCid(options.expect)`；
  - `--expect` 与 `--replace` 同时出现时调用
    `syntax("--expect and --replace are mutually exclusive.")`；
- `fs rm`：
  - `normalizeSwarmFsPath(positional[0], { allowRoot: false, allowTrailingSlash: false })`；
  - 若提供 `--expect`，校验 `exactCid(options.expect)`。
- 复用 `cli.ts` 现有 `readContext` 生命周期管理：在 `fs ls`/`fs stat` 中赋值
  `readContext = context`，确保 `finally` 中调用 `readContext.finishRead?.()` 与
  `closeStore()`。

### 5.3 人类可读输出与 `--json` Schema

1. **`ipab fs ls [PATH]`**
   - **文本输出**：
     - 目录为空时输出 `No entries.`；
     - 非空时每行输出 `<path-or-name>\t<cid-or-dir>\t<size-or-kind>`（非递归展示
       `entry.name`，递归展示 `entry.path`；虚拟目录无 CID 时显示 `<dir>`）；
     - 若 `truncated === true` 或 `skippedSubtrees > 0`，向 `stderr`
       输出诊断提示（不污染 `stdout`）。
   - **`--json` 输出**：直接序列化 `SwarmFsListResult`：
     ```json
     {
       "swarm": "local",
       "headCid": "bafy...",
       "rootCid": "bafy...",
       "path": "ipab/skills",
       "cid": "bafy...",
       "recursive": false,
       "all": false,
       "entries": [
         {
           "name": "ipab",
           "path": "ipab/skills/ipab",
           "cid": "bafy...",
           "size": 4096,
           "kind": "unknown"
         }
       ],
       "truncated": false,
       "skippedSubtrees": 0,
       "virtual": false,
       "readOnly": false,
       "snapshotVersion": "v7",
       "source": "network",
       "verifiedAt": "2026-12-03T14:00:00.000Z"
     }
     ```
2. **`ipab fs stat PATH`**
   - **文本输出**：多行键值摘要（`Path`, `CID`, `Kind`, `Size`,
     `Bundle`（若为目录）, `Entries`（若为目录）, `Swarm`, `Snapshot`（`v7` 或
     `legacy (read-only virtual)`））。
   - **`--json` 输出**：直接序列化 `SwarmFsStatResult`。
3. **`ipab fs set PATH CID`**
   - **文本输出**：
     - `changed === true`：`Set <path> -> <cid> (HEAD <headCid>)`
     - `changed === false`：`Unchanged <path> -> <cid> (HEAD <headCid>)`
   - **`--json` 输出**：直接序列化 `SetSwarmFsPathResult`。
4. **`ipab fs rm PATH`**
   - **文本输出**：`Removed <path> (was <removedCid>, HEAD <headCid>)`
   - **`--json` 输出**：直接序列化 `RemoveSwarmFsPathResult`。

### 5.4 错误处理与退出码矩阵

| 场景                                                                                                               | 退出码 | `HostError.code`            | `HostError.phase` | 说明                                       |
| ------------------------------------------------------------------------------------------------------------------ | ------ | --------------------------- | ----------------- | ------------------------------------------ |
| 参数缺失/过多、非法路径（如 `..`、`fs set / ...`）、非法 CID、`--expect` 与 `--replace` 互斥、未选定 Swarm         | `2`    | `INVALID_ARGUMENT`          | `arguments`       | `parse()` 或 `requireSwarm()` 阶段即时拒绝 |
| 写/删目标触碰 v7 根元数据（`.bundle.yaml`、`typeFile`、`entryFile` 或其一级前缀）                                  | `1`    | `PROTECTED_PATH`            | `state`           | 禁止破坏 Swarm Root Bundle 结构            |
| 在旧版 v2–v6 Swarm 执行 `fs set` / `fs rm`                                                                         | `1`    | `UNSUPPORTED_SWARM_VERSION` | `state`           | 仅支持 v7 UnixFS 根，不隐式迁移            |
| `fs set` 目标 CID 块在本地 `IpfsStore` 缺失                                                                        | `1`    | `CONTENT_NOT_FOUND`         | `state`           | 提示先导入或构建内容                       |
| `fs ls` / `fs stat` / `fs rm`（无 `--expect`）目标路径不存在                                                       | `1`    | `PATH_NOT_FOUND`            | `state`           | 明确提示缺失路径                           |
| `fs ls` 目标路径指向非目录节点                                                                                     | `1`    | `NOT_A_DIRECTORY`           | `state`           | 提示使用 `ipab fs stat`                    |
| `fs set` 路径已存在不同 CID 且未传 `--expect`/`--replace`，或 `--expect` 不匹配；`fs rm --expect` 不匹配或目标缺失 | `3`    | `EDIT_CONFLICT`             | `publication`     | 遵循仓库既有并发写冲突退出码约定           |
| Pivot 复制或签名回执失败                                                                                           | `1`    | `PIVOT_PIN_FAILED`          | `publication`     | HEAD 未改变                                |
| 非 412 的 HEAD 写入异常                                                                                            | `1`    | `HEAD_UNCONFIRMED`          | `publication`     | 提示检查 HEAD 后再重试                     |
| HEAD 已提交但 `swarmHeader(true)` 刷新失败                                                                         | `1`    | `PIN_STALE`                 | `publication`     | 提示状态已提交但本地刷新失败               |
| 连续 8 次 412 CAS 冲突                                                                                             | `1`    | `OPERATION_FAILED`          | `publication`     | `HEAD is busy`                             |

---

## 6. 环境边界处理矩阵

| 维度                | `local` Swarm（原生 v7）                                                                                                                | 联网 Swarm（v7 UnixFS 根）                                                                                                                                                                                            | 联网旧版 Swarm（v2–v6）                                                                                |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `fs ls` / `fs stat` | 直读 SQLite HEAD 与本地 `IpfsStore`，无网络请求，`virtual: false`                                                                       | 支持 `local-first` 缓存与 `--refresh`/`--no-refresh`；缓存未命中自动单次强制刷新；缺块按需 `lazyPrivateSource`                                                                                                        | 基于 `snapshot.names` 生成虚拟只读目录视图，`virtual: true, readOnly: true, snapshotVersion: "legacy"` |
| `fs set` / `fs rm`  | `applyUnixfsMutations` → SQLite `compareAndSwapLocalSwarmHead` + `LOCAL_SWARM_HOLD_OWNER` retain/reconcile；跳过浅 CAR 与 Pivot Receipt | `applyUnixfsMutations` → `provideShallowContent`（浅 CAR + direct/recursive pin）→ `state-pin-*` 私有锁 + `requestPivotWriteReceipt` / `head.writeWithReceipt`（单人自 Pivot 回退 `head.write`）→ `swarmHeader(true)` | 明确失败（`UNSUPPORTED_SWARM_VERSION`，退出码 `1`），不隐式迁移                                        |
| 根元数据保护        | 生效（禁止写/删 `.bundle.yaml`、`typeFile`、`entryFile` 及其一级前缀；`ls` 根默认隐藏，`--all` 显示）                                   | 同左                                                                                                                                                                                                                  | 不适用（写/删已拒绝；虚拟 `ls` 仅投影 `snapshot.names`）                                               |
| 412 CAS 冲突重试    | SQLite CAS 抛 `ScopeApiError(412)`，最多重试 8 次                                                                                       | 远端 Pointer 抛 `ScopeApiError(412)`，最多重试 8 次                                                                                                                                                                   | 不适用                                                                                                 |

---

## 7. 风险与回滚策略

1. **多路径 CAS 冲突重试期间的孤儿目录块与临时 retention**：
   - 每次 412 重试会产生新的目录块并写入本地 `IpfsStore`；联网 Swarm 下
     `provideShallowContent` 以 `publication:<newRootCid>`
     作为 owner 保留。这些块属于内容寻址不可变块，不会破坏已有 HEAD，且后续由
     `ipab store gc`
     按既有策略回收；本 Idea 不引入额外后台清理任务，避免与现有 GC 契约冲突。
2. **大目标 DAG 经 `ipab fs set` 链接时的预算边界**：
   - `fs set` 不自动打包本地文件，但联网 Swarm 下 `shallowContentCar` 会递归遍历
     `targetCid` 闭包并受
     `bundleLimits`（`depth`、`blocks`、`bytes`）限制；超限时在写 HEAD 前抛出明确错误，保证 HEAD 不受损。
3. **非目标命令零回归保证**：
   - 本 Idea 仅在 `swarm.ts` 中导出已有辅助函数并将 `writeNamesHead` 返回值透传
     `Variable`，不改动 `publish`、`register`、`templates`、`skills`
     的任何执行路径与错误文案。
4. **回滚策略**：
   - 新增能力高度隔离于 `apps/cli/src/swarm-fs.ts`、`unixfs-tree.ts` 新增导出与
     `cli.ts` 的 `fs`
     分支；若发现问题可直接回退本 Idea 提交，对磁盘状态数据库、Kubo 存储格式、Swarm
     Root v7 Schema 及现有命令无任何持久性破坏或数据迁移残留。

---

## 8. 测试策略预告（供 `test-scope` 承接）

- **`apps/cli/test/unixfs-tree.test.ts`**：`applyUnixfsMutations` 同批多路径
  `set` + `delete`、空父目录级联裁剪且根 `/`
  永不删除、重复路径与祖先/后代前缀冲突（含 `a` 与 `a-b` 不误判、`a` 与 `a/b`
  必拦截）、幂等 no-op（`changed: false, createdDirCids: []`）、不读取无关兄弟块、`walkUnixfsTree`
  不折叠 `.bundle.yaml` 与深度/节点截断。
- **`apps/cli/test/swarm-fs.test.ts`**：`local`
  Swarm 端到端读写删与空目录裁剪；联网 Swarm mock
  `confirmPublication`/`requestPivotReceipt` + 412 重试 +
  `PIVOT_PIN_FAILED`/`HEAD_UNCONFIRMED`/`PIN_STALE`；v7 根元数据（精确名及一级目录前缀）写删拦截；旧版 v2–v6
  `ls`/`stat` 虚拟视图与 `set`/`rm` 拒绝；`commitSwarmPaths`
  planner 动态路径漂移、幂等 `noop`、`recursiveRoots` vs `retainedRecursive`
  分离、`refreshAfterCommit: false`、`allowLegacyNames: true` 回归验证。
- **`apps/cli/test/fs-cli.test.ts`**：`ipab fs ls/stat/set/rm`
  语法解析、`--expect`/`--replace`/`--refresh`/`--no-refresh`/`--all`/`--recursive`、文本与
  `--json` 输出契约、退出码 0/1/2/3。

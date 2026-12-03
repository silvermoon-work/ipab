# 测试规格：Swarm UnixFS 操作层与 `ipab fs` 命令

## 1. 基线与映射

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `83ba3dfcad904044c4afa3826a33e95196cee0ed`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `6f06b21f5b00673653bb5312edda3dd7aff0b22a`）
- **前置测试范围**：[test-scope/Spec.md](../test-scope/Spec.md)

| 目标测试文件                        | Vitest Tag | 对应层次 | 用例编号范围     |
| ----------------------------------- | ---------- | -------- | ---------------- |
| `apps/cli/test/unixfs-tree.test.ts` | `unit`     | Layer 0  | `TC-U1`–`TC-U11` |
| `apps/cli/test/swarm-fs.test.ts`    | `unit`     | Layer 1  | `TC-S1`–`TC-S10` |
| `apps/cli/test/fs-cli.test.ts`      | `unit`     | Layer 2  | `TC-C1`–`TC-C5`  |

> **通用隔离约定**：所有涉及磁盘状态或 `IpfsStore` 的用例均在独立临时目录（如
> `.cache/<suite>-<randomUUID()>`）内初始化，并在 `try/finally` 或 `afterEach`
> 中关闭 `IpfsStore` 与清理目录，严禁依赖外部真实网络或 Docker。

---

## 2. 可执行测试用例规格

### 2.1 `apps/cli/test/unixfs-tree.test.ts`（Layer 0：纯 UnixFS 树批量原语与有界遍历）

在既有
`describe("shallow O(depth) UnixFS tree operations", { tags: ["unit"] }, ...)`
基础上补充以下分组用例（均基于本地 `IpfsStore`）：

- **TC-U1：`applyUnixfsMutations` 空批次快路径**
  - **前置条件**：初始化本地 `IpfsStore` 并写入一个合法 UnixFS 目录块
    `rootCid`；对 `store.put` 与 `store.get`（或 `store.block.get`）挂接
    `vi.spyOn`。
  - **操作步骤**：调用 `applyUnixfsMutations(store, rootCid, [])`。
  - **预期结果**：
    - `newRootCid.equals(rootCid.toV1()) === true`；
    - `changed === false`、`createdDirCids` 为 `[]`、`removedCids.size === 0`；
    - `store` 的读／写 spy 调用次数均为 `0`。

- **TC-U2：`applyUnixfsMutations` 同批混合 `set` + `delete` 与前序去重
  `createdDirCids`**
  - **前置条件**：构造包含 `keep/a`、`replace/old`、`del/x/y`
    的初始目录树，并预先在
    `store` 写入目标块 `cid1`、`cid2`。
  - **操作步骤**：单次传入混合批次：
    `[{ op: "set", path: "add/nested/f1", targetCid: cid1 }, { op: "set", path: "replace/old", targetCid: cid2 }, { op: "delete", path: "del/x/y" }]`。
  - **预期结果**：
    - `changed === true`；
    - `resolveUnixfsPath(store, newRootCid, ...)`
      解析结果：`add/nested/f1 === cid1`、
      `replace/old === cid2`、`keep/a` 保持原 CID、`del/x/y` 与空祖先
      `del/x`、`del`
      均返回 `undefined`；
    - `removedCids.get("del/x/y")?.toString()` 等于原目标 CIDv1；
    - `createdDirCids`
      无重复元素，按根优先前序排列（`createdDirCids[0] === newRootCid.toString()`），且仅包含最终提交的目录块（无中间废弃目录块）。

- **TC-U3：`applyUnixfsMutations`
  路径重复与祖先／后代前缀冲突先验拦截（含相似名防误判）**
  - **前置条件**：初始化合法根目录并准备目标块 `cid1`、`cid2`；对 `store.put`
    挂接 spy。
  - **操作步骤**：
    1. 重复路径：分别传入同路径 `a/b` 的
       `set`/`set`、`set`/`delete`、`delete`/`delete`；
    2. 祖先／后代前缀冲突：分别传入 `a` 与 `a/b` 的
       `set`/`set`、`set`/`delete`、`delete`/`delete`（包含反序输入 `a/b`
       在前，以及在 `a` 与 `a/b` 之间插入 `a-b` 验证按段字典序比较）；
    3. 相似名称合法共存：同批写入 `a` 与 `a-b`，以及 `a/b` 与 `a/b-c`。
  - **预期结果**：
    - 步骤 1 均抛出 `HostError`（消息包含 `Duplicate UnixFS mutation path`）；
    - 步骤 2 均抛出 `HostError`（消息包含
      `Conflicting ancestor/descendant UnixFS mutation paths`）；
    - 步骤 1、2 失败时 `store.put` 调用次数严格为 `0`；
    - 步骤 3 正常成功，4 条路径均可解析到对应 CID。

- **TC-U4：`applyUnixfsMutations` 目标块预解析失败原子性**
  - **前置条件**：准备存在于 `store` 的 `cidValid` 与未写入 `store` 的
    `cidMissing`；对
    `store.put` 挂接 spy。
  - **操作步骤**：调用
    `applyUnixfsMutations(store, rootCid, [{ op: "set", path: "ok/a", targetCid: cidValid }, { op: "set", path: "bad/b", targetCid: cidMissing }])`。
  - **预期结果**：调用抛出缺失块错误，且 `store.put` 调用次数为
    `0`（不遗留半成品目录块）。

- **TC-U5：`applyUnixfsMutations` 空父目录级联裁剪与根目录 `/` 保护**
  - **前置条件**：
    - 树 A 含 `a/b/c` 与 `a/keep`；
    - 树 B 仅含单叶 `a/b/c`。
  - **操作步骤**：
    1. 对树 A 执行 `[{ op: "delete", path: "a/b/c" }]`；
    2. 对树 B 执行 `[{ op: "delete", path: "a/b/c" }]`。
  - **预期结果**：
    - 树 A：`a/b` 被裁剪，`a` 与 `a/keep` 保留；
    - 树 B：`a/b` 与 `a` 均被级联裁剪，根目录永不裁剪——`newRootCid` 仍为合法空
      UnixFS 目录（`listUnixfsDirectory(store, newRootCid).size === 0`），
      `createdDirCids` 等于 `[newRootCid.toString()]`。

- **TC-U6：`applyUnixfsMutations` 结构性错误边界（非目录祖先／缺失删除路径）**
  - **前置条件**：构造包含 raw 块 `rawFile` 与 UnixFS 文件块 `pbFile`
    的根目录；对
    `store.put` 挂接 spy。
  - **操作步骤**：
    1. `set` 路径 `rawFile/child` 与 `pbFile/child`；
    2. `delete` 路径 `missing/leaf` 与 `rawFile/child`。
  - **预期结果**：步骤 1 抛出 `HostError`（含
    `is not a directory`）；步骤 2 抛出
    `HostError`（含 `Path does not exist`）；全程 `store.put` 调用次数为 `0`。

- **TC-U7：`applyUnixfsMutations` 幂等 no-op 不写块**
  - **前置条件**：目录树已存在 `docs/a -> cid1`（含匹配的 `Tsize`）；对
    `store.put` 挂接 spy。
  - **操作步骤**：调用
    `applyUnixfsMutations(store, rootCid, [{ op: "set", path: "docs/a", targetCid: cid1 }])`。
  - **预期结果**：返回
    `changed === false`、`newRootCid.equals(rootCid.toV1()) === true`、
    `createdDirCids` 为 `[]`，且 `store.put` 调用次数为 `0`。

- **TC-U8：`applyUnixfsMutations` 无关兄弟子树不读取不变量**
  - **前置条件**：根目录与 `docs` 目录下均挂载指向本地缺失块的离线兄弟 CID
    （`offline-root`、`docs/offline-child`），另存在 `docs/old`。
  - **操作步骤**：单次执行
    `[{ op: "set", path: "docs/new/item", targetCid: cid1 }, { op: "delete", path: "docs/old" }]`。
  - **预期结果**：执行成功不触发读取离线兄弟块；新树中 `offline-root` 与
    `docs/offline-child` 链接及原 `Tsize` 完整保留。

- **TC-U9：`listUnixfsDirectoryLinks` 单块列举**
  - **前置条件**：构造包含本地块链接与离线缺失块链接（带显式 `Tsize`）的目录块
    `dirCid`。
  - **操作步骤**：调用 `listUnixfsDirectoryLinks(store, dirCid)`。
  - **预期结果**：返回 `Map` 包含全部直接子链接及其精确 `cid` 与
    `tsize`，不拉取任何子块。

- **TC-U10：`walkUnixfsTree` 纯 FS 有界遍历**
  - **前置条件**：构造测试树，涵盖：
    - 根下含 `.bundle.yaml`、`swarm-root.json` 与嵌套 Bundle 目录
      `bundles/app`（内含
      `.bundle.yaml` 与 `index.html`）；
    - 深度为 5 的链式目录与超过 5 个子目录的宽树；
    - 挂载本地缺失子块 CID 的目录。
  - **操作步骤**：
    1. 传 `{ skipRootFiles: new Set([".bundle.yaml", "swarm-root.json"]) }`
       遍历；
    2. 传 `{ skipRootFiles: new Set(), prefix: "sub" }` 遍历；
    3. 分别传 `{ maxDepth: 2 }` 与 `{ maxNodes: 3 }` 遍历深树／宽树；
    4. 遍历含离线缺失子块的目录。
  - **预期结果**：
    1. 根下 `.bundle.yaml` 与 `swarm-root.json` 被跳过，但
       `bundles/app/.bundle.yaml`
       与 `bundles/app/index.html` 均被正常遍历（不折叠 `.bundle.yaml` 目录）；
    2. 空 `skipRootFiles` 保留全部根文件，所有条目 `path` 均正确拼接 `sub/`
       前缀；
    3. 超出深度或节点上限时返回 `truncated === true` 且 `skippedSubtrees > 0`；
    4. 不可达子节点不抛出致命异常，也不伪造错误
       `kind`（按契约记录跳过／未知状态）。

- **TC-U11：既有原语回归保障**
  - **前置条件**：保留 `unixfs-tree.test.ts` 现有全部用例。
  - **操作步骤**：运行
    `setUnixfsPath`、`deleteUnixfsPath`、`resolveUnixfsPath`、
    `listUnixfsDirectory`、`walkUnixfsNames` 既有断言。
  - **预期结果**：全部既有签名、返回值与错误语义零回归。

---

### 2.2 `apps/cli/test/swarm-fs.test.ts`（Layer 1：Swarm UnixFS 操作层，`tags: ["unit"]`）

采用独立临时 `stateDir` + 真实本地 `IpfsStore`／SQLite `local` Swarm + mock 远端
Pointer／Kubo RPC／Pivot Receipt 的单元测试分组：

- **TC-S1：`normalizeSwarmFsPath` 合法归一化与非法路径拒绝**
  - **前置条件**：纯函数调用，无外部状态。
  - **操作步骤**：
    1. `allowRoot: true` 下依次传入 `undefined`、`""`、`"/"`、`"."`；
    2. 传入 `"/docs/a"` 及 `allowTrailingSlash: true` 下的 `"docs/a/"`；
    3. `allowRoot: false` 下传入 `""`、`"/"`、`"."`，以及
       `allowTrailingSlash: false`
       下的 `"docs/a/"`；
    4. 依次传入
       `"a//b"`、`"a\\b"`、`"a%20b"`、`"\u0007"`、`"a:b"`、`"a*b"`、`"a?b"`、
       `"a\"b"`、`"a<b"`、`"a>b"`、`"a|b"`、`"a/./b"`、`"a/../b"`、`"a/foo."`、
       `"a/foo "`、`"x".repeat(1025)`。
  - **预期结果**：
    - 步骤 1 返回 `{ path: "", segments: [], isRoot: true }`；
    - 步骤 2 返回 `{ path: "docs/a", segments: ["docs", "a"], isRoot: false }`；
    - 步骤 3、4 全部抛出 `HostError`（`code: "INVALID_ARGUMENT"`, `exitCode: 2`,
      `phase: "arguments"`）。

- **TC-S2：v7 根元数据保护与非保留名放行（`protectedRootNames` /
  `assertWritableSwarmFsPath`）**
  - **前置条件**：构造 v7 `Snapshot`（含默认
    `.bundle-type.yaml`/`swarm-root.json` 及自定义
    `typeFile`/`entryFile` 两种变体）与旧版 v6 `Snapshot`。
  - **操作步骤**：
    1. 分别对 v7 与 v6 快照调用 `protectedRootNames(snapshot)`；
    2. 在 v7 快照下对 `""`、`".bundle.yaml"`、`root.typeFile`、`root.entryFile`
       以及一级前缀 `".bundle.yaml/foo"`、`"swarm-root.json/bar"` 调用
       `assertWritableSwarmFsPath`；
    3. 在 v7 快照下对 `"ipab"`、`"ipab/skills/demo"`、`"docs/.bundle.yaml"`
       调用；
    4. 在 v6 快照下对 `"ipab"` 与 `".bundle.yaml"` 调用。
  - **预期结果**：
    - 步骤 1：v7 返回
      `Set([".bundle.yaml", root.typeFile, root.entryFile])`，v6 返回空集；
    - 步骤 2：全部抛出 `HostError`（`code: "PROTECTED_PATH"`, `exitCode: 1`,
      `phase: "state"`）；
    - 步骤 3、4：全部正常放行不抛错。

- **TC-S3：`local` Swarm 只读查询（`listSwarmFsPath` / `statSwarmFsPath`）**
  - **前置条件**：在临时 `stateDir` 创建原生 v7 `local`
    Swarm，写入包含：Bundle 目录
    （含 `.bundle.yaml`）、普通目录（挂载离线缺失子块）、UnixFS 文件、raw 块、
    `dag-cbor` 块与其他 codec 块；mock `context.fetch` 断言零网络请求。
  - **操作步骤**：
    1. 调用 `listSwarmFsPath(ctx, LOCAL_SWARM_URL)`（默认）与 `{ all: true }`；
    2. 调用
       `listSwarmFsPath(ctx, LOCAL_SWARM_URL, "", { recursive: true, maxDepth: 2, maxNodes: 10 })`；
    3. 分别对根目录、Bundle 目录、UnixFS 文件、raw 块、`dag-cbor`
       块、其他 codec 块调用
       `statSwarmFsPath`；
    4. 对不存在路径调用 `statSwarmFsPath`/`listSwarmFsPath`，对非目录节点调用
       `listSwarmFsPath`。
  - **预期结果**：
    - 全程 0 次网络请求；返回均携带
      `virtual: false, readOnly: false, snapshotVersion: "v7"`；
    - 步骤 1 默认隐藏根元数据、`kind: "unknown"`、`size: Tsize ?? null`
      且不触碰离线子块；
      `all: true` 显示根元数据并标 `protected: true`；
    - 步骤 2 返回递归展开条目并透传 `truncated`/`skippedSubtrees`；
    - 步骤 3 准确识别 `directory`（含 `entryCount` 与不递归判定的
      `isBundle`）、`file`、
      `raw`、`cbor`、`other`；
    - 步骤 4 分别抛出 `PATH_NOT_FOUND`（退出码 `1`）与 `NOT_A_DIRECTORY`（退出码
      `1`）。

- **TC-S4：联网 Swarm（v7）缓存命中、cache-miss 单次刷新、`shouldRefresh`
  与缺块按需拉取**
  - **前置条件**：构造带本地缓存 header 与 mock 远端 Pointer／Kubo RPC 的联网 v7
    Swarm 上下文。
  - **操作步骤**：
    1. `mode: "local-first"` 查询缓存中已存在路径；
    2. 缓存命中但目标路径缺失，默认 `forceRefresh: undefined`
       时查询（mock 远端新 HEAD 含该路径）；
    3. 同步骤 2 但显式传 `forceRefresh: false`（`--no-refresh`）；
    4. 调用 `readSwarmFsSnapshot` 并传入 `shouldRefresh: () => true`；
    5. 缓存命中但 v7 子目录块在本地 `IpfsStore` 缺失，mock `lazyPrivateSource`
       拉回该块后重试。
  - **预期结果**：
    - 步骤 1 返回 `source: "cache"`，0 次远端 HEAD 请求；
    - 步骤 2 恰好发起 1 次强制刷新并返回 `source: "network"` 与目标结果；
    - 步骤 3 不发起网络请求，直接抛 `PATH_NOT_FOUND`；
    - 步骤 4 触发单次强制刷新并返回完整 `SwarmFsSnapshotContext`（含
      `snapshot`、`rootCid`、`header`、`isV7: true`、`source: "network"`）；
    - 步骤 5 经 `ensureLocalSource()` 按需拉起私有源重试一次并成功返回。

- **TC-S5：旧版 Swarm（v2–v6）虚拟只读视图与写入拒绝**
  - **前置条件**：构造旧版 v6 快照，含
    `names: { "docs/a": cidFile, "docs/sub/b": cidDir, "root-item": cidRaw }`（对应块写入本地 store）。
  - **操作步骤**：
    1. `listSwarmFsPath` 非递归列举 `""` 与 `"docs"`；
    2. `listSwarmFsPath` 递归列举 `"docs"`（`recursive: true`）；
    3. 对叶 Name `"root-item"` 与缺失前缀 `"nope"` 调用 `listSwarmFsPath`；
    4. 对 `""`、`"docs/a"`、`"docs"`、`"nope"` 调用 `statSwarmFsPath`；
    5. 调用 `setSwarmFsPath` 与 `removeSwarmFsPath`。
  - **预期结果**：
    - 步骤 1：根目录返回去重虚拟目录
      `{ name: "docs", cid: null, kind: "directory" }` 与叶条目
      `{ name: "root-item", cid: cidRaw, kind: "link" }`；所有响应均带
      `virtual: true, readOnly: true, snapshotVersion: "legacy"`；
    - 步骤 2：按字典序返回 `docs/a`、`docs/sub/b`；
    - 步骤 3：分别抛出 `NOT_A_DIRECTORY` 与 `PATH_NOT_FOUND`；
    - 步骤 4：虚拟根返回 `cid: rootCid`；叶 Name 返回块类型；虚拟中间目录返回
      `cid: null, kind: "directory", entryCount`；缺失路径抛 `PATH_NOT_FOUND`；
    - 步骤 5：立即抛出 `HostError`（`code: "UNSUPPORTED_SWARM_VERSION"`,
      `exitCode: 1`, `phase: "state"`），不修改 HEAD 且不触发隐式迁移。

- **TC-S6：`commitSwarmPaths` 在 `local` Swarm 的 SQLite CAS 提交与 412 重试**
  - **前置条件**：真实 `local` Swarm；分别准备正常多路径 `set`+`delete`
    批次，以及在第 1 次
    CAS 写入前并发更新 SQLite HEAD 以触发 `ScopeApiError(412)` 的夹具。
  - **操作步骤**：调用 `commitSwarmPaths` 执行正常提交与并发 412 冲突提交。
  - **预期结果**：
    - 原子更新 SQLite HEAD 并维护 `LOCAL_SWARM_HOLD_OWNER`，不调用
      `provideShallowContent`
      与 Pivot Receipt；
    - 412 冲突后自动重试（`attempts === 2`），返回更新后的
      `headCid`、`rootCid`、
      `createdDirCids` 与 `removedCids`。

- **TC-S7：`commitSwarmPaths` 在联网 Swarm（v7）的 Pivot Receipt、412
  CAS 重试与异常透传**
  - **前置条件**：mock 联网 v7 Swarm，拦截并记录 `provideShallowContent`、
    `invalidateSwarmHeader`、`writeNamesHead`（覆盖 `requestPivotWriteReceipt` →
    `head.writeWithReceipt` 与单人自 Pivot 回退 `head.write`）及
    `swarmHeader(true)`。
  - **操作步骤**：
    1. 正常提交路径（含常规 Pivot Receipt 与单人自 Pivot 回退两种分支）；
    2. 前 2 次写 HEAD 抛出 `ScopeApiError(412)`，第 3 次成功；
    3. 连续 8 次（及自定义 `maxAttempts: 3`）写 HEAD 抛出 `ScopeApiError(412)`；
    4. 分别注入 `HostError(..., "PIVOT_PIN_FAILED")`、非 412
       HEAD 写错误、以及写 HEAD 成功但
       `swarmHeader(true)` 失败，并测试传入自定义 `messages` 覆盖。
  - **预期结果**：
    - 步骤 1 按序调用 `provideShallowContent` → `invalidateSwarmHeader` →
      `writeNamesHead` → `swarmHeader(true)`，返回 `writeNamesHead` 产出的新
      `headCid` 与 `attempts: 1`；
    - 步骤 2 自动重试成功，`attempts === 3`；
    - 步骤 3 抛出 `HostError`（`code: "OPERATION_FAILED"`, `exitCode: 1`,
      `phase: "publication"`，消息匹配 `HEAD is busy`）；
    - 步骤 4：`PIVOT_PIN_FAILED` 原样上抛且未改 HEAD；非 412 失败抛
      `HEAD_UNCONFIRMED`；
      刷新失败抛 `PIN_STALE`；传入自定义 `messages` 时精确使用自定义文案。

- **TC-S8：`commitSwarmPaths`
  下游衔接特性（planner 漂移、幂等早退、roots 分离、跳过刷新、旧版兼容）**
  - **前置条件**：mock 联网 v7 Swarm 与 mock 旧版 v6 Swarm。
  - **操作步骤**：
    1. **planner 漂移感知**：第 1 次 412 后远端 HEAD 快照变更目标路径，断言
       `plan(ctx)`
       在第 2 次收到最新
       `ctx.snapshot`（`attempt === 1`）并可动态重算操作或中止；
    2. **幂等早退**：分别令 `plan(ctx)` 返回
       `{ kind: "noop", result }`，以及提交与当前完全相同的
       CID（使 `applyUnixfsMutations` 返回 `changed: false`）；
    3. **`recursiveRoots` vs `retainedRecursive`
       分离**：分别传入不同集合，以及省略两字段使用默认推导；
    4. **`refreshAfterCommit: false`**：提交成功后检查 `swarmHeader(true)`
       调用次数；
    5. **`allowLegacyNames: true`**：在旧版 v6 快照下分别通过显式 `legacyNames`
       与
       `operations` 自动映射提交。
  - **预期结果**：
    - 步骤 1：`plan` 感知到漂移并按最新快照执行；
    - 步骤 2：返回 `changed: false`，`provideShallowContent`、Pivot Receipt、
      `writeNamesHead` 调用次数均为 `0`；
    - 步骤 3：透传给 `provideShallowContent` 的 `recursiveRoots` 与
      `retainedRecursive`
      严格分离不混淆；省略时默认取 `set` 目标 CID 去重集合；
    - 步骤 4：`swarmHeader(true)` 调用次数为 `0`；
    - 步骤 5：经 `prepareNamesPublication` 正常提交，不抛
      `UNSUPPORTED_SWARM_VERSION`。

- **TC-S9：`setSwarmFsPath` 本地块预检与冲突／幂等矩阵**
  - **前置条件**：`local` Swarm，本地 store 含 `cidA`、`cidB`，不含
    `cidMissing`。
  - **操作步骤**：
    1. `setSwarmFsPath(..., "docs/p", cidMissing)`；
    2. 新建写入 `docs/p -> cidA`；
    3. 同路径重复写入 `cidA`（分别无选项、传 `{ expect: cidA }`、传
       `{ replace: true }`）；
    4. 同路径写入 `cidB` 且不传 `expect`/`replace`；
    5. 同路径传 `{ expect: cidA }` 写入 `cidB`；
    6. 同路径传 `{ expect: cidWrong }`（以及对不存在路径传
       `{ expect: cidA }`）；
    7. 同路径传 `{ replace: true }` 写入 `cidA`；
    8. 同传 `{ expect: cidB, replace: true }`。
  - **预期结果**：
    - 步骤 1 立即抛 `CONTENT_NOT_FOUND`（退出码 `1`，零网络／锁调用）；
    - 步骤 2 返回 `changed: true, previousCid: null`；
    - 步骤 3 全部幂等返回 `changed: false`；
    - 步骤 4、6 抛 `EDIT_CONFLICT`（退出码 `3`）；
    - 步骤 5、7 覆盖成功返回 `changed: true` 与正确的 `previousCid`；
    - 步骤 8 抛 `INVALID_ARGUMENT`（退出码 `2`）。

- **TC-S10：`removeSwarmFsPath` 冲突矩阵与空父目录裁剪**
  - **前置条件**：`local` Swarm 与 mock 联网 v7 Swarm，已写入 `a/b/c -> cidA`。
  - **操作步骤**：
    1. 删除 `a/b/c`（无选项，以及重建后传 `{ expect: cidA }`）；
    2. 删除不存在路径 `missing/x`（无选项）；
    3. 删除不存在路径 `missing/x` 且传 `{ expect: cidA }`；
    4. 删除已存在路径 `a/b/c` 但传不匹配的 `{ expect: cidB }`。
  - **预期结果**：
    - 步骤 1 删除成功，自动裁剪空祖先 `a/b` 与 `a`（保留根 `/`），返回
      `removedCid: cidA, changed: true`；联网 Swarm 下传给
      `provideShallowContent` 的 `recursiveRoots` 为 `[]`；
    - 步骤 2 抛 `PATH_NOT_FOUND`（退出码 `1`）；
    - 步骤 3、4 抛 `EDIT_CONFLICT`（退出码 `3`）。

---

### 2.3 `apps/cli/test/fs-cli.test.ts`（Layer 2：`ipab fs` CLI 命令契约，`tags: ["unit"]`）

通过 `parse`、`help` 与 CLI 执行入口（`performCli`／仓库既有 CLI 夹具，捕获
`stdout`/`stderr`/退出码）覆盖 `apps/cli/src/cli.ts` 变更：

- **TC-C1：命令注册与帮助输出**
  - **前置条件**：无额外磁盘依赖。
  - **操作步骤**：调用
    `help()`、`help("fs")`、`help("fs ls")`、`help("fs stat")`、
    `help("fs set")`、`help("fs rm")`，并执行 `ipab fs --help` 与各子命令
    `--help`。
  - **预期结果**：根帮助包含 `fs` 分组；`fs` 帮助列出
    `ls`/`stat`/`set`/`rm`；各子命令帮助包含对应选项说明且退出码为 `0`。

- **TC-C2：参数解析与前端语法校验（退出码 `2` / `INVALID_ARGUMENT`）**
  - **前置条件**：构造合法 `cidA`、`cidB` 字符串与未配置默认 Swarm 的空
    `stateDir`。
  - **操作步骤**：依次调用 `parse`／CLI 入口校验：
    1. 位置参数个数错误：`["fs", "stat"]`、`["fs", "set", "a"]`、`["fs", "set", "a", cidA, "extra"]`、
       `["fs", "rm"]`、`["fs", "rm", "a", "extra"]`、`["fs", "ls", "a", "extra"]`；
    2. 非法路径：`["fs", "set", "/", cidA]`、`["fs", "rm", "/"]`、`["fs", "set", "a/b/", cidA]`、
       `["fs", "ls", "../escape"]`；
    3. 非法 CID：`["fs", "set", "a", "not-a-cid"]`、`["fs", "set", "a", cidA, "--expect", "bad"]`、
       `["fs", "rm", "a", "--expect", "bad"]`；
    4. 互斥选项：`["fs", "set", "a", cidA, "--expect", cidB, "--replace"]`、
       `["fs", "ls", "--refresh", "--no-refresh"]`、`["fs", "stat", "a", "--refresh", "--no-refresh"]`、
       `["fs", "ls", "--force", "--no-force"]`；
    5. 未传 `--swarm` 且无默认 Swarm 时执行 `fs ls`。
  - **预期结果**：上述全部场景均拒绝执行，抛出 `INVALID_ARGUMENT` 且退出码为
    `2`。

- **TC-C3：`ipab fs ls` 与 `ipab fs stat` 文本与 `--json` 输出契约**
  - **前置条件**：准备临时 `stateDir` 下的 `local`
    Swarm（空根目录 + 写入嵌套路径与 Bundle 目录后）、mock 旧版 v6
    Swarm，以及返回 `truncated: true, skippedSubtrees: 2` 的 mock 列表结果。
  - **操作步骤**：
    1. 对空目录执行 `fs ls`；
    2. 对非空目录分别执行
       `fs ls`、`fs ls --all`、`fs ls --recursive`、`fs ls --json`；
    3. 对截断场景执行 `fs ls --recursive`；
    4. 对旧版 v6 Swarm 执行 `fs ls` 与 `fs stat`；
    5. 对 v7 目录与文件执行 `fs stat PATH` 与 `fs stat --json PATH`。
  - **预期结果**：
    - 步骤 1：`stdout` 为 `No entries.\n`，退出码 `0`；
    - 步骤 2：非递归每行 `<name>\t<cid>\t<size-or-kind>`，递归每行
      `<path>\t...`，`--all`
      包含受保护根元数据，`--json` 可解析且字段严格符合 `SwarmFsListResult`；
    - 步骤 3：诊断提示仅输出至 `stderr`，不污染 `stdout`；
    - 步骤 4：旧版虚拟目录在 `fs ls` 中显示 `<dir>`，`fs stat` 标注
      `legacy (read-only virtual)`；
    - 步骤 5：`fs stat` 输出多行
      `Path`/`CID`/`Kind`/`Size`/`Bundle`/`Entries`/`Swarm`/`Snapshot`，
      `--json` 严格符合 `SwarmFsStatResult`。

- **TC-C4：`ipab fs set` 与 `ipab fs rm` 文本与 `--json` 输出契约**
  - **前置条件**：临时 `stateDir` 下的 `local` Swarm，本地 store 已写入
    `cidA`、`cidB`。
  - **操作步骤**：
    1. 执行 `fs set docs/a <cidA>`；
    2. 重复执行 `fs set docs/a <cidA>`（幂等）；
    3. 执行 `--json fs set docs/a <cidB> --replace`；
    4. 执行 `fs rm docs/a` 与重建后执行 `--json fs rm docs/a`。
  - **预期结果**：
    - 步骤 1：`stdout` 匹配 `Set docs/a -> <cidA> (HEAD <headCid>)`，退出码
      `0`；
    - 步骤 2：`stdout` 匹配
      `Unchanged docs/a -> <cidA> (HEAD <headCid>)`，退出码 `0`；
    - 步骤 3：`stdout` 为合法 JSON，严格符合 `SetSwarmFsPathResult`；
    - 步骤 4：文本匹配 `Removed docs/a (was <cidB>, HEAD <headCid>)`，`--json`
      严格符合
      `RemoveSwarmFsPathResult`。

- **TC-C5：退出码矩阵（0 / 1 / 2 / 3）与资源清理保证**
  - **前置条件**：构造覆盖各类错误码的 `local`
    Swarm 与 mock 联网／旧版 Swarm 场景，并监听
    `readContext.finishRead` 与 `store.close`。
  - **操作步骤**：
    1. 分别触发成功与幂等 `set`（期望 `0`）；
    2. 分别触发
       `PROTECTED_PATH`、`UNSUPPORTED_SWARM_VERSION`、`CONTENT_NOT_FOUND`、
       `PATH_NOT_FOUND`、`NOT_A_DIRECTORY`、`PIVOT_PIN_FAILED`、`HEAD_UNCONFIRMED`、
       `PIN_STALE`、`OPERATION_FAILED`（期望 `1`）；
    3. 触发 `INVALID_ARGUMENT`（期望 `2`）；
    4. 分别触发 `fs set` 冲突、`fs set --expect` 不匹配、`fs rm --expect`
       不匹配／缺失（期望 `3`）；
    5. 在 `fs ls` 与 `fs stat` 的成功与失败路径分别检查清理钩子调用。
  - **预期结果**：所有退出码严格匹配 `0` / `1` / `2` / `3`；`fs ls` 与 `fs stat`
    无论成功或抛错均在
    `finally` 中调用 `readContext.finishRead` 与 `closeStore`。

---

## 3. 覆盖率关注点与执行命令

### 3.1 覆盖率重点分支（满足全局 90% 阈值）

仓库 `vitest.config.ts` 对 `statements`、`branches`、`functions`、`lines`
四项指标强制执行
**90%** 阈值，编写用例时需重点覆盖以下高风险分支：

1. **`apps/cli/src/unixfs-tree.ts`**：
   - `applyUnixfsMutations` 空批次快路径、段字典序 `compareSegments`
     冲突边界（`a` / `a-b` / `a/b`）、幂等 no-op 跳过
     `store.put`、空父目录级联裁剪与根目录不裁剪；
   - `walkUnixfsTree` 的 `skipRootFiles`、非空 `prefix`、`maxDepth`/`maxNodes`
     截断与离线不可达子节点分支。
2. **`apps/cli/src/swarm-fs.ts`**：
   - `normalizeSwarmFsPath` 全部非法字符／保留段／尾斜杠／超长路径分支与
     `protectedRootNames`（v7 vs 旧版）；
   - `readSwarmFsSnapshot` / `listSwarmFsPath` / `statSwarmFsPath` 的
     `local`、联网 `local-first`
     缓存命中、cache-miss 自动单次刷新、`--no-refresh`、`ensureLocalSource`
     按需拉取，以及旧版 v2–v6 虚拟目录／叶节点／错误分支；
   - `commitSwarmPaths` 的 `noop` 早退、`!applied.changed`
     早退、412 重试与耗尽、`PIVOT_PIN_FAILED`／`HEAD_UNCONFIRMED`／`PIN_STALE`、自定义
     `messages`、`recursiveRoots` vs
     `retainedRecursive`、`refreshAfterCommit: false` 与
     `allowLegacyNames: true`。
3. **`apps/cli/src/cli.ts`**：
   - `fs ls|stat|set|rm` 的参数校验错误分支、空目录 `No entries.`、截断 `stderr`
     提示、旧版 `<dir>` 与 `legacy (read-only virtual)` 标注、`Unchanged`
     幂等文案、`--json` 输出与 `finally` 资源清理。

### 3.2 执行命令与验收门禁

1. **开发期定向测试**：
   ```powershell
   pnpm --filter @ipab/cli exec vitest run test/unixfs-tree.test.ts test/swarm-fs.test.ts test/fs-cli.test.ts
   ```
2. **包级覆盖率检查**（确认四项覆盖率均 ≥ 90%）：
   ```powershell
   pnpm --filter @ipab/cli test-coverage
   ```
3. **提交前仓库级全量门禁**（涵盖 `typecheck`、`lint`、`format-check`、`test` 与
   `test-coverage`，确保既有测试零回归）：
   ```powershell
   pnpm check
   ```

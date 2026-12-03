# 测试范围：Swarm UnixFS 操作层与 `ipab fs` 命令

## 1. 基线与验证目标

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `83ba3dfcad904044c4afa3826a33e95196cee0ed`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `6f06b21f5b00673653bb5312edda3dd7aff0b22a`）
- **验证目标**：围绕三层架构（`apps/cli/src/unixfs-tree.ts`、
  `apps/cli/src/swarm-fs.ts`、`apps/cli/src/cli.ts`），通过纯单元测试、操作层模拟测试与
  CLI 契约测试，全面验证批量原子 UnixFS 树变换、v7 根元数据保护、旧版 v2–v6
  只读虚拟视图与写入拒绝、`local` Swarm 与联网 Swarm（Pivot Receipt + 412 CAS
  重试）事务提交、`commitSwarmPaths` 下游衔接原语以及 `ipab fs`
  命令族的语法、输出与退出码，并确保既有门禁与
  90% 全局覆盖率零回归。

---

## 2. 分层测试范围与核心必测场景

### 2.1 Layer 0：纯 UnixFS 树批量原语与有界遍历（`apps/cli/test/unixfs-tree.test.ts`）

基于本地 `IpfsStore`
的纯单元测试（`tags: ["unit"]`），无 Swarm、HEAD 或网络依赖，覆盖
`unixfs-tree.ts` 新增与保留的导出：

1. **`applyUnixfsMutations` 批量原子变换与不变量**：
   - **空批次快路径**：`mutations = []` 时直接返回
     `{ newRootCid: rootCid.toV1(), changed: false, createdDirCids: [], removedCids: empty }`，不触发任何
     `store` 读／写；
   - **同批混合 `set` +
     `delete`**：一次提交中同时写入多条深层路径并删除其他路径，返回正确的
     `newRootCid`、`changed: true`、去重且按根优先前序排列的
     `createdDirCids`（无中间废弃目录块）与
     `removedCids`；
   - **路径重复与祖先／后代前缀冲突检测（先验失败）**：
     - 同一路径重复（`set`/`set`、`set`/`delete`、`delete`/`delete`）抛
       `HostError`；
     - 严格祖先／后代前缀冲突（如 `a` 与 `a/b`，覆盖
       `set`/`set`、`set`/`delete`、`delete`/`delete`）在写入任何目录块之前全部拦截；
     - **相似名称防误判**：按段字典序比较，验证 `a` 与 `a-b`、`a/b` 与
       `a/b-c` 共存时不误判为前缀冲突；
   - **目标块预解析失败原子性**：批次中任一 `set` 的 `targetCid` 在本地
     `IpfsStore`
     缺失时，在写入任何目录块之前即失败，不留下半成品目录块；
   - **空父目录级联裁剪与根 `/` 保护**：
     - 删除叶节点导致多级祖先目录变空时，自底向上级联裁剪全部空父目录；
     - 当根目录自身变为无子链接时，**永不裁剪根目录**，仍写入合法空目录块；
   - **结构性错误边界**：
     - `set` 路径途经非 `dag-pb` 或非目录祖先节点时抛出明确 `HostError`；
     - `delete` 不存在的路径或途经非目录祖先时抛出明确 `HostError`；
   - **幂等 no-op 不写块**：覆盖为完全相同的 `CID` 与 `Tsize` 时返回
     `changed: false` 且 `createdDirCids: []`，不调用 `store.put`；
   - **无关兄弟子树不读取不变量**：根或祖先目录下挂载缺失本地块的离线兄弟 CID 时，对其他分支执行批量
     `set`/`delete` 不触碰也不读取兄弟子树，且完整保留原兄弟链接。
2. **`listUnixfsDirectoryLinks` 单块列举**：
   - 正确返回直接子链接及其 `tsize`，不拉取任何子块（离线子节点存在时仍成功）。
3. **`walkUnixfsTree` 纯 FS 有界遍历**：
   - **不折叠 `.bundle.yaml`**：遇到含 `.bundle.yaml` 的目录时继续按纯 UnixFS
     结构遍历其内部文件（与 `walkUnixfsNames` 的语义明确区分）；
   - **`skipRootFiles` 与
     `prefix`**：根目录按集合跳过指定保留元数据文件（传空集时全部保留），非空
     `prefix` 正确拼接输出路径；
   - **深度与节点上限截断**：超出 `maxDepth` 或 `maxNodes` 时设置
     `truncated: true` 并准确统计 `skippedSubtrees`；
   - **不可达子节点处理**：子块缺失时不伪造错误类型，按契约记录跳过／未知状态。
4. **既有原语回归**：
   - `setUnixfsPath`、`deleteUnixfsPath`、`resolveUnixfsPath`、`listUnixfsDirectory`、`walkUnixfsNames`
     的既有签名、返回值与错误语义保持不变。

### 2.2 Layer 1：Swarm UnixFS 操作层（`apps/cli/test/swarm-fs.test.ts`）

采用独立临时 `stateDir` + 真实本地 `IpfsStore`／SQLite `local` Swarm + mock
远端 Pointer／Kubo RPC／Pivot
Receipt 的单元测试与工作流模拟测试（`tags: ["unit"]`），覆盖
`swarm-fs.ts` 全部核心路径：

1. **路径规范化与 v7 根元数据保护（`normalizeSwarmFsPath` / `protectedRootNames`
   / `assertWritableSwarmFsPath`）**：
   - 合法路径：`allowRoot: true` 时接受 `""`、`"/"`、`"."`
     归一化为根；剥离至多一个前导 `/`；`allowTrailingSlash: true`
     时剥离至多一个尾随 `/`；
   - 非法路径：拒绝连续斜杠 `//`、反斜杠 `\`、`%`、控制字符、`:*?"<>|`、`.`/`..`
     路径段、段尾 `.` 或空格、超过 1024 字符以及 `allowRoot: false`
     下的根路径，抛出 `INVALID_ARGUMENT`（退出码 `2`）；
   - **v7 根元数据保护**：对 `.bundle.yaml`、`root.typeFile`（默认
     `.bundle-type.yaml`）、`root.entryFile`（默认
     `swarm-root.json`）的精确写入／删除，以及将其作为一级目录前缀（如
     `.bundle.yaml/foo`）均抛出 `PROTECTED_PATH`（退出码 `1`）；
   - **非保留名不误拦**：v7 下的 `ipab` 及普通路径正常放行；旧版 v2–v6 快照
     `protectedRootNames` 返回空集。
2. **只读查询与快照上下文（`readSwarmFsSnapshot` / `statSwarmFsPath` /
   `listSwarmFsPath`）**：
   - **`local` Swarm（原生 v7）**：
     - 直读 SQLite HEAD 与本地
       `IpfsStore`，零网络请求，`virtual: false, readOnly: false, snapshotVersion: "v7"`；
     - `listSwarmFsPath`
       默认非递归（$O(\text{depth})$ 单块读取，不拉取子块，`kind: "unknown"`，`size: Tsize ?? null`）；根目录默认隐藏受保护元数据，传
       `all: true` 时显示并标记 `protected: true`；
     - `listSwarmFsPath({ recursive: true })` 调用 `walkUnixfsTree` 并透传
       `truncated`／`skippedSubtrees`；
     - `statSwarmFsPath` 正确识别 `directory`（含 `entryCount` 与不递归判定的
       `isBundle`）、`file`、`raw`、`cbor`、`other`；
     - 不存在路径抛 `PATH_NOT_FOUND`，对非目录节点执行 `ls` 抛
       `NOT_A_DIRECTORY`；
   - **联网 Swarm（v7）**：
     - `local-first` 缓存命中路径不发起网络请求；
     - 缓存命中但目标缺失且未传 `forceRefresh: false`
       时，自动执行单次强制刷新（`forceRefresh: true`）再确认；传
       `forceRefresh: false`（`--no-refresh`）时跳过网络刷新；
     - `shouldRefresh` 钩子触发单次刷新并返回完整 `SwarmFsSnapshotContext`（含
       `snapshot`、`rootCid`、`header`、`isV7`、`source`）；
     - 本地缺失 v7 子目录块时，经 `ensureLocalSource()` 按需拉起
       `lazyPrivateSource` 重试一次；
   - **旧版 Swarm（v2–v6）虚拟只读视图与写入拒绝**：
     - `listSwarmFsPath`（非递归）：在根与子前缀下基于 `snapshot.names`
       投影去重虚拟目录（`cid: null, kind: "directory"`）与叶条目（`kind: "link"`）；对叶 Name 执行
       `ls` 抛 `NOT_A_DIRECTORY`，缺失前缀抛 `PATH_NOT_FOUND`；
     - `listSwarmFsPath`（`recursive: true`）：按字典序返回匹配前缀的全部叶条目；
     - `statSwarmFsPath`：正确返回虚拟根（`cid: rootCid`）、已解析叶 Name（含块类型识别）、虚拟中间目录（`cid: null, kind: "directory", entryCount`），全部携带
       `virtual: true, readOnly: true, snapshotVersion: "legacy"`；
     - `setSwarmFsPath`／`removeSwarmFsPath` 在旧版 Swarm 上立即抛
       `UNSUPPORTED_SWARM_VERSION`（退出码 `1`），绝不隐式迁移或修改 HEAD。
3. **`commitSwarmPaths` 通用 HEAD CAS 事务原语**：
   - **`local` Swarm 提交**：经 `applyUnixfsMutations` + SQLite
     CAS 原子更新 HEAD 并维护 `LOCAL_SWARM_HOLD_OWNER`，跳过浅 CAR 与 Pivot
     Receipt；并发修改触发 412 时正常重试；
   - **联网 Swarm 提交（Pivot Receipt + 412 CAS 重试）**：
     - 正常路径：调用
       `provideShallowContent`、`invalidateSwarmHeader`、`writeNamesHead`（走
       `requestPivotWriteReceipt` →
       `head.writeWithReceipt`，以及单人自 Pivot 时回退 `head.write`）、提交后
       `swarmHeader(true)`，返回更新后的 `headCid`（来自 `writeNamesHead` 返回的
       `Variable`）与 `attempts`；
     - **412 CAS 重试**：模拟前 $k$ 次 `ScopeApiError(412)` 后成功，验证
       `attempt` 递增与最终成功；连续 `maxAttempts`（默认 8）次 412 后抛
       `OPERATION_FAILED`（`HEAD is busy`）；
     - **异常语义精确透传**：`PIVOT_PIN_FAILED`
       原样上抛且不改 HEAD；非 412 写 HEAD 失败抛
       `HEAD_UNCONFIRMED`；HEAD 成功但 `swarmHeader(true)` 失败抛
       `PIN_STALE`；支持自定义 `messages` 覆盖；
   - **下游衔接特性（服务 Idea 2 / Idea 3）**：
     - **planner 回调漂移感知**：412 重试期间远端 HEAD 快照变化（例如目标路径或
       `meta.*Path` 发生漂移），验证 `plan(ctx)` 每次重试均读取最新 `snapshot`
       并动态重算操作或中止；
     - **幂等早退**：`plan(ctx)` 返回 `{ kind: "noop" }` 或
       `applyUnixfsMutations` 返回 `changed: false` 时，直接返回
       `changed: false`，不调用 `provideShallowContent`、不请求 Pivot
       Receipt、不写 HEAD；
     - **`recursiveRoots` 与 `retainedRecursive`
       分离**：传入不同集合时，精确验证传给 `provideShallowContent` 的
       `recursiveRoots` 与 `retainedRecursive` 互不混淆，省略时默认取 `set`
       目标 CID 去重集合；
     - **`refreshAfterCommit: false`**：提交成功后跳过 `swarmHeader(true)`；
     - **`allowLegacyNames: true`**：允许在旧版 v2–v6 快照下通过 `legacyNames`
       或 `operations` 映射调用 `prepareNamesPublication`
       提交（确保后续领域命令兼容旧版 `publish ipab`）。
4. **单路径高层 API（`setSwarmFsPath` / `removeSwarmFsPath`）冲突矩阵**：
   - **`setSwarmFsPath` 本地块存在性预检**：目标 CID 块不在本地 `IpfsStore`
     时，在任何网络请求或锁操作前立即抛 `CONTENT_NOT_FOUND`（退出码 `1`）；
   - **`setSwarmFsPath` 冲突与幂等**：
     - 目标不存在 → 创建写入；
     - 目标已存在且 CID 相同（无论是否传 `--expect`/`--replace`）→ 幂等返回
       `changed: false`；
     - 目标已存在且 CID 不同、未传 `--expect`/`--replace` → 抛
       `EDIT_CONFLICT`（退出码 `3`）；
     - `--expect` 匹配 → 覆盖写入；`--expect` 不匹配（或路径不存在）→ 抛
       `EDIT_CONFLICT`（退出码 `3`）；
     - `--replace` → 覆盖写入；`--expect` 与 `--replace` 同传 → 语法错误（退出码
       `2`）；
   - **`removeSwarmFsPath` 冲突与裁剪**：
     - 删除已存在路径并自动裁剪空中间父目录（保留根 `/`），联网 Swarm 传
       `recursiveRoots: []`；
     - 路径不存在且未传 `--expect` → 抛 `PATH_NOT_FOUND`（退出码 `1`）；
     - 路径不存在且传 `--expect` → 抛 `EDIT_CONFLICT`（退出码 `3`）；
     - `--expect` 与当前 CID 不匹配 → 抛 `EDIT_CONFLICT`（退出码 `3`）。

### 2.3 Layer 2：`ipab fs` CLI 命令契约（`apps/cli/test/fs-cli.test.ts`）

通过调用 CLI 入口函数（`parse` / `performCli` 或仓库既有 CLI 测试夹具）对
`local` Swarm 与 mock
联网 Swarm 进行测试（`tags: ["unit"]`），覆盖 `cli.ts` 变更：

1. **命令注册与帮助输出**：
   - `ipab --help` 包含 `fs` 分组；`ipab fs --help` 与
     `ipab fs ls|stat|set|rm --help`
     正常输出帮助并返回退出码 `0`。
2. **参数解析与前端语法校验（退出码 `2` / `INVALID_ARGUMENT`）**：
   - 位置参数个数不足或过多（如 `fs stat` 缺参数、`fs set` 缺 CID、`fs rm`
     多参数）；
   - 非法路径（如
     `fs set / <cid>`、`fs rm /`、`fs set a/b/ <cid>`、`fs ls ../escape`）；
   - 非法 CID（`fs set a not-a-cid`、`fs set a <cid> --expect bad`、`fs rm a --expect bad`）；
   - 互斥选项：`fs set a <cid> --expect <old> --replace`、`fs ls --refresh --no-refresh`、`fs stat a --refresh --no-refresh`；
   - 未选定 Swarm 且无默认 Swarm。
3. **端到端命令执行与输出契约**：
   - **`ipab fs ls [PATH]`**：
     - 空目录文本输出 `No entries.`；
     - 非递归输出 `<name>\t<cid-or-dir>\t<size-or-kind>`，递归输出
       `<path>\t...`，旧版虚拟目录显示 `<dir>`；
     - `--all` 显示 v7 受保护根元数据文件；
     - `truncated: true` 或 `skippedSubtrees > 0` 时仅向 `stderr`
       输出诊断提示而不污染 `stdout`；
     - `--json` 输出完整合法 JSON，字段严格符合 `SwarmFsListResult`；
   - **`ipab fs stat PATH`**：
     - 文本输出多行键值摘要（含
       `Path`/`CID`/`Kind`/`Size`/`Bundle`/`Entries`/`Swarm`/`Snapshot`，旧版标注
       `legacy (read-only virtual)`）；
     - `--json` 输出严格符合 `SwarmFsStatResult`；
   - **`ipab fs set PATH CID`**：
     - 变更时文本输出 `Set <path> -> <cid> (HEAD <headCid>)`，幂等未变更时输出
       `Unchanged <path> -> <cid> (HEAD <headCid>)`；
     - `--json` 输出严格符合 `SetSwarmFsPathResult`；
   - **`ipab fs rm PATH`**：
     - 文本输出 `Removed <path> (was <removedCid>, HEAD <headCid>)`；
     - `--json` 输出严格符合 `RemoveSwarmFsPathResult`。
4. **退出码矩阵与资源清理**：
   - 覆盖退出码
     `0`（成功／幂等）、`1`（`PROTECTED_PATH`、`UNSUPPORTED_SWARM_VERSION`、`CONTENT_NOT_FOUND`、`PATH_NOT_FOUND`、`NOT_A_DIRECTORY`、`PIVOT_PIN_FAILED`、`HEAD_UNCONFIRMED`、`PIN_STALE`、`OPERATION_FAILED`）、`2`（`INVALID_ARGUMENT`）、`3`（`EDIT_CONFLICT`）；
   - 验证 `fs ls`／`fs stat` 在成功与异常路径均通过 `finally` 释放
     `readContext.finishRead` 与 `closeStore`。

---

## 3. 明确不纳入本 Idea 的测试范围

- **真实 Docker 多节点组网与真实外部 Kubo／Pivot 网络 E2E**：联网 Swarm 的 Pivot
  Receipt、浅 CAR 与 412
  CAS 重试在本 Idea 中通过可控 mock 覆盖，不引入真实 Docker 或远端网络依赖；
- **现有领域命令迁移与回归重构**（`publish`、`register`、`templates`、`unpublish`、`skills`）：本 Idea 不改动其实现，领域命令迁移至
  `swarm-fs.ts` 的专项测试归属 Idea
  2（`commands-on-unixfs`，`202612031208d54f`）；本 Idea 仅通过既有全量测试保障零回归；
- **Skills 目录拆分与 Bundle 类型 Skill 关联**（`ipab/skills/global/`、`ipab/skills/types/`）：归属 Idea
  3（`bundle-type-skill-association`，`202612031208b041`）；
- **旧版 Swarm（v2–v6）隐式迁移**：本 Idea 明确不做隐式迁移，仅验证只读虚拟视图与写入拒绝；
- **CLI 多路径批量提交语法**与 **`ipab fs set`
  本地文件／目录自动打包**：非本 Idea 功能范围；
- **412 CAS 重试产生的孤儿目录块后台 GC**：沿用既有 `ipab store gc`
  契约，不在本 Idea 新增后台回收逻辑与测试。

---

## 4. 测试层级、文件规划与质量门禁

### 4.1 测试层级与文件规划

| 层级                        | 测试文件                                    | Vitest Tag | 核心职责与运行方式                                                                                                                |
| --------------------------- | ------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Unit（Layer 0）             | `apps/cli/test/unixfs-tree.test.ts`（修改） | `unit`     | 纯 `IpfsStore` UnixFS 批量原子变换、冲突检测、空父目录裁剪、兄弟子树不读取与 `walkUnixfsTree`                                     |
| Unit / Mock（Layer 1）      | `apps/cli/test/swarm-fs.test.ts`（新增）    | `unit`     | `local` Swarm、mock 联网 Swarm（Pivot Receipt + 412 CAS 重试）、根元数据保护、v2–v6 虚拟视图、`commitSwarmPaths` planner 回调契约 |
| Mock / Local CLI（Layer 2） | `apps/cli/test/fs-cli.test.ts`（新增）      | `unit`     | `ipab fs ls/stat/set/rm` 命令解析、互斥选项、文本与 `--json` Schema、退出码 0/1/2/3 与上下文清理                                  |

### 4.2 验证命令与通过标准

1. **开发期定向回归**：
   ```powershell
   pnpm --filter @ipab/cli exec vitest run test/unixfs-tree.test.ts test/swarm-fs.test.ts test/fs-cli.test.ts
   ```
2. **提交前仓库级全量门禁**：
   - 运行根目录 `pnpm check`（涵盖 `typecheck`、`lint`、`format-check`、`test`
     与 `test-coverage`）；
   - **覆盖率门禁**：保持 `@ipab/cli` 及全仓既有 **90%**
     全局覆盖率阈值（statements / branches / functions /
     lines 四项指标全部达标），严禁放宽阈值、跳过既有测试或排除新增源码；
   - **既有测试零回归**：`swarm`、`publish`、`register`、`templates`、`skills`
     等现有测试套件全部通过；
   - **资源隔离与清理**：所有新增测试使用独立临时目录（如
     `.cache/<test>-<uuid>`），并在 `try/finally` 或 `afterEach` 中关闭
     `IpfsStore` 与清理临时文件，无并发污染。

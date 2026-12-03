# 技术规格：将现有领域命令映射到 Swarm UnixFS 操作层

## 1. 基线、上游对齐与核心决策

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)
- **前置调研**：[research-scope/Spec.md](../research-scope/Spec.md)
- **权威上游技术规格**：[`swarm-unixfs-layer` (`202612031208301a`) technical-spec/Spec.md](../../202612031208301a/technical-spec/Spec.md)
- **核心设计目标**：
  1. 在不改变任何对外 CLI 语法、退出码、`HostError.code`、错误文案风格、`--json`
     输出、提交后刷新行为及 Store retention 边界的前提下，将 `publish`（含
     `unpublish`）、`register`、`templates`、`skills`（发现侧）统一迁移为构建在 Swarm
     UnixFS 操作层（`readSwarmFsSnapshot`、`commitSwarmPaths`、`listSubtreeNames`、`resolveSnapshotName`）之上的领域薄封装。
  2. 彻底消除 `apps/cli/src/swarm.ts` 中重复的 8 次 HEAD
     CAS 循环、`prepareV7PathSet`/`prepareV7PathDelete` 以及 5 处
     `localHeader` + `lazyPrivateSource` + `swarmHeader` 缓存预热样板。
  3. 通过依赖倒置拆分 `swarm-fs-core.ts` 与 `swarm-fs.ts`，保证 `swarm.ts` 与
     `swarm-fs.ts` 之间**零循环依赖**，且对
     `cli.ts`、`skills.ts`、`templates.ts`
     及现有 20 个单测文件的导入路径保持 100% 兼容。
- **范围边界（明确不做）**：
  - 不修改 `ipab publish`、`ipab register`、`ipab templates`、`ipab skills`
    的 CLI 语法、参数、退出码或 `--json` Schema；
  - 不修改 `apps/cli/src/skills.ts` 中 `skills sync`
    的本机安装逻辑、账本（`installations.json`）与安全路径校验；
  - 不引入 `ipab/skills/global/` 与 `ipab/skills/types/`
    目录拆分或 Bundle 类型 Skill 关联（留待 `202612031208b041`）。

---

## 2. 零循环依赖模块拆分与重构架构

### 2.1 循环依赖成因与方案选型

在 Idea
1（`202612031208301a`）中，依赖方向为单向：`cli.ts → swarm-fs.ts → swarm.ts`。但进入本 Idea 后，`swarm.ts`
内的四大领域命令需要调用 `readSwarmFsSnapshot` 与 `commitSwarmPaths`；若
`swarm.ts` 直接导入 `swarm-fs.ts`，将形成 `swarm.ts ↔ swarm-fs.ts` 循环依赖。

对比三种拆分方案：

- **方案 A（将 `swarmHeader`/`pointer`/`writeNamesHead`/`readSnapshot` 等下沉至
  `swarm-head.ts`）**：上述函数传递依赖 `swarm.ts`
  内约 40 个私有实现（成员缓存、审批校验、Pivot
  RPC、Kubo 源、快照编解码），强行搬迁会产生数千行大面积移动，风险高。
- **方案 B（将四大领域命令迁出 `swarm.ts` 且不再由 `swarm.ts` 导出）**：会破坏
  `cli.ts`、`skills.ts` 以及 20 个既有测试文件的导入路径。
- **方案 C（依赖倒置：`swarm-fs-core.ts` 引擎 + `SwarmFsTransport` 接口 +
  `swarm-fs.ts` 公开门面，本规格采用）**：
  - 将 Idea 1 在 `swarm-fs.ts`
    中实现的纯 FS 逻辑（路径规范化、根元数据保护、v7/旧版只读投影、带 `planner`
    的 `commitSwarmPaths` 事务引擎）沉淀到
    `apps/cli/src/swarm-fs-core.ts`，仅通过 `SwarmFsTransport`
    接口接收底层 Swarm 传输能力；
  - `apps/cli/src/swarm.ts` 实现 `swarmFsTransport` 并调用
    `createSwarmFs(swarmFsTransport)`
    供四大领域命令使用，同时保留所有既有导出签名；
  - `apps/cli/src/swarm-fs.ts` 仅作为公开门面，绑定
    `createSwarmFs(swarmFsTransport)` 并原样导出 Idea 1 承诺的全部公开 API。

### 2.2 目标单向依赖图（零运行时循环）

```text
apps/cli/src/cli.ts              apps/cli/src/skills.ts / templates.ts
   │            │                            │
   ▼            ▼                            ▼
swarm-fs.ts ──► swarm.ts ◄───────────────────┘
   │               │
   ▼               ▼
   └──► swarm-fs-core.ts ──► unixfs-tree.ts + content-provider.ts
        (零运行时导入 swarm.ts / swarm-fs.ts)
```

> **类型导入隔离**：`swarm-fs-core.ts` 仅通过 TypeScript `import type` 引用
> `SwarmContext`、`SwarmHeader`、`Snapshot`、`Variable`、`Organization`（或将
> `BoundHead` 与 `SwarmFsTransport` 定义在 `swarm-fs-core.ts` 并由 `swarm.ts`
> 导入），运行时模块依赖严格构成 DAG，无任何环路。

### 2.3 `SwarmFsTransport` 与纯辅助函数归属

1. **由 `swarm.ts` 注入 `SwarmFsTransport` 的底层传输原语（保留在
   `swarm.ts`）**：
   ```ts
   export interface BoundHead {
     read(): Promise<Variable & { root: string; etag: string }>;
     write(root: string, cid: string, key: string): Promise<Variable>;
     writeWithReceipt(receipt: ScopeWriteReceipt): Promise<Variable>;
   }

   export interface SwarmFsTransport {
     pointer(context: SwarmContext, configUrl: string): Promise<BoundHead>;
     writeNamesHead(
       context: SwarmContext,
       url: string,
       head: BoundHead,
       root: string,
       cid: string,
     ): Promise<Variable>;
     readSnapshot(
       store: IpfsStore,
       rootCid: string,
       configUrl: string,
     ): Promise<Snapshot>;
     swarmHeader(
       context: SwarmContext,
       configUrl: string,
       force?: boolean,
       mode?: SwarmReadMode,
     ): Promise<SwarmHeader>;
     localHeader(
       context: SwarmContext,
       url: string,
     ): Promise<{ header: SwarmHeader; account: string } | undefined>;
     lazyPrivateSource(
       context: SwarmContext,
       url: string,
       account: string,
       basis: Organization,
     ): Promise<void>;
     invalidateSwarmHeader(context: SwarmContext, configUrl: string): void;
     prepareNamesPublication(
       context: SwarmContext,
       configUrl: string,
       current: Snapshot,
       names: Record<string, CID>,
       roots: Iterable<string>,
       retainedRoots?: Iterable<string>,
     ): Promise<string>;
     missingContent(cause: unknown): boolean;
   }
   ```
2. **从 `swarm.ts` 迁移至 `swarm-fs-core.ts`
   的纯快照／路径辅助函数**（`swarm.ts` 反向导入供非目标调用方如
   `resolveReference`、`pinNameSubscription`、`dependencies`、`syncPivotReplicationAndIndex`
   复用）：
   - `isV7Snapshot(snapshot: Snapshot): boolean`
   - `v7RootSkipFiles(snapshot: Snapshot): Set<string>`
   - `resolveSnapshotName(store: IpfsStore, snapshot: Snapshot, name: string): Promise<CID | undefined>`
   - `listSubtreeNames(store: IpfsStore, snapshot: Snapshot, prefix: string, flatOnly?: boolean): Promise<Array<{ name: string; cid: CID }>>`
3. **`ReadSwarmSnapshotOptions` 兼容增量项**：
   - 在 Idea 1 已定义的
     `{ mode?: "active" | "local-first"; forceRefresh?: boolean; shouldRefresh?: ... }`
     基础上，新增可选布尔项 **`preferLocalCache?: boolean`**（缺省时等于
     `mode === "local-first"`）：
     - 当 `preferLocalCache === true` 且 `forceRefresh !== true` 时，优先尝试
       `localHeader` + 按需 `lazyPrivateSource` 预热，命中即直接返回缓存
       `header`；缓存未命中时仍按传入的 `mode`（`"active"` 或
       `"local-first"`）调用 `swarmHeader`。
     - 该增量完全向后兼容 Idea 1，且精确对齐 `swarmSkills` 与
       `resolveTemplateSelector` 原有的“优先热缓存命中、未命中走 `active`
       模式拉取”语义。

---

## 3. 四大领域命令精确映射设计

### 3.1 `publish` 与 `unpublish`

#### 3.1.1 `publish` / `publishContent`

- **领域薄封装保留职责（`swarm.ts`）**：
  1. 校验 `options.swarm` 非空（缺失抛
     `HostError("Publication requires a selected Swarm configuration URL or alias.")`）；
  2. 在本地 pin 前保留 `await pointer(context, options.swarm)`
     预检，确保未就绪或非法的 Swarm 在产生本地 pin 前即失败；
  3. 计算 `roots = await dependencies(context.store, content)` 与
     `currentRoots = [...await currentDependencies(context.store, content)]`，调用
     `pinCid` 完成本地保护；
  4. `formalName(options.name)` 校验、`options.snapshot && options.expect`
     互斥校验（`HostError("Snapshots cannot replace an occupied Name.")`）、`expected = options.expect ? CID.parse(options.expect).toV1().toString() : undefined`；
  5. `openBundle(CID.parse(content))`
     判定直连类型（`appSchemaCid`、`swarmMetaSchema`、`legacySwarmMetaSchema`）或
     `--snapshot`，其余包装为 `artifactType` JSON
     Bundle（`{ value: content, ...(expected ? { previous: expected } : {}), timestamp }`）得到
     `candidate`；
  6. 显式构造分离的两个保留集合：
     - `recursiveRoots`（即 `roots`）：`dependencies(content)` ∪ `{ candidate }`
       ∪ `dependencies(expected)`（若 `expected` 存在）；
     - `retainedRecursive`（即 `retained`）：`{ candidate }` ∪
       `dependencies(expected)`（若 `expected` 存在）——**不包含**被包装前的独立
       `content` 依赖，严格延续既有 retention 语义。
- **委托给 `swarmFs.commitSwarmPaths`**：
  - 参数：`{ allowLegacyNames: true, refreshAfterCommit: true, plan, messages }`；
  - **`plan(ctx)`**：
    1. 若传入 `nameForSnapshot`（供 `setSwarmTemplate` 复用）：计算
       `name = await nameForSnapshot(ctx.snapshot)`；若
       `resolvedName !== undefined && resolvedName !== name`，抛出：
       `HostError("Template Meta path changed during publication; inspect and retry. Content remains pinned.", 3, "EDIT_CONFLICT", "publication")`；
    2. `const existing = (await ctx.resolve(name))?.toString();`
    3. 若 `existing !== expected`，抛出：
       `HostError(\`Edit conflict for ${name}; content ${content} remains
       pinned. Occupied Names require --expect EXACT_OLD_CID (the old Artifact
       CID when applicable); inspect the current Name before retrying.\`, 3,
       "EDIT_CONFLICT", "publication")`；
    4. 返回
       `{ kind: "commit", operations: [{ op: "set", path: name, targetCid: CID.parse(candidate) }], recursiveRoots: roots, retainedRecursive: retained, result: candidate }`。
  - **`messages`（精确还原既有错误文案）**：
    - `unconfirmed`:
      `` `HEAD publication unconfirmed: ${message(cause)}. Candidate ${candidate} remains retained; inspect HEAD before retry.` ``
    - `pinStale`:
      `` `Publication committed as ${candidate}, but its HEAD/subscription refresh failed: ${message(cause)}. Published content remains pinned; inspect HEAD and retry the affected Name pin.` ``
    - `headBusy`: `` `HEAD is busy; candidate ${candidate} remains retained.` ``
- **旧版 `publish ipab` 与根元数据保护兼容性**：
  - `allowLegacyNames: true` 使 v2–v6 旧版快照走 `prepareNamesPublication`
    分支，且 `protectedRootNames(snapshot)` 在非 v7 下为空集，因此
    `ipab publish ipab META_SOURCE --expect OLD_META_CID` 100% 保持原行为；
  - 在 v7 快照下，`protectedRootNames` 仅拦截
    `.bundle.yaml`、`root.typeFile`、`root.entryFile` 及其一级前缀，不会误拦
    `ipab` 或普通业务路径；
  - 当 `--snapshot` 或直连发布相同 CID 且 `existing === candidate`
    时，`applyUnixfsMutations` 返回 `changed: false` 幂等早退并返回
    `candidate`，避免无意义的 HEAD 写入。
- **CLI 输出契约（`cli.ts` 零改动）**：`stderr` 本地保护提示、`--json`
  `{ cid, contentCid }`、文本 `cid` 保持完全不变。

#### 3.1.2 `unpublish` 迁移与一致性修复决策

- **处置决策**：**保留导出并迁移至 `commitSwarmPaths`**（不删除，因
  `local-swarm.test.ts` 与 `swarm-workflow.test.ts` 存在直接导入与单测覆盖）。
- **顺带修复的不一致缺陷**：原 `unpublish` 直接调用 `head.write`，绕过了
  `writeNamesHead`（缺失 `state-pin-*` 私有锁与 Pivot Write Receipt）。迁移至
  `commitSwarmPaths({ allowLegacyNames: true, refreshAfterCommit: true })`
  后，统一经由 `writeNamesHead` 提交（单人自 Pivot 或 `confirmPublication`
  时行为兼容，联网多成员 Swarm 获得完整 Pivot Receipt 保护）。
- **精确错误契约保留**：
  - 缺少 `options.swarm` →
    `HostError("Unpublish requires a selected Swarm configuration URL or alias.")`；
  - `plan(ctx)` 中 `!old` → `HostError(\`Name "${name}" is missing; nothing was
    removed.\`)`（退出码 `1`）；
  - `old !== expected` → `HostError(\`Edit conflict for ${name}; --expect must
    match the exact old Name target CID.\`, 3, "EDIT_CONFLICT",
    "publication")`；
  - `operations: [{ op: "delete", path: name }]`，`recursiveRoots: []`，`retainedRecursive: []`，`result: { name, targetCid: old }`；
  - `messages` 保留
    `Unpublish unconfirmed: ...`、`Unpublish committed, but HEAD/subscription refresh failed: ...`
    与 `HEAD is busy; retry unpublish.`。

---

### 3.2 `register`

#### 3.2.1 只读与 Daemon 同步

| 函数                                                    | 映射方式                                                                                                                                                                                                                                                                                                                        | 保留的领域契约                                                                                                                                            |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `registryAssociations(context, header)`                 | 复用 `swarm-fs-core.ts` 导出的 `listSubtreeNames(..., meta.registryPath, true)`                                                                                                                                                                                                                                                 | `assertNamesRegistry`、`swarmMeta`、`exactCid(schemaCid, true) === schemaCid` 校验、`createAssociation(schemaCid, cid, ["%"])`、按 `schemaCid` 字典序排序 |
| `swarmRegistrations(context, configUrl)`                | 调用 `swarmFs.readSwarmFsSnapshot(context, configUrl, { mode: "active", shouldRefresh: (c) => !hasMeta(c.snapshot) })` 后调用 `registryAssociations`                                                                                                                                                                            | 缓存缺 Meta 时自动单次强制刷新                                                                                                                            |
| `swarmAssociation(context, configUrl, schemaCid, mode)` | 调用 `swarmFs.readSwarmFsSnapshot(context, configUrl, { mode, preferLocalCache: mode === "local-first", shouldRefresh })`：缓存下缺 Meta 或未找到关联时触发单次强制刷新；查找逻辑在 v7 下走 `resolveSnapshotName(..., formalName(\`${meta.registryPath}/${schemaCid}\`))`（$O(\text{depth})$），旧版回退 `registryAssociations` | 完整保留 `active` / `local-first` 模式差异与 cache-miss 单次刷新（最多 1 次刷新，闭包缓存命中结果避免重复解码）                                           |
| `syncSwarmRegistry(context, configUrl, header)`         | 复用 `registryAssociations` 与 `isV7Snapshot`（来自 `swarm-fs-core.ts`）                                                                                                                                                                                                                                                        | 保留逐项 `appSchemaCid` 校验、v7 `retainDirect` + `confirmDirectRetained`（owner `daemon-registry:<sha256>`）与 `retainDaemonRoots`                       |

#### 3.2.2 写入与删除（`setSwarmAssociation` / `removeSwarmAssociation` / `editSwarmAssociation`）

- **领域前置校验（保留在 `swarm.ts`）**：
  - `setSwarmAssociation` 强制
    `value.argv.length === 1 && value.argv[0] === "%"`；
  - `removeSwarmAssociation` 执行 `exactCid(schemaCid, true)`；
  - `editSwarmAssociation` 先执行 `await pointer(context, configUrl)`，再校验
    `association.appCid` 的 `openBundle.schemaKey === appSchemaCid.toString()`
    并收集 `roots = await dependencies(context.store, association.appCid)`。
- **委托给 `swarmFs.commitSwarmPaths`**：
  - 参数：`{ allowLegacyNames: true, refreshAfterCommit: false, plan, messages }`；
  - **关键差异保留**：
    1. **`refreshAfterCommit: false`**：提交成功后**不**调用
       `swarmHeader(context, configUrl, true)`，绝不引入 `PIN_STALE` 错误阶段；
    2. **幂等 no-op**：`set` 时若 `oldCid === association.appCid`，返回
       `{ kind: "noop", result: undefined }`，直接早退不写 HEAD；
    3. **冲突退出码为 `1`（非 `3`）**：
       - `set` 且 `oldCid && !replace` →
         `throw new HostError("Schema has another association; use --replace.")`（退出码
         `1`、`OPERATION_FAILED`）；
       - `remove` 且 `!oldCid` →
         `throw new HostError("No association exists for this Schema. Run ipab register list --swarm URL_OR_ALIAS.")`（退出码
         `1`、`OPERATION_FAILED`）；
    4. **错误文案**：
       - `unconfirmed`:
         `` `Registry publication unconfirmed for ${url}: ${message(cause)}. Inspect the Swarm registry before retry.` ``
       - `headBusy`: `` `HEAD is busy for ${url}; retry the registry edit.` ``
  - `cli.ts` 多 `--swarm` 顺序编排、`snapshotLocalBundle`、`Completed Swarms`
    错误包装与 `--json` `{ swarms: [...] }` 零改动。

---

### 3.3 `templates`

#### 3.3.1 只读与 Daemon 同步

| 函数                                                    | 映射方式                                                                                                                                                                                                                                                                           | 保留的领域契约                                                                                                                                        |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swarmTemplates(context, configUrl, selector?)`         | 调用 `swarmFs.readSwarmFsSnapshot(context, configUrl, { mode: "local-first", shouldRefresh })`：缓存下缺 Meta 或指定 `selector` 未命中时单次强制刷新；无 `selector` 时调用 `listSubtreeNames(..., meta.templatePath, false)`（保留 `stopAtBundle: true` 与多级路径如 `team/node`） | `templateName(selector)` 校验、`templateEntry` 解包 `artifactValue` + `inspectTemplate` 精确类型校验                                                  |
| `resolveTemplateSelector(context, selector, configUrl)` | 调用 `swarmFs.readSwarmFsSnapshot(context, configUrl, { mode: "active", preferLocalCache: true, shouldRefresh })`：缓存缺 Meta 或路径未命中时单次强制刷新；命中后返回 `artifactValue(context.store, target.toString())`                                                            | 保留 `formalName(selector)` 与未找到时的 `Template Name "${name}" was not found after refreshing HEAD.`                                               |
| `syncSwarmTemplates(context, configUrl, header)`        | 复用 `listSubtreeNames(..., meta.templatePath, false)` 与 `isV7Snapshot`                                                                                                                                                                                                           | 保留 `artifactValue` + `inspectTemplate` 校验、v7 `retainDirect` + `confirmDirectRetained`（owner `daemon-templates:<sha256>`）与 `retainDaemonRoots` |

#### 3.3.2 写入与删除（`setSwarmTemplate` / `removeSwarmTemplate`）

- **`setSwarmTemplate`**：保持 `templateName(selector)` → `pointer` 预检 →
  `templatePublicationSource` → `inspectTemplate` → 委托
  `publishContent(..., nameForSnapshot)`（由 `publishContent` 内部经
  `commitSwarmPaths` 执行）；每次 CAS 尝试通过 `nameForSnapshot` 重算
  `meta.templatePath`，路径漂移抛出退出码 `3`／`EDIT_CONFLICT`。
- **`removeSwarmTemplate`**：完全迁至
  `swarmFs.commitSwarmPaths({ allowLegacyNames: true, refreshAfterCommit: true, plan, messages })`：
  - 闭包维护 `let basis: string | undefined`；
  - `plan(ctx)`：
    1. 读取 `meta = await swarmMeta(context, { snapshot: ctx.snapshot })`，拼装
       `name = formalName(\`${meta.templatePath}/${selector}\`)`；
    2. 若 `basis !== undefined && basis !== name` → 抛
       `HostError("Template Meta path changed during removal; inspect and retry.", 3, "EDIT_CONFLICT", "publication")`；
    3. `old = (await ctx.resolve(name))?.toString()`；
    4. `!old` → 抛 `HostError(\`Template Name "${name}" is missing; nothing was
       removed.\`)`（退出码 `1`）；
    5. `old !== expected` → 抛 `HostError(\`Edit conflict for ${name}; --expect
       must match the exact old Name target CID.\`, 3, "EDIT_CONFLICT",
       "publication")`；
    6. 返回
       `{ kind: "commit", operations: [{ op: "delete", path: name }], recursiveRoots: [], retainedRecursive: [], result: { swarm: configUrl, templatePath: meta.templatePath, metaCid: metaCid(ctx.snapshot), selector, name, reference: formatNameReference(configUrl, name), targetCid: old } }`。
  - `messages` 保留
    `Template removal unconfirmed: ...`、`Template removal committed, but HEAD/subscription refresh failed: ...`、`HEAD is busy; retry the template removal.`。

---

### 3.4 `skills`（发现侧映射与本机安装边界）

- **`swarmSkills(context, configUrl, requested, owner)` 映射**：
  1. 首次读取调用
     `swarmFs.readSwarmFsSnapshot(context, configUrl, { mode: "active", preferLocalCache: true, shouldRefresh: (c) => !hasMeta(c.snapshot) })`；
  2. 保留两段式刷新循环（至多 1 次额外强制刷新）：若缓存命中且 `hasMeta`
     为真，完成枚举与校验后发现 `requested`
     中存在缺失项（`missing.length > 0 && ctx.source === "cache"`），调用
     `swarmFs.readSwarmFsSnapshot(context, configUrl, { mode: "active", forceRefresh: true })`
     重试一次；
  3. **Store Retention 边界 100% 保留**：
     - 直接消费 `ctx.isV7` 与 `metaCid(ctx.snapshot)`：v7 下执行
       `retainDirect(owner, [rootId])` +
       `confirmDirectRetained(owner, [rootId])`，旧版下执行
       `protect(metaCid(ctx.snapshot))`；
     - 通过
       `listSubtreeNames(context.store, ctx.snapshot, meta.skillPath, true)`
       获取全部子项后，将所有目标 CID 加入 `roots` 并执行
       `context.store.registerOwnerAsync(owner, [...roots])`；
     - 逐项调用 `artifactValue(context.store, target.toString(), protect)`
       保留 Artifact 链节点；
  4. **领域校验原样保留**：`meta.skillPath` 缺失时区分 `stateBundle`
     与旧版 Meta 两条精确提示文案、扁平路径检查（禁止子目录 `/`）、精确
     `skillSchema.cid` 校验、`skillIdentity`（`SKILL.md`
     frontmatter）校验与 Swarm 内重复 identity 拦截。
- **独立不变边界**：
  - `apps/cli/src/skills.ts`（`manageSkills`、`syncDaemonSkills`、`officialSkillsPort`、`installations.json`
    账本、`safeAncestors`、`pending`
    恢复、`--override-existing`、`skills-install:<hash>` retention）**零修改**；
  - 不提前引入 `ipab/skills/global/` 或 `ipab/skills/types/` 目录结构。

---

## 4. 重复样板清理清单与文件改动清单

### 4.1 将被删除／替代的重复样板清单（全部位于 `apps/cli/src/swarm.ts`）

| 清理项                             | 原实现位置／范围                                                                                     | 统一替代目标                                            |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `prepareV7PathSet`                 | `swarm.ts`                                                                                           | `swarm-fs-core.ts:commitSwarmPaths`（v7 `set` 分支）    |
| `prepareV7PathDelete`              | `swarm.ts`                                                                                           | `swarm-fs-core.ts:commitSwarmPaths`（v7 `delete` 分支） |
| 4 处手写 8 次 HEAD CAS 循环        | `publishContent`、`unpublish`、`removeSwarmTemplate`、`editSwarmAssociation`                         | `swarmFs.commitSwarmPaths(...)`                         |
| 5 处快照缓存预热与单次强制刷新样板 | `swarmSkills`、`resolveTemplateSelector`、`swarmTemplates`、`swarmAssociation`、`swarmRegistrations` | `swarmFs.readSwarmFsSnapshot(...)`                      |
| 4 个重复归属的纯快照／路径辅助函数 | `isV7Snapshot`、`v7RootSkipFiles`、`resolveSnapshotName`、`listSubtreeNames`                         | 迁入 `swarm-fs-core.ts` 单一真源，`swarm.ts` 导入复用   |

### 4.2 文件改动清单

| 文件路径                                                                     | 变更类型             | 变更摘要                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/swarm-fs-core.ts`                                              | 新增                 | 从 `swarm-fs.ts` 抽出纯 FS 引擎与 `createSwarmFs(transport)`、`SwarmFsTransport`、`BoundHead`、`isV7Snapshot`、`v7RootSkipFiles`、`resolveSnapshotName`、`listSubtreeNames`；在 `ReadSwarmSnapshotOptions` 中增加向后兼容的 `preferLocalCache?: boolean`。                                                                                                                                                                |
| `apps/cli/src/swarm-fs.ts`                                                   | 重构（公开契约不变） | 精简为薄门面：将 `swarm.ts` 导出的 `swarmFsTransport` 传入 `createSwarmFs`，原样导出 Idea 1 全部公开函数与类型。                                                                                                                                                                                                                                                                                                          |
| `apps/cli/src/swarm.ts`                                                      | 重构（公开契约不变） | 导出 `swarmFsTransport`；将 `publishContent`、`unpublish`、`editSwarmAssociation`、`swarmRegistrations`、`swarmAssociation`、`swarmTemplates`、`resolveTemplateSelector`、`removeSwarmTemplate`、`swarmSkills` 迁移至 `swarmFs`；删除 `prepareV7PathSet`/`prepareV7PathDelete` 与重复 CAS／刷新样板；非目标调用方改从 `swarm-fs-core.ts` 导入 `isV7Snapshot`/`v7RootSkipFiles`/`resolveSnapshotName`/`listSubtreeNames`。 |
| `apps/cli/src/cli.ts`、`apps/cli/src/skills.ts`、`apps/cli/src/templates.ts` | **无需改动**         | `swarm.ts` 与 `swarm-fs.ts` 保持 100% 导出与运行时契约兼容。                                                                                                                                                                                                                                                                                                                                                              |
| `apps/cli/test/commands-on-unixfs.test.ts`（或并入 `swarm-fs.test.ts`）      | 新增／补充           | 针对本次迁移补充边界回归测试（见第 5 节）。                                                                                                                                                                                                                                                                                                                                                                               |

---

## 5. 回归测试策略与回滚边界

### 5.1 既有测试基线（必须 100% 无修改通过）

- **`publish` /
  `unpublish`**：`swarm.test.ts`、`swarm-workflow.test.ts`、`local-swarm.test.ts`、`mvp-contract.test.ts`、`content-provider.test.ts`、`pivot-service-e2e.test.ts`、`kubo-pivot-e2e.test.ts`；
- **`register`**：`swarm-workflow-catalog.test.ts`、`swarm.test.ts`、`open.test.ts`、`mvp-contract.test.ts`；
- **`templates`**：`templates.test.ts`、`template-bundles.test.ts`、`template-presentation.test.ts`、`swarm-workflow-catalog.test.ts`；
- **`skills`**：`skills.test.ts`、`skills-cli.test.ts`、`skills-installer.test.ts`、`bundled-skills.test.ts`、`swarm-workflow-daemon.test.ts`；
- **底层 UnixFS 与
  `ipab fs`**：`unixfs-tree.test.ts`、`swarm-fs.test.ts`、`fs-cli.test.ts`、`swarm-meta.test.ts`。

### 5.2 新增针对性回归测试要点

1. **零循环依赖验证**：确保 TypeScript 严格编译与模块加载顺序无循环引用（`swarm-fs-core.ts`
   独立导入测试，不触发 `swarm.ts` 加载）。
2. **`publish` 语义细节**：
   - `recursiveRoots` 与 `retainedRecursive` 分离断言（Artifact 包装发布时
     `provideShallowContent` 收到完整 `roots` 与精简 `retained`）；
   - 旧版 v2–v6 `ipab publish ipab META_SOURCE --expect OLD_META_CID`
     不被 v7 根元数据保护误拦；
   - `unpublish` 在联网 Swarm 下走 `writeNamesHead`（触发 Pivot
     Receipt／`confirmPublication` 而非绕过）。
3. **`register` 语义细节**：
   - 冲突时返回退出码 `1`／`OPERATION_FAILED`（非 `3`）；
   - 幂等 `set`（`oldCid === appCid`）不触发 HEAD 写入与浅 CAR；
   - 提交成功后不触发 `swarmHeader(..., true)` 刷新。
4. **`templates` 语义细节**：
   - CAS 412 重试间隙 `meta.templatePath` 漂移时，`setSwarmTemplate` 与
     `removeSwarmTemplate` 均抛退出码 `3`／`EDIT_CONFLICT`；
   - 多级嵌套路径（如 `team/node`）列举仍遵循 `stopAtBundle: true`
     且不丢失层级。
5. **`skills` 语义细节**：
   - 缓存命中但 `requested` 存在缺失项时自动触发一次 `forceRefresh: true`；
   - v7 `retainDirect` 与 `registerOwnerAsync` 保留所有权与迁移前完全一致。
6. **全量门禁**：执行
   `pnpm check`（typecheck、lint、format-check、全量单测与覆盖率阈值）全部通过。

### 5.3 回滚边界

- 本次重构纯属内部实现收口，不改变磁盘 SQLite Schema、Kubo 存储布局、Swarm Root
  v7 结构、CLI 参数或 `--json` 输出格式；
- 若出现回归，可直接 `git revert`
  本 Idea 提交，无任何数据迁移回退成本，且不影响前置 `swarm-unixfs-layer`
  的公开接口。

# 调研范围：将现有领域命令映射到 Swarm UnixFS 操作层

## 调研目标与已确认约束

围绕已接受的需求基线 [requirements/Spec.md](../requirements/Spec.md) 与前置 Idea
`swarm-unixfs-layer`（[202612031208301a/requirements/Spec.md](../../202612031208301a/requirements/Spec.md)），本阶段在进入
`technical-spec`
前，系统梳理现有四大领域命令——`publish`、`register`、`templates` 与 `skills`——在
`apps/cli/src/` 中的完整实现路径、底层共享样板、错误／输出契约及迁移风险边界。

- **已确认的范围约束**：
  - 本 Idea 强依赖 `swarm-unixfs-layer`（`202612031208301a`）沉淀的独立 Swarm
    UnixFS 操作层；
  - 仅将四大领域命令的底层快照读取、路径解析／枚举、浅 CAR 提供、Pivot
    Receipt 与 HEAD
    CAS 提交重构为操作层的领域薄封装，**不改变**现有 CLI 语法、参数、退出码、`--json`
    输出契约或存储路径布局；
  - **不引入** `ipab/skills/global/` 与 `ipab/skills/types/`
    目录拆分或 Bundle 类型 Skill 关联（留待 `bundle-type-skill-association`）；
  - **不调整** `skills sync` 的本机安装机制、账本格式与安全边界。

## 1. 四大领域命令现状调研

### 1.1 `publish`（及关联 `unpublish`）

- **调用链路**：`apps/cli/src/cli.ts`（参数校验 L1600–1609，执行分发 L2348、L2858–2883）→
  `apps/cli/src/publish-source.ts:publicationSource` →
  `apps/cli/src/swarm.ts:publish` / `publishContent`（L7185–7315）。
- **路径解析与前置校验**：
  - 参数层：`formalName(name)` 校验合法相对路径（≤256 字符、非
    `builtin:`、无非法字符）；`--expect` 经 `exactCid` 校验；`--snapshot` 与
    `--expect` 互斥（CLI 层抛出 `syntax()`，退出码
    `2`／`INVALID_ARGUMENT`；`publishContent` 内再次校验）。
  - 本地来源解析：`publicationSource` 接受精确 CID、`.car`、含 `.bundle.yaml`
    的目录、普通源码目录（`captureSource` + 指纹竞态检测）或独立
    `.json`/`.yaml`/`.yml`/`.md`/`.txt` 文件，写入本地 `IpfsStore`。
  - 本地保护：在进入 HEAD CAS 前，通过 `currentDependencies` 收集当前依赖并调用
    `pinCid` 将 `content` 持久化保护。
- **领域包装与直连判定**：
  - 通过 `openBundle(content)` 检查 `schemaKey`：若为
    `appSchemaCid`、`swarmMetaSchema`、`legacySwarmMetaSchema` 或指定
    `--snapshot`，直接以 `content` 作为 `candidate`；
  - 否则包装为 `artifactType` JSON
    Bundle（`{ value: content, previous?: expected, timestamp }`）。
- **依赖闭包与保留集差异**：
  - `roots`（用于导入／提供）：`dependencies(content)` + `candidate` +
    `dependencies(expected)`（若有）；
  - `retained`（用于本地 Store retention）：仅包含 `candidate` +
    `dependencies(expected)`（**不包含**被包装前的独立 `content`
    额外历史分支，需在映射时核清该语义差异）。
- **CAS 重试、浅 CAR 提供与提交**：
  - 最多 8 次重试（`attempt < 8`）：`head.read()` → `readSnapshot` → 可选
    `nameForSnapshot(current)`（供 `templates set`
    复用，若路径在重试间变化则抛退出码 `3`／`EDIT_CONFLICT`）→
    `resolveSnapshotName` 比对 `existing !== expected`（不符抛退出码
    `3`／`EDIT_CONFLICT`）；
  - v7 快照调用 `prepareV7PathSet`（`setUnixfsPath` + 非 `local` Swarm 时
    `provideShallowContent` + `invalidateSwarmHeader`）；旧版快照（v2–v6）调用
    `prepareNamesPublication`（`writeSnapshot` + `publication` +
    `provideContent` + `invalidateSwarmHeader`）；
  - 通过 `writeNamesHead` 提交（`local` Swarm 直接 `head.write`；联网 Swarm 加
    `state-pin-<hash>` 私有锁，优先走 `confirmPublication` 或
    `requestPivotWriteReceipt` → `head.writeWithReceipt`，失败抛
    `PIVOT_PIN_FAILED`）；
  - `ScopeApiError(412)` 触发重试；其他写入异常抛退出码
    `1`／`HEAD_UNCONFIRMED`；写入成功后调用 `swarmHeader(context, swarm, true)`
    刷新缓存，失败抛退出码 `1`／`PIN_STALE`；8 次均冲突抛 `HEAD is busy`。
- **CLI 输出契约**：
  - `stderr` 输出本地保护提示（区分普通发布与 `--snapshot`）；
  - `--json` 输出 `{ cid, contentCid }`，文本输出 `cid`。
- **关联函数边界**：`apps/cli/src/swarm.ts:unpublish`（L7112–7184）目前未在
  `cli.ts` 暴露为子命令，但作为导出函数实现了与 `removeSwarmTemplate`
  几乎一致的删除逻辑，且**直接调用 `head.write`** 而未走
  `writeNamesHead`（缺少 Pivot Receipt 与 `state-pin-*`
  锁）；需确认是否一并纳入 UnixFS 操作层统一清理。

### 1.2 `register`（`list`、`set`、`remove`、`swarmAssociation`、`syncSwarmRegistry`）

- **调用链路**：
  - CLI：`apps/cli/src/cli.ts`（参数与多 `--swarm`
    解析 L1433、L1495，执行分发 L2082–2222）→
    `apps/cli/src/swarm.ts:swarmRegistrations`（L6747）、`setSwarmAssociation`（L6973）、`removeSwarmAssociation`（L6997）、`editSwarmAssociation`（L6886）；
  - 读取／打开联动：`swarmAssociation`（L6756，供 `ipab open` 查询）；
  - Daemon 同步：`syncSwarmRegistry`（L6476，由
    `apps/cli/src/skills.ts:syncDaemonSwarm` 调用）。
- **路径解析与前置校验**：
  - 所有操作均先调用 `assertNamesRegistry(snapshot)` 拒绝仍含旧式
    `snapshot.registrations` 的快照；
  - 通过 `swarmMeta` 读取 `meta.registryPath`，目标路径为
    `formalName(\`${meta.registryPath}/${schemaCid}\`)`；
  - `list`（`registryAssociations`）调用
    `listSubtreeNames(..., meta.registryPath, flatOnly = true)`，并校验每个子项名必须满足
    `exactCid(schemaCid, true) === schemaCid`，结果按 `schemaCid` 字典序排序；
  - `swarmAssociation` 在 v7 下直接调用 `resolveSnapshotName`
    做 $O(\text{depth})$ 单点查找（旧版回退到 `registryAssociations`
    扫描），支持 `mode: "active" | "local-first"`、`localHeader` +
    `lazyPrivateSource` 与缓存未命中单次强制刷新；
  - `setSwarmAssociation` 强制 `argv` 仅能为 `["%"]`；`editSwarmAssociation`
    在进入 CAS 前校验目标 App Bundle 的
    `schemaKey === appSchemaCid`（禁止 Artifact 或其他类型），并收集
    `dependencies(association.appCid)`。
- **冲突语义与 CAS 差异**：
  - **幂等早退**：`set` 时若 `oldCid === association.appCid`
    直接静默返回（不构造新快照、不写 HEAD）；
  - **冲突错误码差异**：`set` 时若 `oldCid && !replace` 抛出默认
    `HostError("Schema has another association; use --replace.")`（退出码
    `1`／`OPERATION_FAILED`，**并非**退出码 `3`／`EDIT_CONFLICT`）；`remove`
    时若 `!oldCid` 抛退出码 `1`／`OPERATION_FAILED`；
  - **无提交后强制刷新**：`editSwarmAssociation` 在 `writeNamesHead` 成功后直接
    `return`，**未**调用 `swarmHeader(context, configUrl, true)`（因此无
    `PIN_STALE` 错误阶段）；
  - 其余 8 次 CAS 重试、`prepareV7PathSet` / `prepareV7PathDelete` /
    `prepareNamesPublication`、`writeNamesHead`、`PIVOT_PIN_FAILED`
    透传、412 重试与 `HEAD_UNCONFIRMED` 均与 `publishContent` 高度重复。
- **多 Swarm 与 CLI 输出契约**：
  - `register set` / `register remove` 支持重复
    `--swarm`（顺序非原子执行），本地 App 输入在循环外通过 `snapshotLocalBundle`
    快照一次并持有 `registerOwner`；
  - 单 Swarm 失败时 `cli.ts` 包装错误消息并附带 `Completed Swarms`，透传内部
    `HostError.exitCode` 与 `code`（非 `HostError` 默认 `REGISTRY_FAILED`）；
  - `--json` 输出 `{ swarms: [{ configUrl, items | association | removed }] }`。
- **Daemon 同步（`syncSwarmRegistry`）**：遍历 `registryAssociations`，逐项验证
  `appSchemaCid`，在 v7 下对根 CID 执行 `retainDirect` +
  `confirmDirectRetained`，其余收集至 `retainDaemonRoots`。

### 1.3 `templates`（`list`、`show`、`set`、`remove`、`resolveTemplateSelector`、`syncSwarmTemplates`）

- **调用链路**：
  - CLI：`apps/cli/src/cli.ts`（校验 L1610–1618，分发 L1966–2081，渲染解析 L3002）→
    `apps/cli/src/templates.ts`（`inspectTemplate`、`templatePublicationSource`）→
    `apps/cli/src/swarm.ts:swarmTemplates`（L6536）、`setSwarmTemplate`（L6589）、`removeSwarmTemplate`（L6630）、`resolveTemplateSelector`（L6359）；
  - Daemon 同步：`syncSwarmTemplates`（L6441）。
- **路径解析与嵌套特性**：
  - 名称校验：`templateName(selector)`（禁止 `:` + `formalName`），映射至
    `formalName(\`${meta.templatePath}/${selector}\`)`；
  - 与 `register`／`skills` 的扁平目录不同，模板支持**多级相对路径**（如
    `team/node`），因此 `swarmTemplates`（无 selector 时）与
    `syncSwarmTemplates` 均调用
    `listSubtreeNames(..., meta.templatePath, flatOnly = false)`，在 v7 下走
    `walkUnixfsNames(..., { prefix, stopAtBundle: true })`（遇到含
    `.bundle.yaml` 的目录即停止下钻）；
  - 读取侧（`swarmTemplates`、`resolveTemplateSelector`）均采用 `localHeader` +
    `lazyPrivateSource` +
    `swarmHeader(..., "local-first")` + 缓存缺失时单次强制刷新；`templateEntry`
    与 `resolveTemplateSelector` 通过 `artifactValue`
    解包 Artifact 版本链后，再由 `inspectTemplate` 校验精确
    `templateSchemaCid`。
- **写入与删除路径**：
  - `setSwarmTemplate`：先调用
    `templatePublicationSource`（拒绝 URI／符号链接，仅接受 CID、`.car` 或含
    `.bundle.yaml` 的目录，并通过 `inspectTemplate` 校验类型），再委托给
    `publishContent` 并传入 `nameForSnapshot` 回调动态解析
    `meta.templatePath`（重试间路径变更抛退出码 `3`／`EDIT_CONFLICT`）；
  - `removeSwarmTemplate`：独立实现 8 次 CAS 重试、`basis` 路径漂移检测（退出码
    `3`／`EDIT_CONFLICT`）、`--expect` 精确校验（退出码
    `3`／`EDIT_CONFLICT`）、缺失报错、`prepareV7PathDelete`／`prepareNamesPublication`、`writeNamesHead`（含
    `PIVOT_PIN_FAILED`、412 重试、`HEAD_UNCONFIRMED`）以及提交后
    `swarmHeader(..., true)`（`PIN_STALE`）。
- **CLI 输出契约**：
  - `templates list` `--json`：`{ items }`；
  - `templates show` `--json`：单条 `item` 对象；
  - `templates set` `--json`：单条 `item` 对象（含 `swarm`, `name`,
    `templatePath`, `metaCid`, `selector`, `reference`, `targetCid`,
    `templateCid`, `typeCid`, `title`, `description`, `definition`,
    `parameters`）；
  - `templates remove` `--json`：`{ removed: item }`。

### 1.4 `skills`（`swarmSkills`、`skills list` 与 `skills sync` 边界）

- **调用链路**：
  - CLI：`apps/cli/src/cli.ts`（L2336–2392）→
    `apps/cli/src/skills.ts:manageSkills`（L753+）→
    `apps/cli/src/swarm.ts:swarmSkills`（L6261–6358）；
  - Daemon：`apps/cli/src/skills.ts:syncDaemonSkills`（L545）→ `manageSkills`。
- **路径解析、校验与保留耦合**：
  - `swarmSkills` 先执行 `localHeader` + `lazyPrivateSource` + `swarmHeader`
    预热，若 `header.source === "cache"` 且缺少 Meta 或 `requested`
    筛选列表存在缺失项，强制刷新一次重试；
  - 校验 `meta.skillPath` 存在（区分 `stateBundle`
    与旧版 Meta 缺失时的不同报错引导文案）；
  - 调用 `listSubtreeNames(..., meta.skillPath, flatOnly = true)`
    枚举子项，并显式校验扁平约束（`name.slice(prefix.length).includes("/")`
    报错）；
  - 对每个条目通过 `artifactValue(store, target, protect)` 解包 Artifact 链 →
    `openBundle` 校验精确 `skillSchema` → `skillIdentity` 校验 `SKILL.md`
    frontmatter `name` → 检查 Swarm 内 `identity` 唯一性；
  - **Store Retention 紧密耦合**：`swarmSkills` 接收
    `owner`（`skills-discovery:<sha256>`），在 v7 下对根 CID 执行
    `retainDirect` + `confirmDirectRetained`，非 v7 下对 `metaCid` 调用
    `protect`，并在遍历前以 `registerOwnerAsync(owner, [...roots])`
    注册全部目标 CID，遍历中通过 `protect` 保留 Artifact 链节点。
- **与 `skills sync` 的边界**：
  - `skills list`（`sync: false`）与 `skills sync`（`sync: true`）共享
    `manageSkills` 中的 Swarm 发现（`swarmSkills`）与本机 `installations.json`
    账本／指纹状态比对；
  - `skills sync` 独有的本机安装执行（`officialSkillsPort` 调用
    `skills@1.9.1 --copy`、安全祖先路径与符号链接检测、`pending`
    中断恢复、`--override-existing` 冲突保护、`skills-install:<hash>`
    retention）完全独立于 Swarm UnixFS 操作层，本次重构**不触碰**其实现。
- **CLI 输出与退出码契约**：
  - `--json` 输出完整 `SkillsResult`（`swarm`, `installer`, `agents`, `dryRun`,
    `items`, `orphaned`, `results`, `ok`）；
  - 当 `!result.ok` 时 `cli.ts` 返回退出码 `1`。

## 2. 重复底层逻辑盘点与统一替代边界

对照当前
`apps/cli/src/swarm.ts`，以下底层样板在四个领域命令间高度重复，应统一收口至
`swarm-unixfs-layer` 提供的 Swarm UnixFS 操作层：

| 重复样板类别                                                                                                                            | 当前散落位置                                                                                         | 领域差异化需求（操作层需支持）                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **快照读取与缓存刷新**（`localHeader` + `lazyPrivateSource` + `swarmHeader` + cache miss 单次刷新）                                     | `swarmSkills`、`resolveTemplateSelector`、`swarmTemplates`、`swarmAssociation`、`swarmRegistrations` | 支持 `active` 与 `local-first` 读取模式；支持调用方按条件触发单次强制刷新（如 Meta 缺失、路径未命中或 `requested` 列表缺失）；暴露快照元数据（`meta`、`isV7`、`metaCid`、`source`）以支持领域侧 retention。                                                                                                                                                 |
| **路径解析与子树枚举**（`resolveSnapshotName`、`listSubtreeNames`、`isV7Snapshot`、`v7RootSkipFiles`）                                  | 全部 4 个领域及 `syncSwarmTemplates` / `syncSwarmRegistry`                                           | 统一屏蔽 v7 UnixFS 树与旧版 `snapshot.names` 映射差异；同时支持单路径精确解析、单层扁平枚举（`flatOnly: true`，对应 `register` / `skills`）与带 `stopAtBundle: true` 的递归子树枚举（对应 `templates`）。                                                                                                                                                   |
| **v7 浅更新与旧版快照构造**（`prepareV7PathSet`、`prepareV7PathDelete`、`prepareNamesPublication`）                                     | `publishContent`、`removeSwarmTemplate`、`editSwarmAssociation`、`unpublish`                         | 统一封装 v7 `setUnixfsPath`/`deleteUnixfsPath` + `provideShallowContent` + `invalidateSwarmHeader` 与旧版 `writeSnapshot` + `publication` + `provideContent` + `invalidateSwarmHeader`；需区分 `recursiveRoots` 与 `retainedRecursive`（满足 `publishContent` 的保留集语义）。                                                                              |
| **8 次 HEAD CAS 重试与提交流程**（`head.read` → `readSnapshot` → 校验 → 构造 → `writeNamesHead` → 412 重试 → 可选 `swarmHeader(true)`） | `publishContent`、`removeSwarmTemplate`、`editSwarmAssociation`、`unpublish`                         | 支持在每次尝试内运行领域规划／校验回调（动态解析 `meta.*Path`、检查路径漂移、校验 `--expect` 或 `--replace`、支持幂等 no-op 提前返回）；支持配置提交后是否强制刷新 `swarmHeader`（区分 `publish`/`templates remove` 与 `register`）；支持自定义错误码与错误文案（`EDIT_CONFLICT` vs `OPERATION_FAILED`、`HEAD_UNCONFIRMED`、`PIN_STALE`、`HEAD is busy`）。 |

**保留在各领域薄封装中的职责**（不应下沉到 UnixFS 操作层）：

- `publish`：`publicationSource`、本地
  `pinCid`、App/Meta 直连判定、Artifact 版本链包装、`--snapshot` 约束；
- `register`：`assertNamesRegistry`、`argv === ["%"]`、canonical `schemaCid`
  与精确 `appSchemaCid` 校验、多 Swarm 编排与错误汇总；
- `templates`：`templateName`、`templatePublicationSource`、`inspectTemplate`、Artifact 解包与
  `templateOutputTree` 展示；
- `skills`：`meta.skillPath` 校验、扁平约束、Artifact 解包、`skillSchema` 与
  `SKILL.md` frontmatter 校验、Swarm 内 `identity` 去重及 `skills.ts`
  的本机安装与账本管理。

## 3. 待查清的关键技术风险与边界问题

在进入 `technical-spec` 设计前，需结合 `swarm-unixfs-layer`
的实际 API 核清以下风险点：

1. **前置操作层接口表达力与回调契约风险**：
   - 若 `swarm-unixfs-layer` 的写入／删除原语只接受静态 `path` 字符串和固定
     `expectCid`，将无法直接承接：
     - `templates set` / `templates remove` 在 CAS 重试间隙检测
       `meta.templatePath` 漂移的动态路径计算；
     - `register set` 在 `oldCid === newCid` 时的静默幂等 no-op 返回；
     - `publishContent` 中 `recursiveRoots` 与 `retainedRecursive`
       不一致的参数需求。
   - 需在 `technical-spec` 中明确操作层是否暴露通用 CAS 事务原语（如
     `commitUnixfsMutation` /
     `mutateSwarmPaths`）供领域层传入 planner 回调，或在 `swarm-unixfs-layer`
     阶段提前预留该能力。
2. **错误码、退出码与错误文案的历史兼容性风险**：
   - `publish`、`templates set`、`templates remove` 的冲突错误为退出码 `3` +
     `EDIT_CONFLICT`，而 `register set` 的冲突为退出码 `1` +
     `OPERATION_FAILED`；
   - `publishContent` 与 `removeSwarmTemplate` 在 HEAD 写入后强制刷新
     `swarmHeader` 并可能抛 `PIN_STALE`，而 `editSwarmAssociation` 不刷新；
   - 统一封装时必须避免“过度统一”导致已有退出码、错误码或依赖文案的测试断言回归。
3. **根级元数据保护与 `ipab` Meta 发布路径的边界**：
   - `swarm-unixfs-layer`
     要求保护根级元数据文件（`.bundle.yaml`、`.bundle-type.yaml`、根 entry
     JSON）；
   - 需确认旧版 Swarm 仍允许通过 `ipab publish ipab META_SOURCE --expect ...`
     更新 `ipab` Meta Name，且在 v7
     Swarm 中对该路径或受保护根文件的写入校验规则与现有行为完全兼容。
4. **只读操作与 Store Retention 的生命周期耦合**：
   - `swarmSkills`、`syncSwarmTemplates`、`syncSwarmRegistry`
     在读取路径的同时依赖快照根 CID 与目标 CID 执行 `retainDirect` /
     `registerOwnerAsync` / `protect`；
   - 需明确操作层只读接口是否返回规范化的快照上下文（含
     `snapshot`、`rootCid`、`isV7`、`source`），确保领域层与 daemon 同步的 GC 保护不被削弱。
5. **非目标调用方对底层辅助函数的复用边界**：
   - `resolveSnapshotName` 同时被 `resolveReference`（L5658、L5670）与
     `pinNameSubscription`（L5835）调用；`v7RootSkipFiles` 与 `walkUnixfsNames`
     同时被
     `dependencies`、`frozenPublicationClosure`、`syncPivotReplicationAndIndex`
     等调用；
   - `unpublish`（L7112）当前未走 `writeNamesHead`
     且无 CLI 入口；需明确清理重复函数时哪些保留、哪些同步迁移，避免破坏未纳入本次范围的命令。
6. **v7 遍历截断与错误传播语义**：
   - `walkUnixfsNames` 默认限制 `maxDepth = 16`、`maxNodes = 2048`
     且静默跳过不可达子树（`skippedSubtrees`），而
     `listUnixfsDirectory`（`flatOnly = true`）在块缺失时直接抛错；迁移后
     `templates`（递归）与
     `register`/`skills`（扁平）的容错与排序语义必须保持完全一致。

## 4. 现有测试与验证基线

梳理 `apps/cli/test/` 中覆盖四大领域命令与底层树操作的核心回归测试资产，作为后续
`test-scope` 与行为等价验证基线：

- **`publish`
  回归基线**：`swarm.test.ts`、`swarm-workflow.test.ts`、`local-swarm.test.ts`、`mvp-contract.test.ts`、`content-provider.test.ts`、`pivot-service-e2e.test.ts`、`kubo-pivot-e2e.test.ts`；
- **`register`
  回归基线**：`swarm-workflow-catalog.test.ts`、`swarm.test.ts`、`open.test.ts`、`mvp-contract.test.ts`；
- **`templates`
  回归基线**：`templates.test.ts`、`template-bundles.test.ts`、`template-presentation.test.ts`、`swarm-workflow-catalog.test.ts`；
- **`skills`
  回归基线**：`skills.test.ts`、`skills-cli.test.ts`、`skills-installer.test.ts`、`bundled-skills.test.ts`、`swarm-workflow-daemon.test.ts`；
- **底层 UnixFS 与元数据基线**：`unixfs-tree.test.ts`、`swarm-meta.test.ts`。

## 5. 调研结论交付标准

进入 `technical-spec` 前，应形成以下明确的设计输入与决策结论：

1. 对齐 `swarm-unixfs-layer`
   提供的操作层公开接口，确认其是否完整覆盖四大领域命令的只读（单点解析、扁平／递归列举、缓存单次刷新）与写入／删除（动态路径回调、幂等 no-op、自定义冲突与错误映射、`recursiveRoots`/`retainedRecursive`
   分离、可选提交后刷新）需求；
2. 给出 `publish`、`register`、`templates`、`skills`（含
   `syncSwarmTemplates`、`syncSwarmRegistry` 及 `unpublish`
   的处置结论）逐一映射至操作层的职责切分清单；
3. 明确待清理的重复底层函数清单（如
   `prepareV7PathSet`、`prepareV7PathDelete`、`prepareNamesPublication`
   及各命令内联的 CAS 循环）与因非目标调用方而需保留／适配的过渡边界；
4. 明确回归测试策略，确保 v7 UnixFS 根、旧版 v2–v6 快照、`local` Swarm、Pivot
   Receipt、冲突退出码与 `--json` 输出 100% 等价并通过 `pnpm check`。

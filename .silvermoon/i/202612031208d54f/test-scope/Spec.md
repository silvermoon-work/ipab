# 测试范围：将现有领域命令映射到 Swarm UnixFS 操作层

## 1. 基线与验证目标

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `b01e512741aefa63f257fa3a2664b9034d99832e`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `b66419fe5151f5d035480512b6c583b5d572173e`）
- **权威上游依赖**：`swarm-unixfs-layer`（`202612031208301a`）
- **验证目标**：通过既有测试套件全量无修改回归与新增定点边界回归用例，证明：
  1. `publish`（含
     `unpublish`）、`register`、`templates`、`skills`（发现侧）迁移至
     Swarm
     UnixFS 操作层后，对外 CLI 语法、参数、退出码、`HostError.code`、错误文案风格、
     `--json` 输出、提交后刷新行为及 Store retention 边界 **100% 等价**；
  2. `swarm-fs-core.ts` / `swarm-fs.ts` / `swarm.ts`
     拆分满足**零运行时循环依赖**且
     对外导出完全向后兼容；
  3. 关键边界语义（`preferLocalCache`、`recursiveRoots`/`retainedRecursive`
     分离、旧版
     `publish ipab` 兼容、`unpublish` 补齐 `writeNamesHead`、`register` 退出码
     `1` 与无刷新、
     `templates` 路径漂移退出码 `3` 与多级嵌套、`skills` retention 与
     `skills sync` 不变）
     均有明确自动化断言覆盖；
  4. 满足仓库 90% 四项覆盖率门槛与根目录 `pnpm check` 全绿。

---

## 2. 四大领域命令外部契约等价性回归验证重点

### 2.1 `publish` 与 `unpublish`

1. **发布前置校验与本地保护顺序**：
   - 缺少 `--swarm` 时抛出
     `HostError("Publication requires a selected Swarm configuration URL or alias.")`；
   - 本地 `pinCid` 前先执行 `pointer(context, options.swarm)`
     预检，非法或未就绪 Swarm 不会留下多余本地 pin；
   - `formalName` 校验、`--snapshot` 与 `--expect`
     互斥校验（`Snapshots cannot replace an occupied Name.`）保持不变。
2. **直连类型与 Artifact 版本链包装**：
   - `appSchemaCid`、`swarmMetaSchema`、`legacySwarmMetaSchema` 以及
     `--snapshot` 直连发布；
   - 普通内容仍包装为 `artifactType` JSON
     Bundle（`{ value, previous?, timestamp }`）；
   - 已占用 Name 未提供或提供错误 `--expect` 时返回退出码
     `3`／`EDIT_CONFLICT`（stage `publication`），错误文案保持不变。
3. **提交阶段错误文案与 CLI 输出**：
   - `unconfirmed`、`pinStale`、`headBusy` 错误文案与原实现逐项等价；
   - `cli.ts` 的 `stderr` 本地保护提示、`--json` `{ cid, contentCid }` 及纯文本
     `cid` 输出零变化；
   - `unpublish` 保持导出兼容，缺少 `--swarm`、目标 Name 缺失（退出码
     `1`）、`--expect` 不匹配（退出码
     `3`／`EDIT_CONFLICT`）及三类提交错误文案保持等价。

### 2.2 `register`

1. **只读与发现行为**：
   - `registryAssociations` 经 `listSubtreeNames(..., meta.registryPath, true)`
     枚举后，仍执行 `assertNamesRegistry`、`exactCid(schemaCid, true)`
     校验、`["%"]` 绑定构造与 `schemaCid` 字典序排序；
   - `swarmRegistrations` 在缓存缺 Meta 时自动触发单次强制刷新；
   - `swarmAssociation` 在 `active` 与 `local-first`
     模式下分别保持既有读取语义，且在缓存缺 Meta 或未命中关联时至多触发 1 次强制刷新；v7 快照走
     `resolveSnapshotName`（$O(\text{depth})$），旧版回退
     `registryAssociations`。
2. **Daemon 同步与写入／删除契约**：
   - `syncSwarmRegistry` 保留逐项 `appSchemaCid` 校验、v7 `retainDirect` +
     `confirmDirectRetained`（owner `daemon-registry:<sha256>`）及
     `retainDaemonRoots`；
   - `setSwarmAssociation` 保留 `argv === ["%"]` 与
     `openBundle.schemaKey === appSchemaCid` 校验；
   - `removeSwarmAssociation` 保留 `exactCid(schemaCid, true)`
     与缺失报错（退出码 `1`）；
   - `cli.ts` 多 `--swarm` 顺序编排、`Completed Swarms` 错误包装与 `--json`
     `{ swarms: [...] }` 零变化。

### 2.3 `templates`

1. **只读与选择解析**：
   - `swarmTemplates` 在 `local-first` 模式下对缓存缺 Meta 或指定 `selector`
     未命中触发单次强制刷新，列举保留 `templateName`、`artifactValue` 解包与
     `inspectTemplate` 精确校验；
   - `resolveTemplateSelector` 保持“优先热缓存命中、未命中走 `active`
     模式拉取、缺 Meta 或未命中单次强制刷新”语义，未找到时返回
     `Template Name "${name}" was not found after refreshing HEAD.`；
   - `syncSwarmTemplates` 保留 `daemon-templates:<sha256>` 的 `retainDirect` +
     `confirmDirectRetained` 与 `retainDaemonRoots`。
2. **写入与删除契约**：
   - `setSwarmTemplate` 保持 `templateName` → `pointer` 预检 →
     `templatePublicationSource` → `inspectTemplate` → 经
     `publishContent(..., nameForSnapshot)` 发布链路；
   - `removeSwarmTemplate` 迁移至 `commitSwarmPaths` 后，保留缺失 Name 退出码
     `1`、`--expect` 不匹配退出码
     `3`／`EDIT_CONFLICT`、返回对象字段（`swarm`、`templatePath`、`metaCid`、`selector`、`name`、`reference`、`targetCid`）及三类提交错误文案。

### 2.4 `skills`（发现侧与 `skills sync` 边界）

1. **发现侧契约**：
   - `swarmSkills` 保留 `meta.skillPath` 缺失时区分 `stateBundle`
     与旧版 Meta 的精确错误文案、扁平路径检查（禁止子目录 `/`）、精确
     `skillSchema.cid` 校验、`SKILL.md`
     frontmatter（`skillIdentity`）校验及同 Swarm 内重复 identity 拦截；
   - 通过 `listSubtreeNames(..., meta.skillPath, true)` 枚举与迁移前一致。
2. **`skills sync` 独立不变边界**：
   - `apps/cli/src/skills.ts`
     零修改；`manageSkills`、`syncDaemonSkills`、`officialSkillsPort`、`installations.json`
     账本、`safeAncestors`、`pending` 恢复、`--override-existing` 与
     `skills-install:<hash>` retention 全部保持原样并通过既有测试。

---

## 3. 重点边界场景与新增定点回归用例规划

建议在 `apps/cli/test/commands-on-unixfs.test.ts`（或并入
`apps/cli/test/swarm-fs.test.ts`）中新增以下高信号定点回归用例（标记
`unit`／`mock`）：

### 3.1 `swarm-fs-core.ts` 零循环依赖与 `preferLocalCache` 语义

1. **零运行时循环依赖验证**：
   - 独立动态／静态导入 `apps/cli/src/swarm-fs-core.ts` 并使用纯 mock
     `SwarmFsTransport` 构造 `createSwarmFs(transport)`，验证不触发 `swarm.ts`
     或 `swarm-fs.ts` 加载即可完成
     `readSwarmFsSnapshot`、`commitSwarmPaths`、`resolveSnapshotName`、`listSubtreeNames`
     执行；
   - 静态检查 `swarm-fs-core.ts` 源码中不存在对 `swarm.ts`／`swarm-fs.ts`
     的运行时 `import`（仅允许 `import type`）。
2. **`preferLocalCache` 语义验证**：
   - `preferLocalCache: true` 且 `forceRefresh` 未开启、本地 `localHeader`
     命中时，按需触发 `lazyPrivateSource` 并直接返回
     `source: "cache"`，**不**调用 `swarmHeader`；
   - `preferLocalCache: true` 但 `localHeader` 未命中时，按传入 `mode`（如
     `"active"`）回退调用 `swarmHeader(..., false, "active")`；
   - `preferLocalCache` 省略时默认等同 `mode === "local-first"`（向后兼容 Idea
     1）；
   - `forceRefresh: true` 时绕过 `localHeader` 直接走
     `swarmHeader(..., true, mode)`。

### 3.2 `publish` 的 `recursiveRoots` / `retainedRecursive` 分离与旧版 `publish ipab` 兼容

1. **`recursiveRoots` 与 `retainedRecursive` 严格分离**：
   - 发布普通内容（触发 Artifact 包装，且含 `--expect` 前驱版本）时，断言
     `commitSwarmPaths` 传递给浅 CAR／`prepareNamesPublication` 的
     `recursiveRoots` 包含
     `dependencies(content) ∪ { candidate } ∪ dependencies(expected)`，而
     `retainedRecursive` 仅包含
     `{ candidate } ∪ dependencies(expected)`（**不包含**被包装前的独立
     `content` 依赖）；
   - 验证 `--snapshot`
     或直连类型发布相同 CID（`existing === candidate`）时，`applyUnixfsMutations`
     返回 `changed: false` 幂等早退，不触发无意义 HEAD 写入。
2. **旧版 v2–v6 `publish ipab` 兼容**：
   - 在 v2–v6 旧版快照上执行 `publishContent` 更新根名
     `ipab`（`ipab publish ipab META_SOURCE --expect OLD_META_CID`），验证
     `allowLegacyNames: true` 走 `prepareNamesPublication` 且
     `protectedRootNames(snapshot)` 为空，不被 v7 根元数据保护误拦；
   - 在 v7 快照上发布普通路径与 `ipab` 不被误拦，仅
     `.bundle.yaml`、`root.typeFile`、`root.entryFile` 及其一级前缀受保护。

### 3.3 `unpublish` 补齐 `writeNamesHead`（Pivot Write Receipt + 锁）

1. **联网多成员 Swarm 经由 `writeNamesHead` 提交**：
   - 构造带 Pivot／多成员配置的 Swarm，调用 `unpublish`，断言底层经由
     `transport.writeNamesHead` 提交（触发 `state-pin-*` 私有锁与 Pivot Write
     Receipt／`writeWithReceipt` 路径），而不再绕过 `writeNamesHead` 直接调用
     `head.write`；
   - 验证 `local` Swarm 与自 Pivot 场景下的 `unpublish` 行为保持 100% 兼容，CAS
     412 冲突重试、缺失 Name（退出码 `1`）与 `--expect` 失配（退出码
     `3`／`EDIT_CONFLICT`）均按契约返回。

### 3.4 `register` 冲突退出码 `1`、幂等 no-op 与无提交后刷新

1. **`register set` 冲突退出码 `1`**：
   - Schema 已存在不同 `appCid` 绑定且未传 `--replace` 时，抛出 `HostError`
     且退出码为 `1`、`code === "OPERATION_FAILED"`（严禁误返回
     `3`／`EDIT_CONFLICT`）；
   - `register remove` 目标 Schema 不存在时，同样返回退出码
     `1`／`OPERATION_FAILED`。
2. **幂等 no-op 与 `refreshAfterCommit: false`**：
   - `setSwarmAssociation` 当 `oldCid === association.appCid` 时返回
     `{ kind: "noop" }`，不发起 HEAD 写入与浅 CAR 提供；
   - `setSwarmAssociation` 与 `removeSwarmAssociation`
     提交成功后，断言**不**调用
     `swarmHeader(context, configUrl, true)`，从而不会产生 `PIN_STALE`
     阶段错误。

### 3.5 `templates` 路径漂移检测（退出码 `3`）与多级嵌套

1. **CAS 412 重试间隙 `meta.templatePath` 漂移检测**：
   - 模拟首次写入返回 412 冲突，重试读取的新快照中 `meta.templatePath`
     发生变化：
     - `setSwarmTemplate` 抛出
       `HostError("Template Meta path changed during publication; inspect and retry. Content remains pinned.", 3, "EDIT_CONFLICT", "publication")`；
     - `removeSwarmTemplate` 抛出
       `HostError("Template Meta path changed during removal; inspect and retry.", 3, "EDIT_CONFLICT", "publication")`；
   - 两次漂移场景均不得写入错误路径。
2. **多级嵌套模板路径与 `stopAtBundle: true`**：
   - 在 v7 与旧版快照下发布／列举／读取／删除多级嵌套模板路径（如
     `team/node`、`org/app/starter`），验证
     `listSubtreeNames(..., meta.templatePath, false)`
     完整保留层级路径，且遇到模板 Bundle 节点时遵守 `stopAtBundle: true`
     不穿透其内部文件。

### 3.6 `skills` 缺失项单次刷新、Retention 完整性与 `skills sync` 不变

1. **缓存命中但 `requested` 存在缺失项时单次强制刷新**：
   - 模拟 `localHeader` 命中且 `hasMeta` 为真，但缓存快照缺少 `requested`
     中的某个 Skill；断言 `swarmSkills` 自动执行恰好 1 次 `forceRefresh: true`
     读取，若刷新后仍缺失则不再二次刷新。
2. **Store Retention 所有权完整性**：
   - v7 快照下断言调用 `retainDirect(owner, [rootId])` +
     `confirmDirectRetained(owner, [rootId])`，并将全部枚举目标 CID 纳入
     `registerOwnerAsync(owner, [...roots])`，同时经
     `artifactValue(store, target, protect)` 保留 Artifact 链节点；
   - 旧版快照下断言执行 `protect(metaCid(snapshot))`
     与等价 owner 注册，所有权集合与迁移前一致。
3. **`skills sync` 边界零回归**：
   - 依赖既有
     `skills.test.ts`、`skills-cli.test.ts`、`skills-installer.test.ts`、`bundled-skills.test.ts`、`swarm-workflow-daemon.test.ts`
     验证本机安装、账本与安全边界完全未受影响。

---

## 4. 现有测试套件回归矩阵

所有既有测试文件**不得修改断言以迎合重构**，必须原样全绿通过：

| 回归领域                             | 既有测试文件（`apps/cli/test/`）                                                                                              | 核心回归验证点                                                                                                    | 标签／运行层                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `publish` / `unpublish`              | `swarm.test.ts`、`swarm-workflow.test.ts`、`local-swarm.test.ts`、`mvp-contract.test.ts`、`content-provider.test.ts`          | 普通发布／Artifact 链、直连类型、`--snapshot`、`--expect` 冲突码、浅 CAR、v7/旧版快照、`local` Swarm、`unpublish` | `unit` / `mock`（`test-ci`）  |
| `publish` / `unpublish`（真实 Kubo） | `pivot-service-e2e.test.ts`、`kubo-pivot-e2e.test.ts`                                                                         | 真实 Kubo 多节点下 Pivot Write Receipt、`writeNamesHead` 提交与同步                                               | `release-e2e`（具备 Kubo 时） |
| `register`                           | `swarm-workflow-catalog.test.ts`、`swarm.test.ts`、`open.test.ts`、`mvp-contract.test.ts`                                     | `register list/set/remove`、多 `--swarm`、`active`/`local-first`、`open` 关联解析、daemon 同步                    | `unit` / `mock`（`test-ci`）  |
| `templates`                          | `templates.test.ts`、`template-bundles.test.ts`、`template-presentation.test.ts`、`swarm-workflow-catalog.test.ts`            | `templates list/get/set/remove`、`resolveTemplateSelector`、模板类型校验、daemon 同步                             | `unit` / `mock`（`test-ci`）  |
| `skills`                             | `skills.test.ts`、`skills-cli.test.ts`、`skills-installer.test.ts`、`bundled-skills.test.ts`、`swarm-workflow-daemon.test.ts` | `swarmSkills` 发现与校验、`skills sync` 本机安装与账本、daemon 同步                                               | `unit` / `mock`（`test-ci`）  |
| 底层 UnixFS 与 `ipab fs`             | `unixfs-tree.test.ts`、`swarm-fs.test.ts`、`fs-cli.test.ts`、`swarm-meta.test.ts`                                             | `swarm-fs.ts` 薄门面公开 API 兼容、`commitSwarmPaths` / `readSwarmFsSnapshot`、v7 根元数据保护                    | `unit` / `mock`（`test-ci`）  |

---

## 5. 非测试范围（明确排除）

- 不测试或引入 `ipab/skills/global/`、`ipab/skills/types/`
  目录拆分及 Bundle 类型 Skill 关联（归属 `202612031208b041`）；
- 不新增或修改 `publish`、`register`、`templates`、`skills` 的 CLI 语法、参数或
  `--json` 输出 Schema；
- 不重构或扩展 `apps/cli/src/skills.ts` 中 `skills sync`
  的本机安装流程、`installations.json`
  账本格式或路径穿越防护（仅通过既有套件验证零回归）；
- 不重复编写 Idea 1（`202612031208301a`）已覆盖的纯 `unixfs-tree.ts`
  DAG 编解码与 `ipab fs` 命令基础测试。

---

## 6. 覆盖率门槛与质量门禁

1. **定向回归验证（开发期）**：
   - 运行本次新增定点回归测试及四大领域相关既有测试套件，确保全部稳定通过；
   - 在本机具备受管 Kubo 条件下补充运行 `pivot-service-e2e.test.ts` 与
     `kubo-pivot-e2e.test.ts`（`release-e2e`）。
2. **覆盖率门槛（强制）**：
   - 遵循根目录 `vitest.config.ts` 统一 `v8` 覆盖率配置，执行
     `pnpm --filter @ipab/cli run test-coverage`（及根目录
     `pnpm test-coverage`），满足全部四项全局阈值：
     - `branches >= 90%`
     - `functions >= 90%`
     - `lines >= 90%`
     - `statements >= 90%`
   - 重点保证新增 `apps/cli/src/swarm-fs-core.ts` 与重构后的
     `apps/cli/src/swarm-fs.ts`、`apps/cli/src/swarm.ts`
     核心分支均有直接测试覆盖，不通过排除文件或降低阈值换取通过。
3. **根目录全量门禁（提交前必过）**：
   - 执行根目录 `pnpm check`（依次执行
     `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）全部通过，零告警（`--max-warnings=0`）；
   - 严禁删除／弱化既有测试断言或引入新的循环依赖。
4. **测试隔离与资源清理**：
   - 所有新增用例使用独立临时 `stateDir`，在 `afterEach`/`finally`
     中清理临时目录与异步资源，无并发污染或句柄泄漏。

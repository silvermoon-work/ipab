# 测试规格：将现有领域命令映射到 Swarm UnixFS 操作层

## 1. 基线与映射

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `b01e512741aefa63f257fa3a2664b9034d99832e`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `b66419fe5151f5d035480512b6c583b5d572173e`）
- **前置测试范围**：[test-scope/Spec.md](../test-scope/Spec.md)（tree ID
  `c112493134c59bbe1ea1381cfd8f210b6a082983`）
- **权威上游依赖**：`swarm-unixfs-layer`（`202612031208301a`）

## 2. 新增定点可执行测试用例规格

新增测试文件：`apps/cli/test/commands-on-unixfs.test.ts`（标签：`unit` /
`mock`）。所有用例使用独立临时 `stateDir`（在 `afterEach` / `finally` 中清理
`IpfsStore`、临时目录与全部 `vi.restoreAllMocks()`），禁止跨用例共享状态。

### 2.1 零循环依赖与 `preferLocalCache` 语义

- **TC-C1：`swarm-fs-core.ts` 零运行时循环依赖与纯 Transport 独立执行**
  - **前置条件**：
    1. 读取 `apps/cli/src/swarm-fs-core.ts` 源码文本；
    2. 构造最小内存 `IpfsStore`（临时目录）与纯 mock `SwarmFsTransport`（记录
       `pointer`、`writeNamesHead`、`readSnapshot`、`swarmHeader`、`localHeader`、`lazyPrivateSource`、`invalidateSwarmHeader`、`prepareNamesPublication`、`missingContent`
       调用，不导入 `swarm.ts` 或 `swarm-fs.ts`）。
  - **操作步骤**：
    1. 静态扫描 `apps/cli/src/swarm-fs-core.ts` 中的所有 `import` 语句；
    2. 使用 `vi.resetModules()` 后通过 `await import("../src/swarm-fs-core.js")`
       独立加载模块，调用 `createSwarmFs(mockTransport)`；
    3. 依次在 v7 快照上执行
       `readSwarmFsSnapshot`、`resolveSnapshotName`、`listSubtreeNames`
       与 `commitSwarmPaths`（写入单路径后验证新根）。
  - **预期结果**：
    1. 源码中不存在指向 `./swarm.js`、`./swarm.ts`、`./swarm-fs.js` 或
       `./swarm-fs.ts` 的非 `import type` 运行时导入；
    2. 独立加载与执行全部成功，未触发 `swarm.ts` 或 `swarm-fs.ts` 的模块初始化；
    3. `commitSwarmPaths` 按预期经由 `mockTransport.writeNamesHead` 完成提交，且
       `resolveSnapshotName` / `listSubtreeNames` 返回与写入路径一致的 CID。

- **TC-C2：`ReadSwarmSnapshotOptions.preferLocalCache` 四象限与门面兼容**
  - **前置条件**：构造 `createSwarmFs(mockTransport)`，可分别控制 `localHeader`
    返回命中 `{ header, account }` 或 `undefined`，以及 `swarmHeader` 返回远端
    `header`；同时验证 `apps/cli/src/swarm-fs.ts` 导出的公开函数集合与 Idea 1
    一致。
  - **操作步骤**：
    1. 令 `localHeader` 命中，调用
       `readSwarmFsSnapshot(context, url, { mode: "active", preferLocalCache: true })`；
    2. 令 `localHeader` 返回 `undefined`，再次以
       `{ mode: "active", preferLocalCache: true }`
       调用；
    3. 省略 `preferLocalCache`，分别以 `{ mode: "local-first" }`（命中缓存）与
       `{ mode: "active" }`（即使缓存存在）调用；
    4. 令 `localHeader` 命中，以
       `{ mode: "local-first", preferLocalCache: true, forceRefresh: true }`
       调用。
  - **预期结果**：
    1. 步骤 1 触发 `lazyPrivateSource`，返回 `source: "cache"`，且 `swarmHeader`
       调用次数为 `0`；
    2. 步骤 2 回退调用 `swarmHeader(context, url, false, "active")` 恰好 `1`
       次，返回 `source: "remote"`（非 `"cache"`）；
    3. 步骤 3 中 `mode: "local-first"` 默认走 `localHeader`
       命中缓存，`mode: "active"`
       默认跳过 `localHeader` 直接调用
       `swarmHeader(context, url, false, "active")`；
    4. 步骤 4 绕过 `localHeader` 直接调用
       `swarmHeader(context, url, true, "local-first")`
       恰好 `1` 次。

### 2.2 `publish` 与 `unpublish` 边界

- **TC-P1：`publish` 的 `recursiveRoots` / `retainedRecursive`
  严格分离、前置预检与幂等早退**
  - **前置条件**：基于本地测试 Swarm（含 v7 快照），准备一个带子块依赖的普通内容
    `contentCid`（需经 `artifactType` 包装），以及一个已有旧版本 Artifact
    `expectedCid`（带前驱依赖）；spy 拦截底层提交／浅 CAR 提供入口（`prepareNamesPublication`
    / `provideShallowContent`）与 `context.store` pin 行为。
  - **操作步骤**：
    1. 传入空 `swarm` 调用 `publish`；
    2. 传入非法／未就绪 `swarm` 调用 `publish`；
    3. 同时传入 `snapshot: true` 与 `expect: expectedCid` 调用 `publish`；
    4. 在已占用 Name 上不传 `expect` 或传入错误 `expect` 调用 `publish`；
    5. 传入正确 `expect: expectedCid` 发布普通内容 `contentCid`，捕获
       `recursiveRoots` 与 `retainedRecursive`；
    6. 使用 `--snapshot`（或 `appSchemaCid` 直连类型）发布与当前 `existing`
       完全相同的 CID，观察 `head.write` / `writeNamesHead` 调用次数；
    7. 分别模拟提交阶段 `writeNamesHead` 抛错、提交后刷新
       `swarmHeader(..., true)`
       抛错与连续 8 次 412 冲突。
  - **预期结果**：
    1. 缺 `swarm` 抛出
       `HostError("Publication requires a selected Swarm configuration URL or alias.")`；
    2. 非法 `swarm` 在 `pointer` 预检阶段即失败，**未**为 `contentCid`
       留下新的本地 pin；
    3. `snapshot && expect` 抛出
       `HostError("Snapshots cannot replace an occupied Name.")`；
    4. 占用冲突抛出 `HostError`，退出码为
       `3`、`code === "EDIT_CONFLICT"`、`stage === "publication"`，且保留原有提示文案；
    5. 步骤 5 中 `recursiveRoots` 包含
       `dependencies(contentCid) ∪ { candidate } ∪ dependencies(expectedCid)`，而
       `retainedRecursive` **仅**包含
       `{ candidate } ∪ dependencies(expectedCid)`，不包含被包装前的独立
       `contentCid` 依赖；
    6. 步骤 6 幂等早退返回 `candidate`，`writeNamesHead` 调用次数为 `0`；
    7. 步骤 7 三种错误文案分别匹配
       `HEAD publication unconfirmed:`、`Publication committed as ${candidate}, but its HEAD/subscription refresh failed:`
       与 `HEAD is busy; candidate ${candidate} remains retained.`。

- **TC-P2：旧版 v2–v6 `publish ipab` 兼容与 v7 根元数据保护边界**
  - **前置条件**：分别构造一个旧版 v2–v6 `names` 快照 Swarm（含现有根名 `ipab`
    对应 `OLD_META_CID`）与一个 v7 快照 Swarm（含
    `.bundle.yaml`、`root.typeFile`、`root.entryFile`）。
  - **操作步骤**：
    1. 在旧版 v2–v6 快照上执行 `publish` 更新根名 `ipab`（传入新 Meta
       `NEW_META_CID` 与 `expect: OLD_META_CID`）；
    2. 在 v7 快照上执行 `publish` 写入普通路径（如 `docs/readme`）与 `ipab`；
    3. 在 v7 快照上尝试 `publish` 写入受保护根元数据路径（`.bundle.yaml`、
       `root.typeFile`、`root.entryFile` 及其一级前缀子路径）。
  - **预期结果**：
    1. 步骤 1 通过 `allowLegacyNames: true` 走 `prepareNamesPublication`，
       `protectedRootNames(snapshot)` 为空不被拦截，成功更新 `ipab` 指向
       `NEW_META_CID`；
    2. 步骤 2 成功提交，不被 v7 根元数据保护误拦；
    3. 步骤 3 被 `protectedRootNames` 拒绝抛出 `HostError`，不修改 HEAD。

- **TC-P3：`unpublish` 经由 `writeNamesHead` 提交（补齐私有锁与 Pivot Write
  Receipt）及错误契约**
  - **前置条件**：构造带 Pivot／多成员配置的联网 Swarm（mock `writeWithReceipt`
    / Pivot receipt RPC 与 `state-pin-*` 私有锁），并准备已发布的 Name
    `demo/item`
    （目标 `oldCid`）；另准备一个 `local` Swarm。
  - **操作步骤**：
    1. 缺少 `swarm` 调用 `unpublish`；
    2. 对不存在的 Name 调用 `unpublish`；
    3. 对 `demo/item` 传入错误 `expect` 调用 `unpublish`；
    4. 对联网多成员 Swarm 的 `demo/item` 传入正确 `expect: oldCid` 调用
       `unpublish`，监听 `writeNamesHead` / `writeWithReceipt` 与直接
       `head.write`；
    5. 模拟首次写入返回 CAS 412 后第二次成功，验证重试；
    6. 在 `local` Swarm 上执行 `unpublish`，验证本地兼容；
    7. 分别模拟提交失败、提交后刷新失败与 8 次 412 冲突。
  - **预期结果**：
    1. 缺 `swarm` 抛出
       `HostError("Unpublish requires a selected Swarm configuration URL or alias.")`；
    2. 缺失 Name 抛出 `HostError`（退出码 `1`，文案含
       `is missing; nothing was removed.`）；
    3. `expect` 不匹配抛出 `HostError`（退出码
       `3`、`code === "EDIT_CONFLICT"`、`stage === "publication"`）；
    4. 步骤 4 **经由 `writeNamesHead` 提交**（触发 `state-pin-*` 私有锁与
       `writeWithReceipt` / Pivot Write Receipt），不再绕过 `writeNamesHead`
       直接调用
       `head.write`，返回 `{ name: "demo/item", targetCid: oldCid }`；
    5. 步骤 5 CAS 412 自动重试成功，移除目标 Name；
    6. 步骤 6 在 `local` Swarm 下行为 100% 兼容；
    7. 步骤 7 三种错误文案分别匹配
       `Unpublish unconfirmed:`、`Unpublish committed, but HEAD/subscription refresh failed:`
       与 `HEAD is busy; retry unpublish.`。

### 2.3 `register` 边界

- **TC-R1：`register set` / `remove` 冲突退出码 `1`、幂等 no-op 与
  `refreshAfterCommit: false`**
  - **前置条件**：构造含有效 `appSchemaCid` 应用 Bundle `appA`、`appB` 与目标
    `schemaCid` 的测试 Swarm，spy 拦截 `swarmHeader`、`writeNamesHead` 与浅 CAR
    提供函数。
  - **操作步骤**：
    1. 调用 `setSwarmAssociation` 绑定 `(schemaCid, appA, ["%"])`；
    2. 再次以相同 `appA` 调用 `setSwarmAssociation`；
    3. 未传 `replace: true` 时以不同 `appB` 调用 `setSwarmAssociation`；
    4. 传入非法 `argv`（非 `["%"]`）或非 `appSchemaCid` Bundle 调用
       `setSwarmAssociation`；
    5. 传入 `replace: true` 以 `appB` 覆盖绑定；
    6. 调用 `removeSwarmAssociation` 移除已绑定 `schemaCid`，再对不存在的
       `schemaCid` 再次调用 `removeSwarmAssociation`。
  - **预期结果**：
    1. 步骤 1 成功提交，且提交后 `swarmHeader(context, url, true)` 调用次数为
       `0`（无提交后刷新，不产生 `PIN_STALE`）；
    2. 步骤 2 命中幂等 no-op，**不**调用 `writeNamesHead` 与浅 CAR 提供；
    3. 步骤 3 抛出
       `HostError("Schema has another association; use --replace.")`，严格断言退出码为
       `1`、`code === "OPERATION_FAILED"`（严禁为 `3` / `EDIT_CONFLICT`）；
    4. 步骤 4 在写入前被领域校验拒绝抛出 `HostError`；
    5. 步骤 5 成功替换为 `appB`，提交后 `swarmHeader(..., true)` 仍为 `0` 次；
    6. 步骤 6 首次移除成功且不触发 `swarmHeader(..., true)`；二次移除抛出
       `HostError("No association exists for this Schema. Run ipab register list --swarm URL_OR_ALIAS.")`，退出码为
       `1`、`code === "OPERATION_FAILED"`。

- **TC-R2：`register` 只读发现（`swarmRegistrations` /
  `swarmAssociation`）单次刷新与 v7 / 旧版分派**
  - **前置条件**：分别准备 v7 与旧版快照 Swarm；通过 mock `localHeader` 与
    `swarmHeader` 构造“缓存缺 Meta”及“缓存有 Meta 但缺目标 `schemaCid`”场景。
  - **操作步骤**：
    1. 缓存缺 Meta 时调用 `swarmRegistrations`，验证强制刷新与按 `schemaCid`
       字典序排序；
    2. 在 `local-first` 模式下缓存未命中目标 `schemaCid` 时调用
       `swarmAssociation(context, url, schemaCid, "local-first")`，分别测试“刷新后命中”与“刷新后仍未命中”；
    3. 在 `active` 模式下调用
       `swarmAssociation(context, url, schemaCid, "active")`；
    4. 对比 v7 快照（应走 `resolveSnapshotName`）与旧版快照（回退
       `registryAssociations`）的查询结果。
  - **预期结果**：
    1. `swarmRegistrations` 触发恰好 `1` 次强制刷新，返回数组严格按 `schemaCid`
       字典序升序且 `argv` 为 `["%"]`；
    2. `swarmAssociation` 在缓存未命中时至多触发 `1`
       次强制刷新（刷新后仍未命中时返回 `undefined` 且不二次刷新）；
    3. `active`
       模式不误用过时本地缓存；v7 与旧版快照对同一注册数据返回完全一致的关联结果。

### 2.4 `templates` 边界

- **TC-T1：CAS 412 重试间隙 `meta.templatePath` 漂移检测（退出码 `3`）与
  `removeSwarmTemplate` 契约**
  - **前置条件**：构造测试 Swarm，含有效模板 Bundle `tplA`、`tplB`，并在 mock
    `BoundHead` 中注入“首次写入返回 HTTP 412 冲突，随后读回的新快照已将
    `meta.templatePath` 从 `templates` 变更为 `templates-v2`”。
  - **操作步骤**：
    1. 在上述漂移注入下调用 `setSwarmTemplate(context, url, "starter", tplA)`；
    2. 在上述漂移注入下调用
       `removeSwarmTemplate(context, url, "starter", oldCid)`；
    3. 恢复正常 HEAD，测试 `removeSwarmTemplate`：缺失模板 Name、错误
       `--expect`、正确 `--expect` 及提交三类错误文案。
  - **预期结果**：
    1. 步骤 1 抛出
       `HostError("Template Meta path changed during publication; inspect and retry. Content remains pinned.", 3, "EDIT_CONFLICT", "publication")`，且**未**向漂移后的新路径发起二次写入；
    2. 步骤 2 抛出
       `HostError("Template Meta path changed during removal; inspect and retry.", 3, "EDIT_CONFLICT", "publication")`，且**未**删除漂移后的新路径；
    3. 步骤 3 中缺失 Name 抛退出码
       `1`（`Template Name "..." is missing; nothing was removed.`），错误
       `--expect` 抛退出码 `3` / `EDIT_CONFLICT`，正常删除返回完整字段
       `{ swarm, templatePath, metaCid, selector, name, reference, targetCid }`，三类提交错误文案分别为
       `Template removal unconfirmed:`、`Template removal committed, but HEAD/subscription refresh failed:`
       与 `HEAD is busy; retry the template removal.`。

- **TC-T2：多级嵌套模板路径、`stopAtBundle: true` 与 `resolveTemplateSelector`
  热缓存回退**
  - **前置条件**：在 v7 与旧版快照 Swarm 中分别发布多级嵌套模板路径 `team/node`
    与 `org/app/starter`（模板 Bundle 内部包含 `.bundle.yaml`
    及多个子文件／子目录）。
  - **操作步骤**：
    1. 调用 `swarmTemplates(context, url)` 列举全部模板；
    2. 调用 `swarmTemplates(context, url, "team/node")` 精确选择；
    3. 测试 `resolveTemplateSelector`：缓存命中直接返回、缓存未命中走 `active`
       拉取、缓存缺 Meta 或未命中触发单次强制刷新、刷新后仍缺失；
    4. 调用 `removeSwarmTemplate` 删除 `org/app/starter` 并重新列举。
  - **预期结果**：
    1. 步骤 1 在 v7 与旧版快照下均返回 `team/node` 与 `org/app/starter`
       两条完整层级路径，`listSubtreeNames(..., meta.templatePath, false)`
       遇到模板 Bundle 节点即停止（`stopAtBundle: true`），不将 Bundle 内部文件暴露为伪模板条目；
    2. 步骤 2 精确解包 `artifactValue` 并通过 `inspectTemplate` 返回目标模板；
    3. 步骤 3 热缓存命中时 0 次远端拉取，未命中至多 1 次强制刷新，仍未找到抛出
       `HostError('Template Name "<name>" was not found after refreshing HEAD.')`；
    4. 步骤 4 成功删除 `org/app/starter`，保留 `team/node`。

### 2.5 `skills`（发现侧）边界

- **TC-S1：`swarmSkills` 缓存命中但 `requested` 缺失项单次强制刷新与领域校验**
  - **前置条件**：构造测试 Swarm，本地缓存快照 `hasMeta === true` 且仅包含
    `skill-a`，远端最新快照包含 `skill-a` 与 `skill-b`（同时准备“远端也缺
    `skill-c`”场景）；另准备缺 `meta.skillPath`（分别针对 `stateBundle` 与旧版
    Meta）、含子目录路径 `nested/skill`、非法 schema、缺失 `SKILL.md`
    frontmatter 与重复 `skillIdentity` 的测试快照。
  - **操作步骤**：
    1. 请求 `swarmSkills(context, url, ["skill-a", "skill-b"], owner)`；
    2. 请求 `swarmSkills(context, url, ["skill-a", "skill-c"], owner)`；
    3. 分别对上述 5 类非法／异常快照调用 `swarmSkills`。
  - **预期结果**：
    1. 步骤 1 首次读缓存后发现缺失 `skill-b`，自动执行恰好 `1` 次
       `forceRefresh: true` 读取并返回 `skill-a` 与 `skill-b`；
    2. 步骤 2 执行恰好 `1` 次 `forceRefresh: true`
       后不再二次刷新，按既有契约返回／报告缺失项；
    3. 步骤 3 中 `meta.skillPath` 缺失时精确区分 `stateBundle`
       与旧版 Meta 两条文案；子目录 `/` 路径、非
       `skillSchema.cid`、非法 frontmatter 及同 Swarm 重复 identity 均被原样拦截抛出
       `HostError`。

- **TC-S2：`swarmSkills` Store Retention 所有权完整性（v7 与旧版）**
  - **前置条件**：在 v7 快照与旧版快照下各发布 2 个经 Artifact 包装的 Skill，spy
    记录 `context.store.retainDirect`、`context.store.confirmDirectRetained`、
    `context.store.registerOwnerAsync` 的调用参数。
  - **操作步骤**：
    1. 分别在 v7 快照与旧版快照上执行
       `swarmSkills(context, url, undefined, owner)`。
  - **预期结果**：
    1. v7 快照下断言以 `owner` 调用 `retainDirect(owner, [rootId])` 与
       `confirmDirectRetained(owner, [rootId])`，`registerOwnerAsync(owner, roots)`
       的 `roots` 集合包含全部枚举目标 CID 及 `artifactValue` 链上所有保护节点；
    2. 旧版快照下断言 `metaCid(snapshot)` 经 `protect` 纳入 `roots` 并注册给
       `owner`，与迁移前所有权集合完全一致。

---

## 3. 既有测试套件无修改回归矩阵

所有既有测试文件**严禁修改断言以迎合本次重构**，必须原样 100% 全绿通过：

| 回归领域                             | 既有测试文件（`apps/cli/test/`）                                                                                              | 核心回归验证点                                                                                                    | 运行层                        |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `publish` / `unpublish`              | `swarm.test.ts`、`swarm-workflow.test.ts`、`local-swarm.test.ts`、`mvp-contract.test.ts`、`content-provider.test.ts`          | 普通发布／Artifact 链、直连类型、`--snapshot`、`--expect` 冲突码、浅 CAR、v7/旧版快照、`local` Swarm、`unpublish` | `unit` / `mock`（`test-ci`）  |
| `publish` / `unpublish`（真实 Kubo） | `pivot-service-e2e.test.ts`、`kubo-pivot-e2e.test.ts`                                                                         | 真实 Kubo 多节点下 Pivot Write Receipt、`writeNamesHead` 提交与同步                                               | `release-e2e`（具备 Kubo 时） |
| `register`                           | `swarm-workflow-catalog.test.ts`、`swarm.test.ts`、`open.test.ts`、`mvp-contract.test.ts`                                     | `register list/set/remove`、多 `--swarm`、`active`/`local-first`、`open` 关联解析、daemon 同步                    | `unit` / `mock`（`test-ci`）  |
| `templates`                          | `templates.test.ts`、`template-bundles.test.ts`、`template-presentation.test.ts`、`swarm-workflow-catalog.test.ts`            | `templates list/get/set/remove`、`resolveTemplateSelector`、模板类型校验、daemon 同步                             | `unit` / `mock`（`test-ci`）  |
| `skills`（含 `skills sync` 不变）    | `skills.test.ts`、`skills-cli.test.ts`、`skills-installer.test.ts`、`bundled-skills.test.ts`、`swarm-workflow-daemon.test.ts` | `swarmSkills` 发现与校验、`skills sync` 本机安装、账本与安全路径零回归、daemon 同步                               | `unit` / `mock`（`test-ci`）  |
| 底层 UnixFS 与 `ipab fs`             | `unixfs-tree.test.ts`、`swarm-fs.test.ts`、`fs-cli.test.ts`、`swarm-meta.test.ts`                                             | `swarm-fs.ts` 薄门面公开 API 兼容、`commitSwarmPaths` / `readSwarmFsSnapshot`、v7 根元数据保护                    | `unit` / `mock`（`test-ci`）  |

---

## 4. 验收命令与覆盖率门禁

1. **开发期定向 Vitest 回归**：
   ```bash
   pnpm --filter @ipab/cli exec vitest run \
     test/commands-on-unixfs.test.ts \
     test/swarm-fs.test.ts \
     test/fs-cli.test.ts \
     test/unixfs-tree.test.ts \
     test/swarm.test.ts \
     test/swarm-workflow.test.ts \
     test/swarm-workflow-catalog.test.ts \
     test/swarm-workflow-daemon.test.ts \
     test/local-swarm.test.ts \
     test/mvp-contract.test.ts \
     test/templates.test.ts \
     test/skills.test.ts \
     test/skills-cli.test.ts
   ```
2. **真实 Kubo 回归（具备受管 Kubo 环境时必跑）**：
   ```bash
   pnpm --filter @ipab/cli exec vitest run \
     test/pivot-service-e2e.test.ts \
     test/kubo-pivot-e2e.test.ts
   ```
3. **覆盖率门槛（强制）**：
   - 运行 `pnpm --filter @ipab/cli run test-coverage` 与根目录
     `pnpm test-coverage`，满足四项全局阈值：`branches >= 90%`、`functions >= 90%`、`lines >= 90%`、`statements >= 90%`；
   - 确保新增 `apps/cli/src/swarm-fs-core.ts` 与重构后的
     `apps/cli/src/swarm-fs.ts`、
     `apps/cli/src/swarm.ts`
     核心分支均由测试覆盖，不通过排除文件或降低阈值换取通过。
4. **根目录全量门禁（提交前必过）**：
   - 执行根目录 `pnpm check`（含
     `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`），全部通过且
     `--max-warnings=0`。

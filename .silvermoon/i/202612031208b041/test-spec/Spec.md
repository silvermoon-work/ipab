# 测试规格：Bundle 类型关联 Skill

## 1. 基线与映射

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `73aa336839df365a8d7d8236f93d3ba42f0482a8`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `99515c234f5b4a116e044e6e910e0c0eb75dfb55`）
- **前置测试范围**：[test-scope/Spec.md](../test-scope/Spec.md)（tree ID
  `4cffb9e0e875fc73382c58c98f631cec9e5f1761`）
- **上游依赖基线**：默认建立在 `swarm-unixfs-layer`（`202612031208301a`）的
  `readSwarmFsSnapshot` / `commitSwarmPaths` / `applyUnixfsMutations` 与
  `commands-on-unixfs`（`202612031208d54f`）已完成合入之上。

## 2. 可执行 Vitest 用例规格

### 2.1 `apps/cli/test/skills.test.ts`（`skill-definition` 元数据提取与 Daemon 槽位故障隔离层）

- **TC-S1：`inspectSkillBundle` 合法 Skill 元数据提取与 `skillIdentity`
  委托兼容**
  - **前置条件**：在独立临时 Store 中构建包含合法 `SKILL.md` frontmatter 的精确
    `skillSchema` Bundle，包含 `name`、`description` 及可选字段 `license`、
    `compatibility`、`metadata`、`allowed-tools`。
  - **操作步骤**：
    1. 使用 `openBundle` 打开该 Skill Bundle，调用
       `inspectSkillBundle(bundle)`；
    2. 对同一 `bundle` 调用 `skillIdentity(bundle)`；
    3. 再构造仅含必填 `name` 与 `description` 的最小合法 Skill Bundle 并调用
       `inspectSkillBundle`。
  - **预期结果**：
    1. 返回完整 `SkillMetadata`，其中 `name`、`description`、`license`、
       `compatibility`、`metadata` 精确匹配，`"allowed-tools"` 映射为
       `allowedTools`；
    2. `skillIdentity(bundle)` 返回值与
       `(await inspectSkillBundle(bundle)).name`
       一致；
    3. 最小 Skill Bundle 返回 `name` 与 `description`，未声明的可选字段为
       `undefined`。

- **TC-S2：`inspectSkillBundle` 非法元数据与非法 Bundle 拒绝矩阵**
  - **前置条件**：在临时 Store 中分别构造下列异常夹具：
    - (a) 缺失 `description`、空串 `""`、非字符串（如数字/数组）或长度 1025 字符
      的 `description`；
    - (b) 非法 `name`（含大写/下划线/连续连字符）或长度 65 字符的 `name`；
    - (c) `SKILL.md` 体积超过 8 MiB；
    - (d) `entry !== "SKILL.md"`、非精确 `skillSchema`（如普通内容 Bundle 或
      Artifact 包装）或 `bundle.validation.status !== "validated"`。
  - **操作步骤**：对每组夹具依次调用 `inspectSkillBundle(bundle)` 与
    `skillIdentity(bundle)`。
  - **预期结果**：
    - (a) 抛出 `HostError`，消息包含 `Invalid Skill frontmatter description.`；
    - (b)(c)(d) 均抛出明确 `HostError` 拒绝，绝不返回部分元数据或降级成功。

- **TC-S3：`syncDaemonSwarm` 独立 `"typeSkills"` 槽位与双向故障隔离**
  - **前置条件**：构造 mock
    `officialSkillsPort`（记录所有调用）及 Swarm 同步夹具，
    同时包含 `<skillPath>/global/*` 与 `<skillPath>/types/<schemaCid>`
    关联，以及
    `templates` 与 `registry` 条目。
  - **操作步骤**：
    1. 正常场景执行 `syncDaemonSwarm(context, swarm, port)`；
    2. 模拟本机 Agent 目录中存在冲突文件导致 `syncDaemonSkills`（`"skills"`
       槽位）
       抛错，再次执行 `syncDaemonSwarm`；
    3. 恢复 `"skills"` 槽位，反向在 `types/`
       下注入指向 Artifact 包装的非法条目使
       `syncSwarmTypeSkills`（`"typeSkills"` 槽位）抛错，再次执行
       `syncDaemonSwarm`。
  - **预期结果**：
    1. `DaemonSyncSummary.skills.count` 仅计 `global/*` 同步数，
       `DaemonSyncSummary.typeSkills.count` 仅计 `types/*` retain 数，且
       `officialSkillsPort` 仅收到 `global/*` 目标、未收到任何 `types/*` Skill；
    2. `"skills"` 槽位记录错误，而 `"typeSkills"`、`"templates"`、`"registry"`
       均独立执行成功且 `summary.typeSkills` 记录成功计数与本地 retain；
    3. `"typeSkills"` 槽位记录错误，而
       `"skills"`（global 安装）、`"templates"`、
       `"registry"` 仍正常完成，互不阻塞。

### 2.2 `apps/cli/test/swarm-workflow-catalog.test.ts`（`global/` & `types/` 布局、空目录兼容与原子多路径提交层）

基于既有 `createWorkflowHarness` 与独立临时 Store：

- **TC-C1：`global/` & `types/` 路径布局、空目录兼容、遗留平铺忽略与结构校验**
  - **前置条件**：准备 Swarm Root v7 与 legacy v2–v6 快照夹具。
  - **操作步骤**：
    1. 在 v7 与 legacy v2–v6 下分别构造缺失 `<skillPath>/global` 与缺失
       `<skillPath>/types` 的快照，调用 `swarmSkills` 与 `swarmTypeSkills`；
    2. 在 `<skillPath>/` 根下保留遗留平铺条目 `ipab/skills/ipab`（不建 `global/`
       或同时存在 `global/`），调用 `swarmSkills` 与 `swarmTypeSkills`；
    3. 在 `global/` 下写入嵌套路径 `ipab/skills/global/a/b`，调用
       `swarmSkills`；
       在 `types/` 下写入嵌套路径 `ipab/skills/types/<schemaCid>/extra`，调用
       `swarmTypeSkills`；
    4. 在 `types/` 下写入非法 CID 叶段 `ipab/skills/types/not-a-cid`，调用
       `swarmTypeSkills`；
    5. 在 `global/` 下写入两个不同路径但具有相同 frontmatter `name`
       的 Skill，调用
       `swarmSkills`。
  - **预期结果**：
    1. v7 与 legacy v2–v6 下目录缺失均返回 `[]` 且不报错；
    2. 根下遗留平铺条目被静默忽略，不报错、不触发自动迁移；
    3. 分别抛出
       `HostError("Skill Name \"ipab/skills/global/a/b\" must be flat under ipab/skills/global.")`
       与
       `HostError("Type Skill Name \"ipab/skills/types/<schemaCid>/extra\" must be flat under ipab/skills/types.")`；
    4. 抛出 `HostError`（要求规范 CIDv1）；
    5. 抛出 `HostError`（同一 Swarm 内 `global/*` `identity` 必须唯一）。

- **TC-C2：链接形态差异（`global/*` 兼容 Artifact vs `types/*`
  严拒 Artifact）与超长 `skillPath` 边界**
  - **前置条件**：准备直接 Skill Bundle CID `skillCid`、经 Artifact 包装的同内容
    `artifactCid`、非 Skill Bundle CID `otherCid`，以及自定义长 `skillPath`
    Swarm。
  - **操作步骤**：
    1. 在 `global/demo` 下分别放置 `skillCid` 与 `artifactCid`，调用
       `swarmSkills`；
    2. 在 `types/<schemaCid>` 下放置 `artifactCid` 或 `otherCid`，分别调用
       `swarmTypeSkills` 与 `swarmTypeSkill`；
    3. 对 `setSwarmSkill` 传入 `skillCid: artifactCid` 或 `skillCid: otherCid`；
    4. 在自定义 `skillPath`（长度 196）的 Swarm 上调用 `setSwarmSkill` 绑定
       `--type <59-char-cid>`（拼接总长 > 256）；
    5. 在缺失 `meta.skillPath` 的 v7 `stateBundle` 与 legacy Meta Swarm 上调用
       `swarmSkills`、`swarmTypeSkills`、`setSwarmSkill`。
  - **预期结果**：
    1. 两种形态下 `swarmSkills` 均正确解包校验并返回直接 `skillCid` 与
       `identity`/`description`；
    2. `swarmTypeSkills` 与 `swarmTypeSkill` 均不调用 `artifactValue`，严格抛出
       `HostError` 拒绝 Artifact 与非 Skill Bundle；
    3. `setSwarmSkill` 在 CAS 前静态校验直接抛错拒绝（零 HEAD 写入）；
    4. 经 `formalName` 抛错拒绝（退出码 `1`），不截断路径、不写入 HEAD；
    5. 按既有引导错误信息区分 v7 `stateBundle` 与 legacy Meta 抛出 `HostError`。

- **TC-C3：`setSwarmSkill` 单次 HEAD
  CAS 原子多路径写入、冲突保护、漂移检测与幂等**
  - **前置条件**：新建 Swarm，记录初始 `head0`；准备两个合法 Skill Bundle
    `skillA`
    （`identity: "alpha"`）与 `skillB`（`identity: "beta"`）及两个规范 Schema
    CID `schema1`、`schema2`。
  - **操作步骤**：
    1. 调用 `setSwarmSkill` 同时传入
       `{ skillCid: skillA, global: true, types: [schema2, schema1, schema1], replace: false }`；
    2. 以完全相同的输入再次调用 `setSwarmSkill`（全量幂等）；
    3. 调用 `setSwarmSkill` 传入
       `{ skillCid: skillB, global: false, types: [schema1, schema3], replace: false }`
       （`schema1` 已指向 `skillA`，`schema3` 为空）；
    4. 对步骤 3 改传 `replace: true` 重新调用；
    5. 调用 `setSwarmSkill` 传入
       `{ skillCid: skillB, global: true, types: [schema1], replace: false }`
       （`schema1` 已等于 `skillB`，`global` 为新增）；
    6. 在 mock CAS 重试期间修改 `meta.skillPath`，调用 `setSwarmSkill`。
  - **预期结果**：
    1. 仅推进 **1 次**
       HEAD（`previousHeadCid === head0`，`headCid !== head0`），
       `types` 自动去重并按字典序写入 `global/alpha`、`types/<schema1>`、
       `types/<schema2>`，全部为直接 Skill Bundle CID，返回完整
       `SetSwarmSkillResult`
       （各项 `changed: true`）；
    2. 返回 `changed: false`、`headCid === previousHeadCid`，不产生新 HEAD、不发
       Pivot Receipt；
    3. 抛出 `HostError`（退出码 `3`、`code === "EDIT_CONFLICT"`、
       `phase === "publication"`），**整批中止、零写入**（`types/<schema3>`
       不存在且 `headCid` 未变）；
    4. 单次 HEAD CAS 原子覆盖 `types/<schema1>` 并新增 `types/<schema3>`，
       `previousCid` 分别记录 `skillA` 与 `null`；
    5. 仅提交差异路径 `global/beta`，结果中 `global` 标记 `changed: true`、
       `schema1` 标记 `changed: false`；
    6. 检测到 `meta.skillPath` 并发漂移，抛出退出码
       `3`（`EDIT_CONFLICT`）且不写入。

- **TC-C4：`removeSwarmSkill` 原子多路径移除、空父目录裁剪与全量存在性校验**
  - **前置条件**：承接 TC-C3，Swarm 中存在 `global/alpha`、`types/<schema1>`、
    `types/<schema2>`，底层 Skill Bundle 存在于本地 Store。
  - **操作步骤**：
    1. 调用 `removeSwarmSkill` 传入
       `{ globalName: "alpha", types: [schema1, missingSchema] }`；
    2. 调用 `removeSwarmSkill` 传入
       `{ globalName: "alpha", types: [schema1, schema2] }`；
    3. 检查 Swarm v7 UnixFS 树、`context.store` 中 `skillA`
       块以及模拟本机已安装文件。
  - **预期结果**：
    1. 因 `missingSchema` 缺失，抛出 `HostError`（退出码
       `1`、`code === "SKILL_NOT_FOUND"`、
       `phase === "state"`），**整批中止**，`global/alpha` 与 `types/<schema1>`
       保持原样；
    2. 在**同一次 HEAD CAS** 中移除全部 3 条关联，`removed` 列表记录各自
       `removedCid`；
    3. v7 下空父目录 `types/`（以及在全部全局 Skill 清空后的 `global/` 与
       `<skillPath>/`）自动裁剪；底层 `skillA` 仍在本地 Store 中，本机已安装文件
       未被删除。

- **TC-C5：`swarmTypeSkills` / `swarmTypeSkill` 查询语义与新建 Swarm Seed 路径**
  - **前置条件**：新建 Swarm 并通过 `setSwarmSkill` 关联 `schema1 -> skillA`。
  - **操作步骤**：
    1. 校验新建 Swarm 初始快照中内置 `ipab` Skill 路径；
    2. 在成员节点缓存过旧快照后，调用
       `swarmTypeSkill(member, url, schema1, { mode: "local-first" })`
       （默认允许刷新）与 `{ forceRefresh: false }`（对应 `--no-refresh`）；
    3. 调用 `swarmTypeSkills(member, url)`。
  - **预期结果**：
    1. 初始快照仅存在 `ipab/skills/global/ipab`（直接 Skill Bundle
       CID），不存在旧
       路径 `ipab/skills/ipab`；
    2. 默认 `local-first` 缓存未命中时触发单次强制刷新并命中返回
       `TypeSkillAssociation`；`forceRefresh: false` 时不刷新、返回
       `undefined`；
    3. `swarmTypeSkills` 按 `schemaCid` 字典序返回完整关联列表，含 `name`、
       `schemaCid`、`cid`、`identity`、`description`。

### 2.3 `apps/cli/test/skills-cli.test.ts`（`ipab skills set/remove/list/show/sync` CLI 全链路层）

- **TC-L1：参数解析、退出码 `2`（`INVALID_ARGUMENT`）与 Node / `skills@1.9.1`
  门禁隔离**
  - **前置条件**：构造临时 CLI 状态目录与 `runCli`
    测试环境；准备一个禁用或返回不可用
    Node 版本（如 `< 22.20`）/ 阻断 `npx` installer 的环境夹具。
  - **操作步骤**：
    1. 依次运行非法参数组合：
       - `skills set <cid>`（缺少 `--global` 与 `--type`）；
       - `skills remove`（缺少 `--global` 与 `--type`）；
       - `skills remove --global a --global b`（重复 `--global`）；
       - `skills remove --global Bad_Name`（非法名称）；
       - `skills set <cid> --type not-a-cid`（非法 CID）；
       - `skills show` 或 `skills show a b`（位置参数个数错误）；
       - `skills show <cid> --refresh --no-refresh`（互斥刷新选项）；
       - `--swarm a --swarm b skills list`（重复 `--swarm`）；
    2. 在禁用 `skills@1.9.1` / 不可用 Node 版本的环境下，依次运行 `skills set`、
       `skills remove`、`skills show` 以及 `skills --help` / 各子命令 `--help`；
    3. 在同一禁用环境下运行 `skills sync` 与 `skills list`。
  - **预期结果**：
    1. 所有非法参数均在 `parse()` 阶段返回退出码
       `2`（`code: "INVALID_ARGUMENT"`，
       `phase: "arguments"`）；
    2. `skills set`、`skills remove`、`skills show` 均**不触发** Node ≥ 22.20 或
       `skills@1.9.1` 门禁并正常完成；`--help` 准确列出
       `list/show/set/remove/sync`
       及选项说明；
    3. `skills list` 与 `skills sync` 仍按既有规则经过 `manageSkills` 门禁检查。

- **TC-L2：`ipab skills set` 全输入形态与文本 / `--json` 输出**
  - **前置条件**：准备本地 Skill `.car` 文件、含 `.bundle.yaml`
    的 Skill 目录、不含
    `.bundle.yaml` 的裸 `SKILL.md` 目录、已发布到 Swarm 的 Artifact 包装 Skill
    URI
    （`ipab://local/published/demo-skill`）及直接 Skill CID。
  - **操作步骤**：
    1. 分别以直接 CID、Swarm URI（Artifact 包装）、本地 `.car`、含
       `.bundle.yaml`
       目录调用 `ipab --json skills set <SKILL> --global --type <schemaCid>`；
    2. 以不含 `.bundle.yaml` 的裸 `SKILL.md` 目录调用
       `ipab skills set <dir> --global`；
    3. 分别以文本模式和 `--json`
       模式验证首次创建、幂等重复执行（`Unchanged:`）、
       冲突未传 `--replace`（退出码 `3`）及 `--replace` 覆盖输出。
  - **预期结果**：
    1. 四种合法输入均成功写入直接 Skill Bundle CID；Swarm URI 自动经
       `resolveReference` 解包 Artifact；本地目录/CAR 快照使用的临时 `Ownership`
       在命令结束后已释放（无残留临时 owner）；
    2. 裸 `SKILL.md` 目录被明确拒绝，返回退出码
       `1`（`OPERATION_FAILED`）并提示先
       构建 Skill Bundle；
    3. 文本输出匹配 `Skill: <identity> (<cid>)` / `HEAD: <headCid>`
       / 逐项状态行，
       幂等输出 `Unchanged: <identity> (<cid>) (HEAD <headCid>)`；`--json` 与
       `SetSwarmSkillResult` Schema 完全一致。

- **TC-L3：`ipab skills remove` CLI 行为与错误码**
  - **前置条件**：Swarm 已通过 `skills set` 建立 `global/demo` 与
    `types/<schema1>`。
  - **操作步骤**：
    1. 运行 `ipab skills remove --global demo --type <schema1>`（文本与
       `--json`）；
    2. 对已移除的目标再次运行 `ipab --json skills remove --type <schema1>`。
  - **预期结果**：
    1. 返回退出码 `0`，文本输出包含 `Removed 2 Skill association(s) (HEAD ...)`
       与
       `was <removedCid>`；`--json` 匹配 `RemoveSwarmSkillResult`；
    2. 返回退出码 `1`，`--json` 错误对象包含 `code: "SKILL_NOT_FOUND"` 与
       `phase: "state"`。

- **TC-L4：`ipab skills show` 多形态解析优先级、刷新策略与未关联退出码**
  - **前置条件**：配置默认 Swarm `local` 与另一 Swarm `other`；在 `other` 中关联
    `schemaA -> skillA`，发布含 `schemaA` 的内容 Bundle
    `contentA`（含 Artifact 包装
    路径 `ipab://other/docs/spec`）；在本地准备直接内容 `.car` 与 Artifact 包装
    `.car`；
    准备未关联的 `dag-cbor` Schema CID `unmappedSchema`。
  - **操作步骤**：
    1. 全局默认 Swarm 为 `local`（或显式传 `--swarm local`）时，运行
       `ipab --json skills show ipab://other/docs/spec`；
    2. 运行
       `ipab --json --swarm other skills show <local-content-car-or-dir>`（覆盖
       直接内容 Bundle 与 Artifact 包装两种本地输入）；
    3. 运行 `ipab --json --swarm other skills show <schemaA>`（精确 `schemaCid`
       命中）；
    4. 运行 `ipab --json --swarm other skills show <contentA>`（精确 `schemaCid`
       未命
       中，二次探测内容 Bundle 提取 `content.schemaKey`）；
    5. 运行 `ipab --swarm other skills show <unmappedSchema>`（文本模式）与
       `ipab --json --swarm other skills show <unmappedSchema>`（JSON 模式）；
    6. 验证 `--refresh`、`--no-refresh` 与默认 `local-first`
       缓存未命中单次刷新。
  - **预期结果**：
    1. URI 中的 `other` 优先于 `--swarm local` 与默认 Swarm，返回
       `resolvedFrom: "uri"`、`contentCid`、`reference: "ipab://other/docs/spec"`、
       `identity`、`cid`、`description`；
    2. 本地直接内容与 Artifact 包装均提取内层 `schemaKey` 并返回
       `resolvedFrom: "local"`；
    3. 精确 `schemaCid` 优先命中，返回 `resolvedFrom: "schema"`（不含
       `contentCid`）；
    4. 二次探测成功，返回 `resolvedFrom: "content"` 与 `contentCid`；
    5. 忽略二次探测非 Bundle 错误并按原 `unmappedSchema` 返回退出码 `1`
       （`code: "SKILL_NOT_FOUND"`，`phase: "state"`）；文本模式在 `stderr`
       输出含
       `ipab skills set SKILL --type <unmappedSchema>` 的引导提示；`--json` 输出
       结构化错误对象；
    6. `--refresh` 强制刷新、`--no-refresh` 仅读本地缓存、默认缓存未命中触发单次
       刷新。

- **TC-L5：`ipab skills list` 双表展示与 `ipab skills sync` 范围/冲突保护**
  - **前置条件**：Swarm 包含 `global/ipab` 与 `types/<schemaA>`；mock
    `officialSkillsPort`；另准备仅含 `global` 或仅含 `types`
    的空侧场景以及含旧路径
    `ipab/skills/ipab` 记录的 `~/.ipab/skills/installations.json`。
  - **操作步骤**：
    1. 运行 `ipab skills list` 与 `ipab --json skills list`；
    2. 分别在 Global 为空与 Type 为空时运行 `ipab skills list`；
    3. 运行 `ipab skills sync`、`ipab skills sync ipab`、
       `ipab skills sync ipab/skills/global/ipab`；
    4. 在旧账本残留 `ipab/skills/ipab` 状态下运行 `ipab skills sync`。
  - **预期结果**：
    1. 文本依次展示 Global Skills 表与 `Type Skills:` 表（`TYPE CID` /
       `SKILL NAME` / `SKILL CID`）；`--json` 保留 `items`（含 `description`）并
       新增 `typeSkills`；
    2. 空侧分别输出 `No Global Skills.` 与 `No Type Skills.`；
    3. `skills sync` 仅扫描 `<skillPath>/global/*`，`types/*`
       绝不进入安装清单；短名
       与完整路径选择器均命中；
    4. 旧账本冲突触发既有 `Cross-source collision`
       保护，保留本机文件不被隐式覆写。

### 2.4 `apps/cli/test/swarm-workflow-daemon.test.ts` 与 `apps/cli/test/daemon-ui.test.ts`（Daemon `typeSkills` Retain 与 UI 展示层）

- **TC-D1：`syncSwarmTypeSkills` 独立 Owner Retain、v7 `metaCid`
  保护与零全局安装**
  - **前置条件**：在 `swarm-workflow-daemon.test.ts`
    中启动成员节点 daemon 同步循环，
    Owner 通过 `setSwarmSkill` 发布仅绑定在 `types/<schemaA>` 的 Skill
    `typeOnlySkill`
    （不传 `--global`）。
  - **操作步骤**：
    1. 等待成员节点完成一轮 `syncDaemonSwarm` / `syncSwarmTypeSkills`；
    2. 检查 Store owner `daemon-type-skills:<sha256(configUrl)>`
       持有的根集合及 v7 `metaCid` direct retain 状态；
    3. 执行本地 `store.gc()` 后使用 `openBundle` 读取 `typeOnlySkill`；
    4. 检查 mock `officialSkillsPort` 调用记录与成员临时
       `HOME/.agents/skills/`。
  - **预期结果**：
    1. `syncSwarmTypeSkills` 返回 `1`；
    2. `daemon-type-skills:<hash>` 持有 `typeOnlySkill` CID，v7 下 `metaCid`
       已完成
       `retainDirect` + `confirmDirectRetained`；
    3. `store.gc()` 后 `typeOnlySkill` 仍可在本地 Store 完整读取与校验；
    4. `officialSkillsPort` 未被 `syncSwarmTypeSkills`
       调用，本机 Agent 安装目录中
       **不存在** `typeOnlySkill`。

- **TC-D2：`types/*` 移除后的自动 Reconcile 回收与空目录/缺失 `skillPath`
  安全返回**
  - **前置条件**：承接 TC-D1，成员节点已通过 `daemon-type-skills:<hash>` retain
    `typeOnlySkill`。
  - **操作步骤**：
    1. Owner 调用 `removeSwarmSkill` 移除
       `types/<schemaA>`，等待成员节点执行下一轮
       `syncSwarmTypeSkills`；
    2. 对不存在 `types/` 目录的快照与缺失 `meta.skillPath`
       的旧 Meta 快照分别调用
       `syncSwarmTypeSkills`。
  - **预期结果**：
    1. 下一轮同步返回 `0`，通过 `retainDaemonRoots` 自动 `reconcile` 释放旧
       `typeOnlySkill` 在 `daemon-type-skills:<hash>` 下的 retain；
    2. 两种边界均安全返回 `0` 且不抛错、不阻断其他同步槽位。

- **TC-D3：`daemon-ui` 的 `emptySyncState()` 与 `Type Skills`
  状态 Pill 渲染**（`apps/cli/test/daemon-ui.test.ts`）
  - **前置条件**：构造 `DaemonStatusSnapshot`，分别使用
    `emptySyncState()`、成功态
    `typeSkills: { status: "synced", count: 2, error: null, updatedAt: ... }`
    与错误态
    `typeSkills: { status: "error", count: 0, error: "invalid type skill", updatedAt: ... }`。
  - **操作步骤**：
    1. 校验 `emptySyncState()` 返回对象结构；
    2. 调用 `renderDaemonUiHtml(snapshot)` 检查渲染的 HTML。
  - **预期结果**：
    1. `emptySyncState()` 包含独立的 `typeSkills` `DaemonSyncSection`；
    2. HTML 的 `syncRow` 中包含 `Type Skills` 状态 pill，与
       `Skills`、`Templates`、
       `Registry` 并列展示，并正确反映计数与错误文案。

### 2.5 `apps/cli/test/local-swarm.test.ts`（`local` Swarm Seed 与 `swarm status` 计数口径层）

- **TC-M1：`ensureLocalSwarm` 默认 Seed 路径更新**
  - **前置条件**：全新临时状态目录。
  - **操作步骤**：调用 `ensureLocalSwarm(ctx)`
    并检查初始化后的 Swarm 快照 Names。
  - **预期结果**：内置 `ipab` Skill 位于 `ipab/skills/global/ipab`（直接 Skill
    Bundle CID），不存在旧路径 `ipab/skills/ipab`。

- **TC-M2：`inspectSwarmStatus` 与 `ipab swarm status` 计数口径（`globalSkills`
  / `typeSkills` / `skills`）**
  - **前置条件**：在 Swarm 中准备 2 条 `<skillPath>/global/*`、1 条
    `<skillPath>/types/<schemaCid>`，以及 1 条遗留根下平铺条目
    `<skillPath>/legacy-flat`。
  - **操作步骤**：
    1. 调用 `inspectSwarmStatus(ctx, url)`；
    2. 分别运行 `ipab swarm status`（文本模式）与 `ipab --json swarm status`
       （JSON 模式）。
  - **预期结果**：
    1. `status.local.globalSkills === 2`、`status.local.typeSkills === 1`、
       `status.local.skills === 3`（满足
       `skills === globalSkills + typeSkills`），
       遗留根下平铺条目 `<skillPath>/legacy-flat` **不计入** `globalSkills` 与
       `typeSkills`；
    2. 文本输出包含 `Skills: 3 [global: 2, types: 1]`；`--json` 同时保留
       `local.skills` 并新增 `local.globalSkills` 与 `local.typeSkills`。

## 3. 受影响既有测试适配更新清单

### 3.1 `apps/cli/test/` 适配清单

| 测试文件                                          | 适配与新增变更明细                                                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/test/local-swarm.test.ts`               | 将既有 `"ipab/skills/ipab"` seed 断言更新为 `"ipab/skills/global/ipab"`；补充 TC-M1、TC-M2 的 `globalSkills` / `typeSkills` / `skills` 计数断言。 |
| `apps/cli/test/skills-cli.test.ts`                | 将选择器与路径示例 `"ipab/skills/ipab"` 更新为 `"ipab/skills/global/ipab"`；新增 TC-L1 至 TC-L5。                                                 |
| `apps/cli/test/skills.test.ts`                    | 将 `swarmSkills` mock 路径与 `SharedSkill` 夹具补齐 `global/` 前缀与 `description` 字段；新增 TC-S1 至 TC-S3。                                    |
| `apps/cli/test/swarm-workflow-catalog.test.ts`    | 将既有 `initialNames["ipab/skills/ipab"]`、`swarmSkills` 预期对象补齐 `global/` 路径与 `description`；新增 TC-C1 至 TC-C5。                       |
| `apps/cli/test/swarm-workflow-membership.test.ts` | 将新建 Swarm 初始 Names 断言从 `"ipab/skills/ipab"` 更新为 `"ipab/skills/global/ipab"`。                                                          |
| `apps/cli/test/swarm-workflow-daemon.test.ts`     | 对齐 `global/` 路径并新增 TC-D1、TC-D2（`types/*` 仅本地 retain、自动 reconcile 与零本机安装）。                                                  |
| `apps/cli/test/daemon-ui.test.ts`                 | 更新 `DaemonStatusSnapshot` / `emptySyncState()` 断言包含 `typeSkills`；新增 TC-D3 的 `Type Skills` pill 渲染验证。                               |
| `apps/cli/test/management.test.ts`                | 同步更新 `vi.spyOn(swarmModule, "inspectSwarmStatus").mockResolvedValue(...)` 返回夹具，补齐 `local.globalSkills` 与 `local.typeSkills` 字段。    |

### 3.2 `test/daemon-sync-assets/` 适配清单

| 文件路径                                          | 适配变更明细                                                                                                                                                                                                                           |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/daemon-sync-assets/src/testcase.ts`         | `publish` 步骤将 Skill 发布路径从 `ipab/skills/${skillName}` 更新为 `ipab/skills/global/${skillName}`（或 `ipab skills set /home/lab/skill.car --global`）；按需增加 `--type` 关联发布与本地 `store gc` 后 `bundle inspect` 验证步骤。 |
| `test/daemon-sync-assets/src/assertions.mjs`      | `syncedSkills` 断言 `skill.name === \`ipab/skills/global/${skillName}\``且校验`value.typeSkills`（若扩展了 `types/` 发布）；`installed`校验`types/`-only Skill 不出现在 `/home/lab/.agents/skills/`。                                  |
| `test/daemon-sync-assets/test/assertions.test.ts` | 同步更新 `skillsList` 夹具中的 `name` 为 `ipab/skills/global/${skillName}`、补充 `description` 与 `typeSkills` 字段，并覆盖新增断言正反例。                                                                                            |

## 4. 验收与质量门禁

- **定向 Vitest 执行**：
  - `pnpm --filter @ipab/cli exec vitest run test/skills.test.ts test/skills-cli.test.ts test/swarm-workflow-catalog.test.ts test/swarm-workflow-daemon.test.ts test/swarm-workflow-membership.test.ts test/local-swarm.test.ts test/daemon-ui.test.ts test/management.test.ts`
  - `pnpm --filter @ipab/test-daemon-sync-assets exec vitest run test/assertions.test.ts`
- **仓库级全量门禁**：
  - 执行根目录 `pnpm check`（覆盖 `typecheck`、`lint`、`format-check`、`test` /
    `test-coverage` 与 `build`，确保 `dist/builtins/skill.ipab.car`
    与文档/测试一致且
    满足项目既有覆盖率阈值）；
  - 所有测试均使用独立临时目录与 Store 实例并在 `afterEach` / `finally`
    中完整清理，
    不污染真实 `~/.ipab` 或本机 Agent 目录。

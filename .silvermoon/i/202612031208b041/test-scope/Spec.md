# 测试范围：Bundle 类型关联 Skill

## 1. 基线与验证目标

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `73aa336839df365a8d7d8236f93d3ba42f0482a8`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `99515c234f5b4a116e044e6e910e0c0eb75dfb55`）
- **上游依赖基线**：默认建立在 `swarm-unixfs-layer`（`202612031208301a`）的
  `readSwarmFsSnapshot` / `commitSwarmPaths` / `applyUnixfsMutations` 与
  `commands-on-unixfs`（`202612031208d54f`）已完成合入之上。
- **验证目标**：通过分层测试（Skill 元数据与 Swarm 路径层单测、CLI 命令全链路单测、
  Daemon 同步与 UI/状态计数单测、以及受影响的既有单测与
  `test/daemon-sync-assets`
  回归），完整验证 `<skillPath>/global/` 与 `<skillPath>/types/` 拆分布局、单次
  HEAD CAS 多路径原子读写、`ipab skills set/remove/list/show/sync` 全链路行为、
  Daemon `typeSkills` 独立 retain 与故障隔离、计数口径一致性以及仓库门禁零回归。

## 2. 分层测试范围与核心必测场景

### 2.1 第一层：Skill 元数据解析与 `skillPath` 路径布局（`apps/cli/test/skills.test.ts`、`apps/cli/test/swarm-workflow-catalog.test.ts`、`apps/cli/test/local-swarm.test.ts`）

1. **`inspectSkillBundle` 与 `skillIdentity` 元数据校验**：
   - 合法 Skill Bundle（精确
     `skillSchema`、`entry === "SKILL.md"`、`validated`、合法
     `name` 与非空 `description`）正确提取 `name`、`description` 及可选字段
     （`license`、`compatibility`、`metadata`、`allowed-tools` →
     `allowedTools`）；
   - `skillIdentity` 委托 `inspectSkillBundle`，保持既有返回值与错误语义兼容；
   - 缺失或非法 `description`（空串、非字符串、超过 1024 字符）、非法 `name`（非
     `^[a-z0-9]+(?:-[a-z0-9]+)*$` 或超过 64 字符）、`SKILL.md` 超过 8
     MiB、非精确
     `skillSchema` 或未通过 Bundle 校验时，抛出明确 `HostError`。
2. **`<skillPath>/global/` 与 `<skillPath>/types/` 路径布局与边界**：
   - **空目录视为空列表**：在 Swarm Root v7（`resolveUnixfsPath`
     找不到子目录）与
     legacy v2–v6（无对应前缀条目）下，`<skillPath>/global` 或
     `<skillPath>/types`
     不存在时，`swarmSkills` 与 `swarmTypeSkills` 均返回 `[]` 且不报错；
   - **静默忽略根下旧平铺条目**：当 `<skillPath>/` 根下存在遗留平铺条目（如旧
     `ipab/skills/ipab`）时，读取 `global/` 与 `types/`
     静默忽略该条目，不报错、不做
     自动迁移；
   - **拒绝嵌套子目录**：`global/` 或 `types/` 下出现多级路径（如
     `ipab/skills/global/a/b` 或 `ipab/skills/types/<cid>/extra`）时分别抛出
     `Skill Name "<name>" must be flat under <prefix>.` 与
     `Type Skill Name "<name>" must be flat under <prefix>.`；
   - **叶段校验**：`types/<schemaCid>`
     叶段必须为规范 CIDv1（`exactCid(leaf, true) === leaf`），
     非法 CID 抛出 `HostError`；`global/*` 校验同一 Swarm 内 `identity` 唯一；
   - **超长自定义 `skillPath` 边界**：当自定义 `skillPath` 与 `global/<name>` 或
     `types/<59-char-cid>` 拼接后超过 256 字符上限时，`setSwarmSkill`
     在路径构造阶段
     经 `formalName` 抛错拒绝（退出码 `1`），绝不截断或写入残缺路径；
   - **`meta.skillPath` 缺失**：保持现有引导错误（区分 v7 `stateBundle`
     与 legacy Meta）。
3. **链接形态差异（`types/*` 严拒 Artifact，`global/*` 读兼容解包）**：
   - `skills set --global` 与 `--type` 统一写入**直接 Skill Bundle CID**；
   - 读取 `global/*` 时，对直接 Skill Bundle CID 与手工 `ipab publish`
     包装的 Artifact
     均能通过 `artifactValue` 正确解包并校验；
   - 读取
     `types/*`（`swarmTypeSkills`、`swarmTypeSkill`、`syncSwarmTypeSkills`）时不调
     用 `artifactValue`，若目标为 Artifact 包装或非精确 Skill 类型，严格抛出
     `HostError` 拒绝；
   - `setSwarmSkill` 的 CAS 前静态校验直接拒绝 Artifact CID 或非 Skill Bundle。
4. **内置 Seed 路径更新**：
   - `ensureLocalSwarm`（`local` Swarm 初始化）与
     `createSwarm`（新建 Swarm）的内置
     `ipab` Skill 均写入 `ipab/skills/global/ipab`（直接 Skill Bundle
     CID），不再写入
     旧路径 `ipab/skills/ipab`。

### 2.2 第二层：`ipab skills set / remove / list / show / sync` 全链路（`apps/cli/test/swarm-workflow-catalog.test.ts`、`apps/cli/test/skills-cli.test.ts`）

1. **`ipab skills set` 原子写入、输入形态、冲突与幂等**：
   - **输入形态**：支持 Skill Bundle CID / alias、Swarm URI（经
     `resolveReference` 自动
     解包 Artifact 后取直接 Skill CID）、本地 `.car` 文件、已组装的 Skill
     Bundle 目录
     （含 `.bundle.yaml`，提交后释放临时 `Ownership`）；拒绝不含 `.bundle.yaml`
     的裸
     `SKILL.md` 目录（退出码 `1`）；
   - **单次 HEAD CAS 原子多路径写入**：同时传入 `--global` 与多个
     `--type <SCHEMA>`
     （含重复 `--type`
     自动去重排序）时，验证所有目标路径在**同一次 HEAD 提交**中完成
     （`headCid` 仅前进 1 次），并输出完整 `SetSwarmSkillResult`（文本与
     `--json`）；
   - **冲突保护与 `--replace`**：任一目标（`global` 或多个 `--type`
     之一）已指向不同
     CID 且未传 `--replace`
     时，**整批中止、零写入**（其他未冲突目标也不得写入），返
     回退出码 `3`（`EDIT_CONFLICT` / `publication`）；传入 `--replace`
     后单次原子覆
     盖；
   - **并发漂移保护**：模拟 CAS 重试期间 `meta.skillPath` 变更，返回退出码 `3`
     （`EDIT_CONFLICT`）且不写入；
   - **幂等早退**：当所有请求目标均已等于目标 `skillCid` 时返回 `changed: false`
     （`Unchanged: ...`），不产生新 HEAD、不发 Pivot
     Receipt；部分目标已存在相同 CID
     而其余为新增/覆盖时，仅提交差异操作且结果逐项标记 `changed`。
2. **`ipab skills remove` 原子移除与存在性校验**：
   - 支持仅 `--global <NAME>`、仅一个或多个
     `--type <SCHEMA>`、以及组合目标在**同一次
     HEAD CAS**
     中原子移除，并验证 v7 下空父目录（`global/`、`types/`、`<skillPath>/`）
     自动裁剪；
   - **任一目标缺失整批中止**：例如 `--global` 存在但某个 `--type`
     不存在时，整批报错
     退出码 `1`（`SKILL_NOT_FOUND` / `state`），已存在的其他目标保持不动；
   - 移除后验证底层 Skill Bundle 内容仍在本地 Store 中，且不删除本机已安装文件。
3. **`ipab skills show` 多形态解析优先级与未关联语义**：
   - **Swarm URI 优先**：传入 `ipab://<swarm>/<path>`
     时，URI 中的 Swarm 优先于全局
     `--swarm` 与默认 Swarm，自动解包 Artifact 读取
     `content.schemaKey`，在目标 Swarm
     查询 `<skillPath>/types/<schemaCid>`，返回
     `resolvedFrom: "uri"`、`contentCid`、
     `reference` 及 Skill `identity` / `cid` / `description`；
   - **本地输入**：传入本地 `.car` 或含 `.bundle.yaml`
     目录（含 Artifact 包装与直接内容
     Bundle 两种情形），正确提取内层 `schemaKey` 并查询，返回
     `resolvedFrom: "local"`；
   - **裸 CID / Schema Alias 优先级**：
     - 先按精确 `schemaCid` 命中时直接返回 `resolvedFrom: "schema"`；
     - 精确 `schemaCid` 未命中时，再按内容 Bundle
       CID 探测（含 Artifact 解包）提取
       `content.schemaKey` 二次查询，命中返回 `resolvedFrom: "content"` 与
       `contentCid`；
     - 传入未关联的 `dag-cbor` Schema
       CID（非可达内容 Bundle）时，忽略二次探测错误并按
       原 `schemaCid` 报告未关联；
   - **刷新策略**：验证 `--refresh`、`--no-refresh` 以及默认 `local-first`
     在缓存未命中
     时触发单次强制刷新；
   - **未关联退出码与输出**：未找到关联 Skill 时返回退出码
     `1`（`SKILL_NOT_FOUND` / `state`），文本模式在 `stderr` 输出含
     `ipab skills set SKILL --type <schemaCid>` 的
     提示，`--json` 模式输出结构化错误对象。
4. **`ipab skills list` 与 `ipab skills sync`**：
   - `skills list` 同时展示 Global Skills 表与 `Type Skills:`
     表；两侧分别为空时输出
     `No Global Skills.` / `No Type Skills.`；`--json` 保持向后兼容，包含
     `items`（含
     `description`）与 `typeSkills`；
   - `skills sync` 仅扫描 `<skillPath>/global/*`，绝不将 `types/*`
     纳入安装列表；支持
     短名称（`ipab`）与完整路径（`ipab/skills/global/ipab`）选择器；验证旧设备安装账本
     中残留 `ipab/skills/ipab` 时触发既有 `Cross-source collision`
     保护而不覆写本机文件。
5. **参数校验与 Node / `npx` 门禁隔离**：
   - `skills set` / `skills remove` 缺少任何目标 flag、重复
     `--global`、参数个数错误、
     非法 `--global` 名称、非法 CID、`--refresh`/`--no-refresh` 互斥、重复
     `--swarm`
     均在 `parse()` 阶段返回退出码 `2`（`INVALID_ARGUMENT`）；
   - 明确验证 `skills set`、`skills remove`、`skills show` **不触发** Node ≥
     22.20 或
     `skills@1.9.1` / `npx`
     门禁（在 mock/禁用 installer 环境或不可用 Node 版本下仍可正常
     执行）；`skills list` 与 `skills sync` 仍按既有规则走 `manageSkills`。

### 2.3 第三层：Daemon 独立 `typeSkills` Retain、故障隔离与状态计数（`apps/cli/test/skills.test.ts`、`apps/cli/test/swarm-workflow-daemon.test.ts`、`apps/cli/test/local-swarm.test.ts`）

1. **`syncSwarmTypeSkills` 独立 Retain 与回收**：
   - 使用独立 owner `daemon-type-skills:<sha256(configUrl)>`，仅对
     `<skillPath>/types/*`
     校验并 retain 到本地 Store；v7 下同时 `retainDirect` +
     `confirmDirectRetained` `metaCid`；
   - 当某类型关联从 `types/` 被 `skills remove` 移除后，下一轮 daemon 同步通过
     `retainDaemonRoots` 自动 `reconcile` 释放旧 Skill 的 `daemon-type-skills`
     retain；
   - `<skillPath>/types/` 不存在或 `meta.skillPath` 缺失时安全返回
     `0`，不阻断其他同步
     槽位；
   - 断言**绝不调用** `officialSkillsPort` /
     `skills@1.9.1`，本机 Agent 目录中**绝不出现**
     仅关联在 `types/` 下的 Skill 文件。
2. **`syncDaemonSwarm` 故障隔离**：
   - 模拟 `global/*` 因本机文件冲突导致 `"skills"` 槽位失败时，`"typeSkills"`
     槽位仍独
     立执行并完成本地 Store retain，`DaemonSyncSummary.skills` 记录错误而
     `DaemonSyncSummary.typeSkills` 记录成功计数；
   - 反向模拟 `types/*` 中存在非法条目（如 Artifact）导致 `"typeSkills"`
     槽位失败时，
     `"skills"`（global 安装）、`"templates"`、`"registry"`
     仍正常完成，互不阻塞。
3. **`daemon-ui` 与 `swarm status` 计数口径**：
   - `emptySyncState()` 与 `DaemonSyncSummary` 包含独立
     `typeSkills: DaemonSyncSection`；
   - `daemon-ui` 的 `syncRow` 渲染独立的 `Type Skills` 状态 pill，与 `Skills`、
     `Templates`、`Registry` 并列展示；
   - `inspectSwarmStatus` 与 `ipab swarm status`（文本与 `--json`）：
     - `globalSkills` 仅计 `<skillPath>/global/*`；
     - `typeSkills` 仅计 `<skillPath>/types/*`；
     - `skills === globalSkills + typeSkills`（保留现有 `skills` 字段兼容）；
     - 根下遗留平铺条目 `<skillPath>/<legacy>` 不计入 `globalSkills` 与
       `typeSkills`；
     - 文本输出格式匹配 `Skills: <total> [global: <g>, types: <t>]`。

## 3. 受影响现有测试更新清单

| 测试文件                                          | 预期更新内容                                                                                                                 |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/test/local-swarm.test.ts`               | 更新默认 seed 断言为 `ipab/skills/global/ipab`；新增 `swarm status` 的 `globalSkills` / `typeSkills` / `skills` 计数断言。   |
| `apps/cli/test/skills-cli.test.ts`                | 更新路径示例为 `ipab/skills/global/ipab`；新增 `skills set` / `remove` / `show` 参数解析、退出码 `2`、`--help` 与门禁隔离。  |
| `apps/cli/test/skills.test.ts`                    | 对齐 `global/` 路径；新增 `inspectSkillBundle`、`syncDaemonSwarm` 槽位故障隔离与 `DaemonSyncSummary.typeSkills` 断言。       |
| `apps/cli/test/swarm-workflow-catalog.test.ts`    | 更新新建 Swarm seed、扁平/空目录兼容断言；新增 `setSwarmSkill` / `removeSwarmSkill` / `swarmTypeSkills` / `swarmTypeSkill`。 |
| `apps/cli/test/swarm-workflow-membership.test.ts` | 更新新建 Swarm 初始 Names 断言为 `ipab/skills/global/ipab`。                                                                 |
| `apps/cli/test/swarm-workflow-daemon.test.ts`     | 补充 daemon 对 `types/*` 仅本地 Store retain（不安装到本机 Agent）以及 `daemon-ui` 展示 `Type Skills` 的断言。               |
| `test/daemon-sync-assets/src/testcase.ts`         | 更新 E2E 发布路径为 `ipab/skills/global/${skillName}`，按需补充 `types/` 关联发布与本地 retain 校验。                        |
| `test/daemon-sync-assets/src/assertions.mjs`      | 更新预期同步路径断言为 `ipab/skills/global/${skillName}`，并校验 `types/` Skill 不出现在本机 Agent 安装目录。                |
| `test/daemon-sync-assets/test/assertions.test.ts` | 同步更新断言单测中的路径与数据结构夹具。                                                                                     |

## 4. 非测试范围（明确排除）

- **真实 `npx` / `skills@1.9.1` 在线安装**：不依赖外网 npm
  registry 或真实第三方 Agent CLI 执行在线安装（通过 mock `officialSkillsPort`
  与既有安装器单测边界验证）；
- **Bundle Type 分享包（Type Package / Type
  Kit）**：打包、分发与导入类型及其关联资源
  属于后续独立 Idea，不在本次测试范围；
- **非目标协议与命令**：不修改也不重复扩展 `ipab/registry/`、`ipab register` /
  `ipab open`、`.bundle-type.yaml` 协议及 Swarm Root v7 Schema 变更测试；
- **1:N 多 Skill 关联**：不为单个 `schemaCid` 测试多 Skill 列表绑定；
- **自动迁移与自动全局安装**：不测试旧平铺路径 `<skillPath>/<name>`
  的自动迁移、本机
  `installations.json` 账本的隐式改写、`types/*`
  自动安装到本机 Agent 目录或 Skill hooks 自动执行。

## 5. 质量门禁与通过标准

1. **定向测试全绿**：上述 `apps/cli/test/` 中全部新增及更新单测文件，以及
   `test/daemon-sync-assets` 单测均稳定通过。
2. **仓库级检查全绿**：实现完成后执行根目录 `pnpm check`（覆盖
   `typecheck`、`lint`、`format-check`、`test` / `test-coverage` 与
   `build`，确保
   `dist/builtins/skill.ipab.car`
   与文档/测试一致且满足既有覆盖率阈值），不得弱化门禁
   或跳过既有测试。
3. **无副作用与资源泄漏**：所有测试使用独立临时目录与 Store 实例，在 `afterEach`
   / `finally` 中清理临时文件与 owner，不污染本机真实 `~/.ipab`
   或 Agent 全局目录。

# 技术规格：Bundle 类型关联 Skill

## 1. 基线、上游对齐与已确认设计决策

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)
- **前置调研**：[research-scope/Spec.md](../research-scope/Spec.md)
- **权威上游技术规格（严格对齐）**：
  - `swarm-unixfs-layer`（`202612031208301a`）：[technical-spec/Spec.md](../../202612031208301a/technical-spec/Spec.md)——本规格直接复用其
    `applyUnixfsMutations`、`readSwarmFsSnapshot`（`SwarmFsSnapshotContext`）与
    `commitSwarmPaths`（`SwarmFsPlanContext` / `SwarmFsPlan` /
    `CommitSwarmPathsResult`）签名与语义；
  - `commands-on-unixfs`（`202612031208d54f`）：[research-scope/Spec.md](../../202612031208d54f/research-scope/Spec.md)——在四大领域命令完成向
    `swarm-fs.ts` 迁移后的基线上扩展 `skills` 领域。
- **已确认设计决策**：
  1. **路径布局**：`<skillPath>/global/<skill-name>`（全局同步）与
     `<skillPath>/types/<schemaCid>`（类型 1:1 关联）；新 Swarm 与 `local` Swarm
     seed 路径改为 `ipab/skills/global/ipab`；`global/` 或 `types/`
     缺失时视为空列表不报错，不做旧平铺路径自动迁移，不修改 `ipab/registry/` 或
     `.bundle-type.yaml`。
  2. **链接形态**：`skills set --global` 与 `skills set --type`
     统一写入**直接 Skill Bundle CID**（与 seed 一致）；读取 `global/*` 时仍兼容
     `artifactValue` 解包（防止手工 `ipab publish` 包装的 Artifact）；`types/*`
     严格要求直接 Skill Bundle CID，拒绝 Artifact。
  3. **本地输入形态**：`skills set <SKILL>` 与 `register set` 一致，支持 Skill
     CID、Swarm URI、本地 `.car` 或**已组装的 Skill Bundle 目录（含
     `.bundle.yaml`）**，不做裸 `SKILL.md` 目录的隐式打包。
  4. **命令族与原子性**：
     - `ipab skills list [--refresh | --no-refresh]`：同时展示 Global
       Skills（含本机安装状态）与 Type
       Skills（`TYPE CID → SKILL NAME / SKILL CID`）。
     - `ipab skills show <SCHEMA_OR_CONTENT> [--refresh | --no-refresh]`：支持传入精确
       `schemaCid`、内容 Bundle CID（自动解包 Artifact）、Swarm
       URI（URI 的 Swarm 优先于 `--swarm` / 默认 Swarm，对齐 `open`）以及本地
       `.car`/Bundle 目录，返回关联 Skill 的 `name`、CID 与 `description`。
     - `ipab skills set <SKILL> [--global] [--type <SCHEMA>]... [--replace]`：至少指定一个目标，经
       `commitSwarmPaths` 在**同一次 HEAD CAS** 中原子写入；已有不同 CID 需
       `--replace`，全部相同则幂等。
     - `ipab skills remove [--global <NAME>] [--type <SCHEMA>]...`：至少指定一个目标，在**同一次 HEAD
       CAS** 中原子移除；任一目标缺失则整批报错且不写入。
     - `ipab skills sync`：仅扫描 `<skillPath>/global/*`。
  5. **Daemon 与状态计数**：Daemon 继续将 `global/*`
     同步安装到本机 universal；对 `types/*`
     单独校验并 retain 到本地 Store（独立 owner，与 `global/*`
     故障隔离），绝不全局安装；明确 `DaemonSyncSummary` / `daemon-ui` 与
     `swarm status` 的计数口径。
  6. **文档与测试更新范围**：覆盖
     `docs/swarm-meta.md`、`skills/ipab/references/USAGE.md`，以及其他直接引用
     `ipab/skills/ipab` 的文档与测试（含 `test/daemon-sync-assets/`）。

---

## 2. 路径布局、空目录兼容与链接形态契约

### 2.1 目录结构与命名约束

不修改 Swarm Root v7 Schema（`packages/bundle/src/swarm-state-contract.ts` 中
`skillPath` 保持 `maxLength: 196`）与 legacy Meta
Schema（`apps/cli/src/swarm-meta.ts`）。在 `<skillPath>`（默认
`ipab/skills`）下固定划分为两个扁平子目录：

| 子目录       | 完整路径模板                      | 叶段校验规则                                                                                               | 链接形态（写）        | 链接形态（读）                                                                 | 用途                                                                 |
| ------------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 全局目录     | `<skillPath>/global/<skill-name>` | `SKILL.md` frontmatter `name`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`，1..64 字符），且同一 Swarm 内 `identity` 唯一 | 直接 Skill Bundle CID | 兼容 `artifactValue` 解包后校验精确 `skillSchema` + 合法 `SKILL.md`            | `skills sync` 与 daemon 全局安装到本机 Agent                         |
| 类型关联目录 | `<skillPath>/types/<schemaCid>`   | 规范 CIDv1（`exactCid(leaf, true) === leaf`），每个 `schemaCid` 最多 1 条                                  | 直接 Skill Bundle CID | **严格直接链接**，禁止 Artifact 包装，校验精确 `skillSchema` + 合法 `SKILL.md` | `skills show` / `skills list` 按类型发现，daemon 仅本地 Store retain |

- **超长自定义 `skillPath` 边界**：
  - `formalName`（`apps/cli/src/name-reference.ts`）限制共享 Name 总长 ≤
    256 字符。
  - 当自定义 `skillPath` 长度 > 190（导致 `<skillPath>/types/<59-char-cid>` >
    256）或 > 184 且 `<skill-name>` 较长时，`skills set` 在构造路径阶段经
    `formalName` 抛出 `HostError`（退出码 `1` / `INVALID_ARGUMENT` 或
    `OPERATION_FAILED`，包含实际路径长度与 256 字符上限说明），绝不截断或写入残缺路径。
- **空目录兼容与历史平铺条目**：
  - 读取 `<skillPath>/global` 或 `<skillPath>/types` 时，调用
    `listSubtreeNames(store, snapshot, `${meta.skillPath}/global`, true)` 与
    `listSubtreeNames(store, snapshot, `${meta.skillPath}/types`, true)`；
  - 在 v7 下 `resolveUnixfsPath` 找不到子目录时返回
    `[]`，在 v2–v6 下无前缀匹配同样返回 `[]`，**均视为空列表而不报错**；
  - 若旧设备在 `<skillPath>/` 根下仍残留平铺条目（如旧
    `ipab/skills/ipab`），读取 `global/` 与 `types/`
    时静默忽略根下旧条目，不做自动迁移；
  - 若 `global/` 或 `types/`
    下出现嵌套子目录（`name.slice(prefix.length).includes("/")`），分别抛
    `HostError("Skill Name \"<name>\" must be flat under <prefix>.")` 与
    `HostError("Type Skill Name \"<name>\" must be flat under <prefix>.")`。

### 2.2 内置 Seed 路径更新

两处硬编码 seed 路径统一由 `"ipab/skills/ipab"` 改为
`"ipab/skills/global/ipab"`：

1. `apps/cli/src/swarm.ts:548`（`ensureLocalSwarm`，函数起始 L532）：`names["ipab/skills/global/ipab"] = CID.parse(skill.cid);`
2. `apps/cli/src/swarm.ts:4922`（`createSwarm`，函数起始 L4817）：`names["ipab/skills/global/ipab"] = CID.parse(skill.cid);`

- `apps/cli/src/bundled-skills.ts`（`ipab doctor --fix`）使用
  `bundledSkillOrigin = "bundled:ipab"`，不依赖 Swarm 路径，保持不变。
- `skills/ipab/references/USAGE.md` 更新后，构建
  `apps/cli`（`apps/cli/scripts/build.mjs`）自动重算
  `dist/builtins/skill.ipab.car` CID。

---

## 3. Skill 元数据提取（`apps/cli/src/skill-definition.ts`）

核对现状：`apps/cli/src/skill-definition.ts`（L1–L50）当前仅导出
`skillType`、`skillSchema` 与 `skillIdentity(bundle): Promise<string>`，解析
`SKILL.md` frontmatter 后丢弃了 `description`。

### 3.1 新增接口与函数

```ts
export interface SkillMetadata {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
}

/**
 * 校验 Skill Bundle 并提取 frontmatter 元数据（name、description 及可选字段）。
 * 约束：
 * 1. bundle.schemaKey === skillSchema.cid.toString()
 * 2. bundle.manifest.entry === "SKILL.md"
 * 3. bundle.validation.status === "validated"
 * 4. SKILL.md 体积 <= 8 MiB，frontmatter 通过 parseData(..., "text/markdown") 解析
 * 5. name 匹配 /^[a-z0-9]+(?:-[a-z0-9]+)*$/ 且长度 <= 64
 * 6. description 为非空字符串且长度 <= 1024
 */
export async function inspectSkillBundle(
  bundle: Awaited<ReturnType<typeof openBundle>>,
): Promise<SkillMetadata>;

/** 保留既有导出签名，委托 inspectSkillBundle 以保持零破坏兼容 */
export async function skillIdentity(
  bundle: Awaited<ReturnType<typeof openBundle>>,
): Promise<string> {
  return (await inspectSkillBundle(bundle)).name;
}
```

- 读取可选字段时：`license`（string）、`compatibility`（string）、`metadata`（string
  map）、`"allowed-tools"` → `allowedTools`（string）。
- 若 `description` 缺失或非合法字符串，抛出
  `HostError("Invalid Skill frontmatter description.")`。

---

## 4. Swarm 层读写与原子提交设计（`apps/cli/src/swarm.ts`）

### 4.1 数据结构

```ts
export interface SharedSkill {
  /** 完整 Swarm 路径，例如 "ipab/skills/global/ipab" */
  name: string;
  /** 解包后的 Skill Bundle CIDv1 */
  cid: string;
  /** frontmatter name（本机安装目录名） */
  identity: string;
  /** frontmatter description */
  description: string;
}

export interface TypeSkillAssociation {
  /** 完整 Swarm 路径，例如 "ipab/skills/types/bafy..." */
  name: string;
  /** 规范化的目标 Bundle Type CIDv1 */
  schemaCid: string;
  /** 直接链接的 Skill Bundle CIDv1 */
  cid: string;
  /** frontmatter name */
  identity: string;
  /** frontmatter description */
  description: string;
}

export interface SwarmSkillsCatalog {
  skillPath: string;
  global: SharedSkill[];
  types: TypeSkillAssociation[];
}

export interface SetSwarmSkillInput {
  /** 已校验并存在于本地 Store 的直接 Skill Bundle CIDv1 */
  skillCid: string;
  /** 是否同时写入 <skillPath>/global/<identity> */
  global: boolean;
  /** 去重后的规范 schemaCid 列表（写入 <skillPath>/types/<schemaCid>） */
  types: readonly string[];
  /** 允许覆盖已存在的不同 CID */
  replace: boolean;
}

export interface SetSwarmSkillTargetResult {
  scope: "global" | "type";
  /** 写入的完整 Swarm 路径 */
  name: string;
  /** scope === "type" 时为 schemaCid */
  schemaCid?: string;
  cid: string;
  previousCid: string | null;
  changed: boolean;
}

export interface SetSwarmSkillResult {
  swarm: string;
  skillPath: string;
  cid: string;
  identity: string;
  description: string;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
  targets: SetSwarmSkillTargetResult[];
}

export interface RemoveSwarmSkillInput {
  /** 若提供，移除 <skillPath>/global/<globalName> */
  globalName?: string;
  /** 去重后的规范 schemaCid 列表（移除 <skillPath>/types/<schemaCid>） */
  types: readonly string[];
}

export interface RemoveSwarmSkillTargetResult {
  scope: "global" | "type";
  name: string;
  schemaCid?: string;
  removedCid: string;
}

export interface RemoveSwarmSkillResult {
  swarm: string;
  skillPath: string;
  headCid: string;
  previousHeadCid: string;
  rootCid: string;
  previousRootCid: string;
  changed: boolean;
  removed: RemoveSwarmSkillTargetResult[];
}
```

### 4.2 只读查询 API（基于上游 `readSwarmFsSnapshot`）

1. **`swarmSkills(context, configUrl, requested, owner): Promise<SharedSkill[]>`**（更新现行
   `apps/cli/src/swarm.ts:6815`）：
   - 通过
     `readSwarmFsSnapshot(context, configUrl, { mode: "local-first", shouldRefresh })`
     获取快照上下文（`shouldRefresh` 在命中缓存且 `!hasMeta(ctx.snapshot)` 或
     `requested` 存在缺失项时返回 `true` 触发单次强制刷新）；
   - 保留 `meta.skillPath` 缺失时的精确引导错误（区分 `snapshot.stateBundle`
     与 legacy Meta）；
   - 扫描路径从 `meta.skillPath` 改为
     `globalDir = `${meta.skillPath}/global``，调用
     `listSubtreeNames(context.store, snapshot, globalDir, true)`；目录缺失直接返回
     `[]`；
   - 对每条记录：校验扁平性 → `artifactValue(context.store, target, protect)`
     兼容解包 → `openBundle` → `inspectSkillBundle` 校验精确 `skillSchema` 与
     `SKILL.md` 并提取 `{ name: identity, description }` → 检查 Swarm 内
     `identity` 唯一性；
   - 保留 `owner` 的 `retainDirect`（v7 根）/ `protect`（legacy Meta &
     Artifact 链）/ `registerOwnerAsync` 逻辑；
   - 按 `name` 字典序返回 `SharedSkill[]`。

2. **`swarmTypeSkills(context, configUrl, options?: { owner?: string; mode?: SwarmReadMode; forceRefresh?: boolean }): Promise<TypeSkillAssociation[]>`**（新增）：
   - 通过
     `readSwarmFsSnapshot(context, configUrl, { mode: options?.mode ?? "local-first", forceRefresh: options?.forceRefresh })`
     获取快照上下文；
   - 若 `!meta.skillPath` 抛出与 `swarmSkills` 一致的引导错误；
   - 扫描 `typesDir = `${meta.skillPath}/types``，调用
     `listSubtreeNames(context.store, snapshot, typesDir, true)`；目录缺失返回
     `[]`；
   - 对每条记录：
     1. 校验扁平性（无额外 `/`）；
     2. 提取 `leaf = name.slice(`${typesDir}/`.length)`，校验
        `exactCid(leaf, true) === leaf`（非法则抛
        `HostError("Type Skill Name \"<name>\" must use a canonical schema CID.")`）；
     3. **不调用 `artifactValue`**：直接以 `target.toString()` 调用 `openBundle`
        并 `inspectSkillBundle`，确保为直接 Skill Bundle
        CID（若目标为 Artifact 或其他类型，抛
        `HostError("Type Skill Name \"<name>\" must directly reference an exact Skill type Bundle, not an Artifact or another content type.")`）；
     4. 若传入 `owner`，按 v7 `retainDirect(root)` / `registerOwnerAsync`
        保护读取到的目标 CID；
   - 按 `schemaCid` 字典序返回 `TypeSkillAssociation[]`。

3. **`swarmTypeSkill(context, configUrl, schemaCid, options?: { mode?: SwarmReadMode; forceRefresh?: boolean }): Promise<TypeSkillAssociation | undefined>`**（新增，供
   `skills show` 使用）：
   - 规范化 `canonicalSchema = exactCid(schemaCid, true)`；
   - 通过
     `readSwarmFsSnapshot(context, configUrl, { mode: options?.mode ?? "local-first", forceRefresh: options?.forceRefresh, shouldRefresh })`
     读取：
     - `shouldRefresh`：当 `ctx.source === "cache"` 且未显式
       `--no-refresh`（`options?.forceRefresh !== false`）且目标路径未命中时返回
       `true` 执行单次强制刷新；
   - 在 v7 下直接调用
     `resolveSnapshotName(store, snapshot, formalName(`${meta.skillPath}/types/${canonicalSchema}`))`
     实现 $O(\text{depth})$ 单点查找（若本地缺块则先
     `await ctx.ensureLocalSource()` 重试一次）；
   - 未命中返回 `undefined`；命中则严格直连校验 `openBundle` +
     `inspectSkillBundle`，返回 `TypeSkillAssociation`。

### 4.3 多路径原子提交 Planner（基于上游 `commitSwarmPaths`）

#### 4.3.1 `setSwarmSkill(context, configUrl, input): Promise<SetSwarmSkillResult>`

1. **CAS 前静态校验**（零网络开销、失败即退）：
   - 确认 `input.global || input.types.length > 0`；
   - 规范化 `skillCid = exactCid(input.skillCid)`；对 `input.types` 逐一执行
     `exactCid(t, true)` 并去重、按字典序排序；
   - 在本地 `context.store` 中调用 `openBundle(CID.parse(skillCid), ...)` 与
     `inspectSkillBundle(bundle)`，确认目标确为合法的直接 Skill
     Bundle（若传入 Artifact CID 或非 Skill Bundle，直接报错拒绝）并取得
     `{ name: identity, description }`。
2. **调用 `commitSwarmPaths`**（`allowLegacyNames: true`,
   `refreshAfterCommit: true`, `maxAttempts: 8`）：
   - 记录首次尝试读取到的 `expectedSkillPath: string | undefined`；
   - 每次 `plan(planCtx)` 执行：
     1. 读取
        `meta = await swarmMeta(context, { snapshot: planCtx.snapshot, ... })`；若
        `!meta.skillPath` 抛出缺失 `skillPath` 引导错误；
     2. **重试漂移检测**：若
        `expectedSkillPath !== undefined && meta.skillPath !== expectedSkillPath`，抛出
        `HostError("Swarm skillPath changed concurrently; retry ipab skills set.", 3, "EDIT_CONFLICT", "publication")`；否则赋值
        `expectedSkillPath = meta.skillPath`；
     3. 构造有序目标清单 `plannedTargets`：
        - 若
          `input.global`：`{ scope: "global", name: formalName(`${meta.skillPath}/global/${identity}`) }`；
        - 对每个
          `schemaCid`：`{ scope: "type", schemaCid, name: formalName(`${meta.skillPath}/types/${schemaCid}`) }`；
     4. 逐一解析现有值
        `existing = (await planCtx.resolve(target.name))?.toString() ?? null`；
     5. **冲突与幂等判定**：
        - `conflicts = plannedTargets.filter((t) => t.existing !== null && t.existing !== skillCid)`；
        - 若 `conflicts.length > 0 && !input.replace`：抛出
          `HostError("Skill target(s) already point to a different CID (<list>); use --replace to overwrite.", 3, "EDIT_CONFLICT", "publication")`（**整批中止，零写入**）；
        - `pending = plannedTargets.filter((t) => t.existing !== skillCid)`；
        - 若 `pending.length === 0`：返回
          `{ kind: "noop", result: { skillPath: meta.skillPath, targets: ... } }`（**全部目标已等于
          `skillCid`，幂等早退，不写 HEAD、不发 Pivot Receipt**）；
     6. **构造单次原子操作**：
        - `operations: UnixfsMutation[] = pending.map((t) => ({ op: "set", path: t.name, targetCid: CID.parse(skillCid) }))`；
        - `recursiveRoots: [skillCid]`，`retainedRecursive: [skillCid]`；
        - 返回
          `{ kind: "commit", operations, recursiveRoots: [skillCid], retainedRecursive: [skillCid], result: { skillPath: meta.skillPath, targets: ... } }`。
3. 汇总 `CommitSwarmPathsResult` 返回 `SetSwarmSkillResult`。

#### 4.3.2 `removeSwarmSkill(context, configUrl, input): Promise<RemoveSwarmSkillResult>`

1. **CAS 前静态校验**：
   - 确认 `input.globalName !== undefined || input.types.length > 0`；
   - 若提供 `input.globalName`，校验符合 `^[a-z0-9]+(?:-[a-z0-9]+)*$` 且长度 ≤
     64；
   - 对 `input.types` 逐一执行 `exactCid(t, true)` 并去重、按字典序排序。
2. **调用 `commitSwarmPaths`**（`allowLegacyNames: true`,
   `refreshAfterCommit: true`, `maxAttempts: 8`）：
   - 每次 `plan(planCtx)` 执行：
     1. 读取 `meta.skillPath`，执行与 `setSwarmSkill`
        一致的缺失校验与重试漂移检测（`EDIT_CONFLICT` / 退出码 `3`）；
     2. 构造目标清单：
        - 若
          `input.globalName`：`{ scope: "global", name: formalName(`${meta.skillPath}/global/${input.globalName}`) }`；
        - 对每个
          `schemaCid`：`{ scope: "type", schemaCid, name: formalName(`${meta.skillPath}/types/${schemaCid}`) }`；
     3. 逐一解析
        `existing = (await planCtx.resolve(target.name))?.toString() ?? null`；
     4. **全量存在性检查**：`missing = plannedTargets.filter((t) => t.existing === null)`；若
        `missing.length > 0`，抛出
        `HostError("Skill target(s) not found: <missing paths>.", 1, "SKILL_NOT_FOUND", "state")`（**整批中止，不写入**）；
     5. 返回
        `{ kind: "commit", operations: plannedTargets.map((t) => ({ op: "delete", path: t.name })), recursiveRoots: [], retainedRecursive: [], result: { skillPath: meta.skillPath, removed } }`。
3. v7 下 `applyUnixfsMutations` 在单次提交中删除所有目标链接并自动裁剪空的
   `global/`、`types/` 与 `<skillPath>/`
   目录；不删本地 Store 内容，不卸载本机已安装文件。

---

## 5. `ipab skills` CLI 规格（`apps/cli/src/cli.ts` & `apps/cli/src/skills.ts`）

### 5.1 命令树与参数规则

`groups.skills = "Discover, associate, and synchronize Swarm Skills"`。全局仍仅允许单个
`--swarm`（`cli.ts:1325` 保持禁止重复 `--swarm` 与禁止 `--all`）。

| 子命令          | 完整语法                                                                                                                                        | 位置参数范围 | 选项                                                                                             | 是否依赖 `skills@1.9.1` / Node ≥ 22.20                     |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `skills list`   | `ipab [--swarm SWARM] [--json] skills list [--refresh \| --no-refresh]`                                                                         | `[0, 0]`     | `booleans: ["force", "no-force"]`（含 `refresh`/`no-refresh`）                                   | 是（展示 Global Skills 本机安装状态，复用 `manageSkills`） |
| `skills show`   | `ipab [--swarm SWARM] [--json] skills show SCHEMA_OR_CONTENT [--refresh \| --no-refresh]`                                                       | `[1, 1]`     | `booleans: ["force", "no-force"]`（含 `refresh`/`no-refresh`）                                   | **否**（纯读快照与 Bundle 校验）                           |
| `skills set`    | `ipab [--swarm SWARM] [--json] skills set SKILL [--global] [--type SCHEMA]... [--replace]`                                                      | `[1, 1]`     | `booleans: ["global", "replace"]`, `values: ["type"]`（可重复，收集至 `parsed.types: string[]`） | **否**                                                     |
| `skills remove` | `ipab [--swarm SWARM] [--json] skills remove [--global NAME] [--type SCHEMA]...`                                                                | `[0, 0]`     | `values: ["global", "type"]`（`type` 可重复，`global` 至多 1 次）                                | **否**                                                     |
| `skills sync`   | `ipab [--swarm SWARM] [--json] skills sync [NAMES...] [--agent AGENT]... [--override-existing] [--dry-run] [--yes] [--refresh \| --no-refresh]` | `[0, ∞]`     | 与现状一致（仅扫描 `<skillPath>/global/*`）                                                      | 是                                                         |

- **`parse()` 阶段前置校验（退出码 `2` / `INVALID_ARGUMENT`）**：
  - `skills set`：若 `!options.global && !(parsed.types?.length)` →
    `syntax("skills set requires --global and/or at least one --type SCHEMA.")`；
  - `skills remove`：若 `!options.global && !(parsed.types?.length)` →
    `syntax("skills remove requires --global NAME and/or at least one --type SCHEMA.")`；若重复传入
    `--global` → `syntax("--global may be specified at most once.")`；
  - `skills list` / `skills show` / `skills sync`：复用 `validateRefreshOptions`
    校验 `--refresh` 与 `--no-refresh` 互斥。

### 5.2 各子命令行为、输出格式与 `--json` Schema

#### 1. `ipab skills list [--refresh | --no-refresh]`

- 执行顺序：调用 `manageSkills(context, swarm, { sync: false, ... })`
  获取 Global Skills 及本机安装状态（`items`, `orphaned`），并调用
  `swarmTypeSkills(context, swarm)` 获取 Type Skills（`typeSkills`）。
- **文本输出**：
  - 第一段（Global Skills）：保持现有表格
    `["NAME", "PAYLOAD CID", "INSTALL NAME", "STATUS"]`（空时输出
    `No Global Skills.`），后附 `problems` 与 `orphaned` 提示；
  - 空行分隔；
  - 第二段（Type Skills）：标题 `Type Skills:` + 表格
    `["TYPE CID", "SKILL NAME", "SKILL CID"]`（空时输出 `No Type Skills.`）。
- **`--json` Schema**（向后兼容 `SkillsResult`，仅新增 `typeSkills` 及
  `SharedSkill.description`）：
  ```json
  {
    "swarm": "local",
    "installer": "skills@1.9.1",
    "agents": ["universal"],
    "dryRun": false,
    "items": [
      {
        "name": "ipab/skills/global/ipab",
        "cid": "bafy...",
        "identity": "ipab",
        "description": "...",
        "status": "installed",
        "agents": [],
        "problems": []
      }
    ],
    "typeSkills": [
      {
        "name": "ipab/skills/types/bafy...",
        "schemaCid": "bafy...",
        "cid": "bafy...",
        "identity": "doc-editor",
        "description": "Edit structured documents"
      }
    ],
    "orphaned": [],
    "results": [],
    "ok": true
  }
  ```

#### 2. `ipab skills show <SCHEMA_OR_CONTENT> [--refresh | --no-refresh]`

- **输入解析与 Swarm 选择优先级**（严格对齐
  `ipab open`，`apps/cli/src/cli.ts:3375–3515`）：
  1. **Swarm URI**（`const named = parseNameReference(first)`）：
     - `targetSwarm = named.swarm ? state.resolveSwarm(named.swarm) : requireSwarm()`（URI 显式 Swarm 优先于全局
       `--swarm` 和默认 Swarm）；
     - 调用
       `resolveReference(context, first, targetSwarm, (r) => state.resolve(r), false, "local-first")`
       自动解包 Artifact 得到 `contentCid`；
     - 打开内容 Bundle 提取
       `schemaCid = content.schemaKey`，`resolvedFrom = "uri"`；
     - 在 `targetSwarm` 中调用
       `swarmTypeSkill(context, targetSwarm, schemaCid, { forceRefresh })`。
  2. **本地 `.car` 或含 `.bundle.yaml`
     的目录**（`const localInput = await resolveLocalBundleInput(first)`）：
     - `targetSwarm = requireSwarm()`；
     - 在临时 `Ownership` 下调用 `snapshotLocalBundle`
       读取内容 CID，若为 Artifact 则经 `artifactValue` 解包取内层内容 Bundle 的
       `schemaKey`，`resolvedFrom = "local"`；
     - 在 `targetSwarm` 中调用 `swarmTypeSkill(...)`。
  3. **裸 CID / Schema
     Alias**（`const resolved = state.resolve(schemaAlias(first), true)`）：
     - `targetSwarm = requireSwarm()`；
     - **先按精确 `schemaCid` 查询**：调用
       `swarmTypeSkill(context, targetSwarm, resolved, { forceRefresh })`；若命中，`resolvedFrom = "schema"`；
     - **未命中时尝试按内容 Bundle CID 解析**：调用
       `resolveReference(context, resolved, targetSwarm, (r) => state.resolve(r), false, "local-first")`（自动解包 Artifact）并
       `openBundle` 读取 `content.schemaKey`；若解析成功且
       `content.schemaKey !== resolved`，再以 `schemaCid = content.schemaKey`
       调用
       `swarmTypeSkill(...)`，`resolvedFrom = "content"`、`contentCid = resolved`（或解包后 CID）；若该 CID 并非本地/Swarm 可达的 Bundle（如用户传入了未关联的
       `dag-cbor` Schema CID），忽略二次探测错误，按 `schemaCid = resolved`
       进入未关联分支。
- **命中时输出（退出码 `0`）**：
  - **文本输出**：
    ```text
    Swarm: <swarm>
    Schema: <schemaCid>
    Skill: <identity>
    Skill CID: <cid>
    Path: <name>
    Description: <description>
    ```
    （若由内容 Bundle 或 URI 解析，附加 `Content CID: <contentCid>`）
  - **`--json` Schema**：
    ```json
    {
      "swarm": "local",
      "schemaCid": "bafy...",
      "resolvedFrom": "content",
      "contentCid": "bafy...",
      "reference": "ipab:///docs/spec",
      "name": "ipab/skills/types/bafy...",
      "cid": "bafy...",
      "identity": "doc-editor",
      "description": "Edit structured documents"
    }
    ```
    （`contentCid` 与 `reference` 仅在适用时出现。）
- **未关联时的退出码与输出（明确约定）**：
  - **退出码**：`1`（抛出
    `HostError("No Skill associated with Schema <schemaCid> in Swarm <targetSwarm>. Associate one with: ipab skills set SKILL --type <schemaCid>", 1, "SKILL_NOT_FOUND", "state")`）。
  - **原因与一致性**：与 `ipab templates show` 缺失、`ipab open`
    未注册 App（`cli.ts:3510`）、`ipab fs stat`
    路径缺失完全一致；脚本和 Agent 可直接依据非零退出码判定“未关联”。
  - **文本输出**：上述错误信息输出至 `stderr`；
  - **`--json` 输出**：经 CLI 既有 `HostError` 格式化机制输出结构化错误对象（含
    `code: "SKILL_NOT_FOUND"`, `phase: "state"`, `message`），退出码 `1`。

#### 3. `ipab skills set <SKILL> [--global] [--type <SCHEMA>]... [--replace]`

- **输入 `<SKILL>` 解析**（严格对齐
  `register set`，`apps/cli/src/cli.ts:2135–2189`）：
  - 若 `parseNameReference(first)` 命中 Swarm URI：调用
    `resolveReference(context, first, targetSwarm, (r) => state.resolve(r), false)`（自动解包 Artifact）取得 Skill
    Bundle CID；
  - 否则若 `await resolveLocalBundleInput(first)` 命中本地 `.car` 或含
    `.bundle.yaml` 的目录：创建临时 `Ownership`（`skills-set:<uuid>`），通过
    `snapshotLocalBundle` 快照到本地 Store 取得 CID（在 `finally`
    中释放临时 owner；提交后由 Swarm HEAD / publication owner 持有）；
  - 否则视为 CID / alias：通过 `state.resolve(first)` 规范化为 CIDv1；
  - **不自动打包裸 `SKILL.md` 目录**：若传入不含 `.bundle.yaml`
    的目录，`resolveLocalBundleInput` 明确拒绝并提示先构建 Skill Bundle。
- **文本输出**：
  - `changed === true`：
    ```text
    Skill: <identity> (<cid>)
    HEAD: <headCid>
      global -> ipab/skills/global/<identity> (updated|created|unchanged)
      type <schemaCid> -> ipab/skills/types/<schemaCid> (updated|created|unchanged)
    ```
  - `changed === false`（全部目标幂等）：输出
    `Unchanged: <identity> (<cid>) (HEAD <headCid>)`。
- **`--json` Schema**：直接序列化 `SetSwarmSkillResult`。

#### 4. `ipab skills remove [--global <NAME>] [--type <SCHEMA>]...`

- **文本输出**：
  ```text
  Removed <N> Skill association(s) (HEAD <headCid>):
    global ipab/skills/global/<name> (was <removedCid>)
    type <schemaCid> ipab/skills/types/<schemaCid> (was <removedCid>)
  ```
- **`--json` Schema**：直接序列化 `RemoveSwarmSkillResult`。

#### 5. `ipab skills sync`

- 仅扫描 `<skillPath>/global/*`；短选择器继续匹配 `identity`（如
  `ipab`），完整路径选择器更新为 `<skillPath>/global/<name>`（如
  `ipab/skills/global/ipab`）；
- 本机安装账本（`~/.ipab/skills/installations.json`）与跨源冲突保护（`apps/cli/src/skills.ts:624–630`）保持不变。旧设备账本中记录的
  `ipab/skills/ipab` 会在同步 `ipab/skills/global/ipab` 时触发
  `Cross-source collision`
  并保留本机文件，在文档中说明手工迁移步骤（`--override-existing`
  或清理旧安装目录后重新 `skills sync`）。

### 5.3 错误码与退出码汇总

| 场景                                                                                                                   | 退出码 | `HostError.code`                                      | `HostError.phase` |
| ---------------------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------- | ----------------- |
| 缺少目标 flag、参数个数不符、非法 `--global` 名称、非法 CID、`--refresh`/`--no-refresh` 互斥、多 `--swarm`             | `2`    | `INVALID_ARGUMENT`                                    | `arguments`       |
| `skills show` 未找到关联 Skill，或 `skills remove` 任一目标不存在                                                      | `1`    | `SKILL_NOT_FOUND`                                     | `state`           |
| `skills set` 目标非合法直接 Skill Bundle、裸目录无 `.bundle.yaml`、`types/*` 含 Artifact、超长 `skillPath` 超 256 字符 | `1`    | `OPERATION_FAILED`                                    | `state`           |
| `skills set` 任一目标已有不同 CID 且未传 `--replace`，或 CAS 重试间 `meta.skillPath` 漂移                              | `3`    | `EDIT_CONFLICT`                                       | `publication`     |
| Pivot Receipt 失败 / HEAD 写入未确认 / 提交后刷新失败                                                                  | `1`    | `PIVOT_PIN_FAILED` / `HEAD_UNCONFIRMED` / `PIN_STALE` | `publication`     |

---

## 6. Daemon 同步、故障隔离与状态计数

### 6.1 Daemon `types/*` 独立 Retain 与隔离策略

1. **新增
   `syncSwarmTypeSkills(context, configUrl, header): Promise<number>`**（`apps/cli/src/swarm.ts`，紧邻
   `syncSwarmTemplates` L6997 与 `syncSwarmRegistry` L7032）：
   - 若 `!hasMeta(header.snapshot)` 返回 `0`；
   - 读取 `meta = await swarmMeta(context, header)`；若 `!meta.skillPath` 返回
     `0`（与旧版无 `skillPath` 的 Meta 兼容，避免阻断其他同步项，或与
     `syncSwarmTemplates` 行为对齐）；
   - 扫描
     `${meta.skillPath}/types`（`flatOnly = true`）；若目录不存在，`entries` 为
     `[]`；
   - 逐项校验叶段为规范 `schemaCid`、目标为直接 Skill Bundle
     CID（拒绝 Artifact）并通过 `inspectSkillBundle` 校验，收集所有
     `target.toString()` 至 `roots`；
   - 使用独立 Store
     owner：`daemon-type-skills:${createHash("sha256").update(configUrl).digest("hex")}`；
   - 若 `roots.length > 0`：
     - v7 下对 `metaCid(header.snapshot)` 执行 `retainDirect` +
       `confirmDirectRetained`；
     - 非 v7 下将 `metaCid(header.snapshot)` 压入 `roots`；
   - 调用 `retainDaemonRoots(context.store, owner, roots)`（自动 `recoverOwner`
     → `retain` → `confirmRetained` → `reconcile`，清理已从 `types/`
     移除的旧 Skill retain）；
   - **绝不调用 `officialSkillsPort` 或
     `skills@1.9.1`**，不向本机 Agent 目录写入任何文件；
   - 返回 `entries.length`。

2. **`syncDaemonSwarm` 故障隔离**（`apps/cli/src/skills.ts:572–618`）：
   - 任务编排扩展为 5 个独立 `try / catch` 槽位：
     1. `"pivot-index"` → `syncPivotReplicationAndIndex(context, swarm, header)`
     2. `"skills"` → `syncDaemonSkills(context, swarm, port, false)`（仅安装
        `<skillPath>/global/*`）
     3. `"typeSkills"` →
        `syncSwarmTypeSkills(context, swarm, header)`（仅校验并 retain
        `<skillPath>/types/*`）
     4. `"templates"` → `syncSwarmTemplates(context, swarm, header)`
     5. `"registry"` → `syncSwarmRegistry(context, swarm, header)`
   - 当 `global/*` 因本机文件编辑冲突导致 `skills` 槽位失败时，`typeSkills`
     槽位仍独立执行并完成本地 Store retain，互不阻塞。

### 6.2 `DaemonSyncSummary`、`daemon-ui` 与 `swarm status` 计数口径

1. **`DaemonSyncSummary`（`apps/cli/src/daemon-ui.ts:17–23`）与
   `emptySyncState()`（L92–103）**：
   - 新增独立字段 `typeSkills: DaemonSyncSection`：
     ```ts
     export interface DaemonSyncSummary {
       headCid: string | null;
       stateCid: string | null;
       skills: DaemonSyncSection; // 仅计数 global/* 已同步安装数
       typeSkills: DaemonSyncSection; // 仅计数 types/* 本地 Store retain 数
       templates: DaemonSyncSection;
       registry: DaemonSyncSection;
     }
     ```
   - `swarm.ts:2754` 的 `session.sync = { ...session.sync, ...applied, ... }`
     自动透传 `typeSkills`，无需额外映射逻辑；
   - `daemon-ui.ts:641` 在 `syncRow` 中新增
     `renderSyncPill("Type Skills", s.sync.typeSkills)`，与
     `Skills`、`Templates`、`Registry` 并列展示。

2. **`swarm status`（`apps/cli/src/swarm.ts:1324–1368` &
   `apps/cli/src/cli.ts:2645`）**：
   - 在 `inspectSwarmStatus` 的 `local` 统计中，基于
     `walkUnixfsNames(..., { stopAtBundle: true })` 按规范前缀分别统计：
     - `globalSkillPrefix = meta.skillPath ? `${meta.skillPath}/global/` : undefined`
       → `globalSkills`
     - `typeSkillPrefix = meta.skillPath ? `${meta.skillPath}/types/` : undefined`
       → `typeSkills`
     - `skills = globalSkills + typeSkills`（保留现有 `status.local.skills`
       总数字段以维持 JSON 兼容，同时新增 `globalSkills` 与 `typeSkills`
       明细字段；根下 `<skillPath>/*` 非规范旧条目不计入
       `globalSkills`/`typeSkills`）
   - `cli.ts:2645` 文本输出更新为：
     `  Names: ${status.local.names} (Templates: ${status.local.templates}, Skills: ${status.local.skills} [global: ${status.local.globalSkills}, types: ${status.local.typeSkills}], Registrations: ${status.local.registrations})`

---

## 7. 文件改动清单

### 7.1 源码改动

| 文件路径                           | 变更摘要                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/skill-definition.ts` | 新增 `SkillMetadata` 与 `inspectSkillBundle(bundle)`（提取 `name`、`description` 等）；`skillIdentity` 改为委托 `inspectSkillBundle`。                                                                                                                                                                                                                                                                                                                                                                                  |
| `apps/cli/src/swarm.ts`            | ① `ensureLocalSwarm`（L548）与 `createSwarm`（L4922）seed 路径改为 `ipab/skills/global/ipab`；② `inspectSwarmStatus`（L1324）按 `global/` 与 `types/` 细分计数并保留 `skills` 总数；③ 更新 `SharedSkill`（新增 `description`）与 `swarmSkills`（L6815，改扫 `<skillPath>/global`，空目录返回 `[]`）；④ 新增 `swarmTypeSkills`、`swarmTypeSkill`、`setSwarmSkill`、`removeSwarmSkill`（均基于上游 `readSwarmFsSnapshot` / `commitSwarmPaths`）；⑤ 新增 `syncSwarmTypeSkills`（独立 owner `daemon-type-skills:<hash>`）。 |
| `apps/cli/src/skills.ts`           | ① `syncDaemonSwarm`（L572）增加独立 `"typeSkills"` 任务槽位与 `summary.typeSkills`；② `manageSkills`（L753）的 `bundledSkill` 路径补齐 `description`，保持仅同步 `global/*`；③ 导出辅助类型供 `cli.ts` 渲染 `skills list`。                                                                                                                                                                                                                                                                                             |
| `apps/cli/src/daemon-ui.ts`        | ① `DaemonSyncSummary`（L17）与 `emptySyncState()`（L92）新增 `typeSkills: DaemonSyncSection`；② `syncRow`（L641）新增 `renderSyncPill("Type Skills", s.sync.typeSkills)`。                                                                                                                                                                                                                                                                                                                                              |
| `apps/cli/src/cli.ts`              | ① 注册 `skills show`、`skills set`、`skills remove` 命令定义、`commandHelp` 与 `parse()` 校验（`--global` 在 `set` 为 boolean、在 `remove` 为 value；`--type` 可重复）；② 实现 `skills show`（对齐 `open` 的 URI/本地/CID 解析与 Swarm 优先级，未关联退出码 `1` + `SKILL_NOT_FOUND`）、`skills set`（对齐 `register set` 输入解析）、`skills remove`、`skills list`（双表输出 + `typeSkills` JSON 字段）；③ 更新 `swarm status`（L2645）文本输出。                                                                      |

### 7.2 文档更新

| 文件路径                                                                                                                          | 更新内容                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docs/swarm-meta.md`                                                                                                              | 更新 `skillPath` 目录布局（`global/` + `types/`）、1:1 类型关联契约、直接链接与 Artifact 兼容规则、空目录语义、seed 路径 `ipab/skills/global/ipab`、完整 `ipab skills` 命令规范与旧设备手工迁移指引。 |
| `skills/ipab/references/USAGE.md`                                                                                                 | 更新内置 Skill 参考文档中的 `ipab/skills/global/` 与 `ipab/skills/types/` 路径及 `skills list/show/set/remove/sync` 用法示例。                                                                        |
| `README.md`、`apps/cli/README.md`、`docs/local-swarm.md`、`docs/reference.md`、`docs/design-overview.md`、`docs/agent-project.md` | 将所有直接引用 `ipab/skills/ipab` 的示例与说明同步更新为 `ipab/skills/global/ipab`，并补充 `skills show/set/remove` 索引说明。                                                                        |

### 7.3 测试更新与新增清单

| 文件路径                                                                                                                                   | 变更内容                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/test/local-swarm.test.ts`                                                                                                        | 更新 seed 断言为 `ipab/skills/global/ipab`；验证 `swarm status` 的 `globalSkills` / `typeSkills` / `skills` 计数。                                                                                                                                          |
| `apps/cli/test/skills-cli.test.ts`                                                                                                         | 更新路径示例为 `ipab/skills/global/ipab`；新增 `skills set`/`remove`/`show` 参数解析、互斥/缺失目标退出码 `2` 与 `--help` 覆盖。                                                                                                                            |
| `apps/cli/test/skills.test.ts`                                                                                                             | 对齐 `global/` 路径；新增 `syncDaemonSwarm` 中 `skills`（global 冲突失败）与 `typeSkills`（独立 retain 成功）的故障隔离单测及 `DaemonSyncSummary.typeSkills` 断言。                                                                                         |
| `apps/cli/test/swarm-workflow-catalog.test.ts`                                                                                             | 更新新建 Swarm seed、扁平/空目录兼容测试；新增 `setSwarmSkill`（单目标/多目标同次 HEAD CAS、幂等、`--replace`、冲突退出码 `3`、拒绝 Artifact）、`removeSwarmSkill`（原子移除、空父目录裁剪、任一缺失整批报错）、`swarmTypeSkills` / `swarmTypeSkill` 单测。 |
| `apps/cli/test/swarm-workflow-membership.test.ts`                                                                                          | 更新新建 Swarm 初始 Names 断言为 `ipab/skills/global/ipab`。                                                                                                                                                                                                |
| `apps/cli/test/swarm-workflow-daemon.test.ts`                                                                                              | 补充 daemon 对 `types/*` 仅本地 retain（不安装到本机 Agent）与 `daemon-ui` 展示 `Type Skills` 的断言。                                                                                                                                                      |
| `test/daemon-sync-assets/src/testcase.ts`、`test/daemon-sync-assets/src/assertions.mjs`、`test/daemon-sync-assets/test/assertions.test.ts` | 更新端到端测试发布路径与断言为 `ipab/skills/global/${skillName}`，并可扩展覆盖 `types/` retain 验证。                                                                                                                                                       |

---

## 8. 风险与验收闭环

1. **旧设备本机安装账本冲突提示**：既有设备 `~/.ipab/skills/installations.json`
   记录的旧路径为 `ipab/skills/ipab`，首次同步新路径 `ipab/skills/global/ipab`
   会按现有安全策略触发 `Cross-source collision`
   并保护本机文件；已在文档中明确手工迁移步骤，不引入隐式改写。
2. **与上游 `swarm-unixfs-layer` 的接口耦合**：本规格严格依赖上游
   `commitSwarmPaths`（含
   `allowLegacyNames: true`、`recursiveRoots`/`retainedRecursive` 与幂等
   `noop`）及 `readSwarmFsSnapshot`（含 `ensureLocalSource` 与
   `shouldRefresh`）；实施前确认上游 Idea 1 & Idea 2 已合入当前分支。
3. **验证门禁**：实现完成后执行 `pnpm check`（含
   `typecheck`、`lint`、`format-check`、`test`、`build` 与
   `test/daemon-sync-assets` 回归），确保所有新旧单测与文档一致通过。

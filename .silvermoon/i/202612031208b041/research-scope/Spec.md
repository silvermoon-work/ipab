# 调研范围：Bundle 类型关联 Skill

## 调研目标与已确认约束

围绕已接受的需求基线 [requirements/Spec.md](../requirements/Spec.md)（tree ID
`73aa336839df365a8d7d8236f93d3ba42f0482a8`），本阶段在进入 `technical-spec`
前，系统梳理仓库中与 `skillPath` 目录布局、内置 Skill seed、Skill Bundle
校验、`ipab skills` 命令族、Daemon 同步与 Store retain、`swarm status`
计数、文档及测试基线相关的代码现状、技术边界与待决策项。

- **前置依赖约束**：本 Idea 强依赖
  [`swarm-unixfs-layer`（`202612031208301a`）](../../202612031208301a/requirements/Spec.md)
  提供的多路径同次 HEAD CAS 原子提交原语，以及
  [`commands-on-unixfs`（`202612031208d54f`）](../../202612031208d54f/requirements/Spec.md)
  将 `skills`、`register`、`templates`、`publish` 统一迁移到 Swarm UnixFS
  操作层之后的代码基线。当前工作树尚未合入上述两个前置 Idea，本次调研基于现行
  实现定位所有受影响点与接口衔接面。
- **范围边界约束**：
  - 不修改 `registryPath`、`ipab/registry/` 路径结构或 `ipab register`／
    `ipab open` 行为；
  - 不升级 Swarm Root Schema（保持 v7 `skillPath` 字段与 `maxLength: 196`
    契约），不修改 `.bundle-type.yaml` 协议；
  - 读取 `<skillPath>/global/` 或 `<skillPath>/types/` 时，子目录缺失视为空列
    表而不报错；不编写旧平铺路径（`<skillPath>/<name>`）的自动迁移逻辑；
  - `<skillPath>/types/<schemaCid>` 仅支持 1:1 关联且只做本地 Store retain，
    绝不自动安装到本机全局 Agent 目录，也不执行 Skill hooks／scripts。

## 1. 仓库代码现状与核心调研发现

### 1.1 `skillPath` 配置契约与路径长度边界

- **Schema 与解析位置**：
  - [packages/bundle/src/swarm-state-contract.ts](../../../../packages/bundle/src/swarm-state-contract.ts)：定义
    v5（`previousSwarmStateType`）、v6（`swarmStateType`）、v7（`swarmRootType`）
    的 `skillPath` 属性，均为
    `{ type: "string", minLength: 1, maxLength: 196 }`，
    并通过 `swarmStatePath(value, 196)` 校验。
  - [apps/cli/src/swarm-meta.ts](../../../../apps/cli/src/swarm-meta.ts)：定义
    `swarmMetaType`（legacy v2–v4 Meta），同样要求 `skillPath` 长度 ≤ 196。
  - [apps/cli/src/name-reference.ts](../../../../apps/cli/src/name-reference.ts)：
    `formalName(name)` 限制完整共享 Name 总长 ≤ 256 字符。
- **关键边界发现（自定义超长 `skillPath` 溢出风险）**：
  - 原 `maxLength: 196` 按 `${prefix}/${canonicalCid}`（`196 + 1 + 59 = 256`）
    预留空间；拆分目录后：
    - `<skillPath>/types/<schemaCid>`
      总长增加 6 字符（`+ "/types/" + 59 = +66`），
      当自定义 `skillPath` 长度在 `191..196` 时会超过 256 字符上限；
    - `<skillPath>/global/<skill-name>` 总长为
      `skillPath.length + 8 + name.length`
      （`name` 最长 64），当 `skillPath` 长度 > 184 且 `name` 较长时也会触发
      `formalName` 256 字符校验失败。
  - 默认 `skillPath = "ipab/skills"`（11 字符）远低于上限；`technical-spec`
    需明确在不修改 Root Schema 的前提下，超长自定义 `skillPath` 在 `skills set`
    阶段通过 `formalName` 报错退出，给出清晰诊断信息而非截断或破坏状态。
- **兼容旧快照与子目录读取**：
  - [apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts) 第 3424 行
    `listSubtreeNames(store, snapshot, prefix, flatOnly)` 在 v7 下调用
    `resolveUnixfsPath` 查找 `prefix`，目录不存在时已返回 `[]`；在 v5/v6/legacy
    下通过 `name.startsWith(`${prefix}/`)` 过滤，同样天然满足“子目录不存在视为空
    列表”。
  - 需核清 `swarmSkills`（`apps/cli/src/swarm.ts:6261–6359`）目前写死
    `flatOnly = true` 遍历 `meta.skillPath` 并拒绝子路径（第 6318 行
    `if (name.slice(prefix.length).includes("/")) throw ...`）：拆分后应分别对
    `${meta.skillPath}/global` 与 `${meta.skillPath}/types` 执行
    `flatOnly = true`
    列举，同时确认若用户误在 `${meta.skillPath}/` 根下保留旧平铺条目（未迁移设
    备），读取 `global/` 和 `types/` 时是否静默忽略根下旧条目，还是发出提示。

### 1.2 内置 `skill.ipab.car` 与 Swarm 初始化 Seed

- **构建与加载链路**：
  - [apps/cli/scripts/build.mjs](../../../../apps/cli/scripts/build.mjs)
    第 50–61
    行将 `skills/ipab/` 打包为 `apps/cli/dist/builtins/skill.ipab.car`，并调用
    `seedSkillSource()` 校验 CID 一致性。
  - [apps/cli/src/skill-source.ts](../../../../apps/cli/src/skill-source.ts)
    读取
    `dist/builtins/skill.ipab.car`，通过 `skillIdentity(bundle)` 校验其身份为
    `"ipab"`。
  - [apps/cli/src/bundled-skills.ts](../../../../apps/cli/src/bundled-skills.ts)
    供 `ipab doctor --fix` 离线安装内置 Skill，使用
    `bundledSkillOrigin = "bundled:ipab"`
    与 `{ name: "ipab", identity: "ipab", cid }`，不依赖 Swarm `skillPath`，不受
    本次目录拆分影响，但需保持回归稳定。
  - [scripts/package-smoke.mjs](../../../../scripts/package-smoke.mjs)
    第 54–61 行
    仅打开 `dist/builtins/skill.ipab.car` 验证 `SKILL.md` 与 `validated`，不依赖
    Swarm 路径。
- **两处硬编码 seed 路径**：
  1. **`local`
     Swarm 初始化**：[apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)
     第 538 行
     `ensureLocalSwarm`：`names["ipab/skills/ipab"] = CID.parse(skill.cid)`，
     需改为 `names["ipab/skills/global/ipab"] = CID.parse(skill.cid)`。
  2. **新建远程 Swarm 初始化**：[apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)
     第 4368 行
     `createSwarm`：`names["ipab/skills/ipab"] = CID.parse(skill.cid)`，
     需改为 `names["ipab/skills/global/ipab"] = CID.parse(skill.cid)`。
  - 注意：`createSwarm` 的恢复日志（`record.seed`）保存了初始 CAR 与 root，历史
    未完成 creation journal 仍按保存的 CAR 重放，不受本次 seed 路径变更影响。
  - 更新 `skills/ipab/references/USAGE.md` 后重新构建 `apps/cli` 会自动生成新的
    `skill.ipab.car` CID（无硬编码 CID 常量）。

### 1.3 Skill Bundle 校验与元数据提取（`skill-definition.ts`）

- **现状**：[apps/cli/src/skill-definition.ts](../../../../apps/cli/src/skill-definition.ts)
  定义了 `skillType`、`skillSchema` 与 `skillIdentity(bundle)`：
  - `skillType` 要求 `contentType: "text/markdown"`，frontmatter JSON
    Schema 必填
    `name`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`，1..64）与
    `description`（1..1024），可选
    `license`、`compatibility`、`metadata`、`allowed-tools`，且
    `additionalProperties: false`。
  - `skillIdentity(bundle)` 校验精确
    `bundle.schemaKey === skillSchema.cid.toString()`、
    `bundle.manifest.entry === "SKILL.md"`、`bundle.validation.status === "validated"`，
    解析 `SKILL.md` frontmatter（上限 8 MiB）后**仅返回 `metadata.name`
    字符串**，
    丢弃了 `description` 等字段。
- **待调研与设计点**：
  - `ipab skills show` 需要返回关联 Skill 的 `name`、CID 与 `description`（以及
    可选的 manifest／frontmatter 摘要）；`skills list` 展示 Type Skills 时也需
    `SKILL NAME` 与 `SKILL CID`。应在 `skill-definition.ts` 抽象统一的
    `inspectSkillBundle` / `skillMetadata`（同时返回 `name`、`description`
    等），
    避免多处重复读取和解析 `SKILL.md`。
  - **直接链接 vs Artifact 包装**：
    - 需求明确 `<skillPath>/types/<schemaCid>`
      为**直接链接**（`直接链接，要求目标 为精确 Skill 类型且含合法 SKILL.md`），这与
      `register`（`apps/cli/src/swarm.ts:6899`）
      严格拒绝 Artifact 包装的语义一致。
    - 需明确 `<skillPath>/global/<skill-name>` 的写入与读取语义：当前
      `swarmSkills`
      （`apps/cli/src/swarm.ts:6322`）通过 `artifactValue` 兼容读取经
      `ipab publish`
      包装的 Artifact，而 seed 与 `register set`
      采用直接链接。`ipab skills set --global`
      是否统一采用直接链接？读取 `global/*` 时是否继续兼容解包通过
      `ipab publish`
      手动发布的 Artifact？
  - **本地 Skill 目录输入解析**：
    - `ipab skills set <SKILL>` 需支持 CID、Swarm URI、本地 `.car`
      或 Skill 目录。
    - 现行 `apps/cli/src/publish-source.ts`（`publicationSource`）对含
      `.bundle.yaml`
      的目录按 Bundle 构建，对不含 `.bundle.yaml` 的目录走 `captureSource`
      源码快照
      （非 Skill 类型）；而
      `apps/cli/src/templates.ts`（`templatePublicationSource`）
      拒绝 URI 且强制目录含 `.bundle.yaml`。
    - 需明确“Skill 目录”是指标准 Skill Bundle 目录（含 `.bundle.yaml` +
      `.bundle-type.yaml` + `SKILL.md`），还是同时支持仅含 `SKILL.md`（无
      `.bundle.yaml`）的裸 Skill 目录自动补齐 manifest 与 `skillType` 打包。

### 1.4 `ipab skills` 命令族、CLI 解析与本机安装账本

- **现状**：
  - [apps/cli/src/cli.ts](../../../../apps/cli/src/cli.ts) 当前仅注册
    `skills list`
    与 `skills sync`（全局单 `--swarm`，禁止重复 `--swarm` 和命令局部
    `--swarm`，
    禁止 `--all`）。
  - [apps/cli/src/skills.ts](../../../../apps/cli/src/skills.ts) 的
    `manageSkills`
    同时承担 `list`（`sync: false`）与 `sync`（`sync: true`），在函数入口即调用
    `port.catalog()`（触发 `requireSkillsNode()` 强制 Node ≥ 22.20.0 并动态加载
    `skills@1.9.1`）。
- **新增／调整子命令待查清的设计边界**：
  1. **`ipab skills set <SKILL> [--global] [--type <SCHEMA>]... [--replace]`**：
     - 至少指定 `--global` 或一个 `--type <SCHEMA>`（否则语法错误）；重复
       `--type` 去重或报错、`<SCHEMA>` 是否支持 `schemaAlias`（如 `register` 的
       `state.resolve(schemaAlias(arg), true)`）及规范 CIDv1 校验；
     - `<SKILL>` 为 Swarm URI 时，跨 Swarm 引用解析方式（参考 `register set` 在
       `apps/cli/src/cli.ts:2158–2167` 使用 `resolveReference`）以及 Artifact
       自动解包（当 URI 指向经 `ipab publish` 发布的 Skill Artifact 时是否自动取
       payload CID）；
     - 借助 `swarm-unixfs-layer` 的多路径原子提交能力，在单次 HEAD CAS 中同时写
       入 `global/<identity>` 与所有 `types/<schemaCid>`；冲突判定与幂等规则：
       全部目标均指向相同 CID 时幂等成功；任一目标存在不同 CID 且未传
       `--replace`
       时整批失败、不发生部分写入；存在不同 CID 且传 `--replace` 时整批覆盖。
  2. **`ipab skills remove [--global <NAME>] [--type <SCHEMA>]...`**：
     - 至少指定 `--global <NAME>` 或一个 `--type <SCHEMA>`；
     - 任一目标路径不存在时整批报错，不产生部分删除；
     - 底层复用 UnixFS 操作层多路径原子删除（自动裁剪空的 `global/`、`types/`
       乃至 `ipab/skills/` 目录），不删除底层 Store 内容，不卸载本机已安装文件。
  3. **`ipab skills list [--refresh | --no-refresh]`**：
     - 需同时展示 Global Skills（含本机安装状态、`orphaned` 提示）与 Type Skills
       （`TYPE CID → SKILL NAME / SKILL CID`）；
     - 需规划 `--json` 输出结构扩展（例如在现有 `items` / `orphaned` 基础上新增
       `typeSkills` 字段，或拆分为兼容字段）以及当 `global/` 与 `types/`
       均为空或
       其一为空时的文本表格排版。
  4. **`ipab skills show <SCHEMA_OR_CONTENT> [--refresh | --no-refresh]`**：
     - 不应依赖 `skills@1.9.1` 或 Node ≥
       22.20.0（纯读 Swarm 快照与 Bundle 校验）；
     - **输入形态与歧义消解**：需明确支持哪些 `<SCHEMA_OR_CONTENT>` 输入——
       1. 精确 `schemaCid`（含 `schemaAlias`）；
       2. 内容 Bundle CID（含是否自动解包 Artifact 包装以取得内层内容
          `schemaKey`）；
       3. Swarm URI（`ipab://SWARM/NAME` 或
          `ipab:///NAME`）——若 URI 带显式 Swarm，
          Swarm 选择优先级是否对齐 `ipab open`（URI Swarm > 全局
          `--swarm` > 默认
          Swarm）；
       4. 本地 `.car` 或本地 Bundle 目录（参考 `ipab open` 的
          `resolveLocalBundleInput`）。
     - 对裸 CID 的判定顺序：先直接检查 `<skillPath>/types/<cid>`（或区分
       `dag-cbor` Type CID 与 `dag-pb` Content Bundle CID），未命中且目标为合法
       Bundle 时再提取其 `schemaKey` 查询 `<skillPath>/types/<schemaKey>`；
     - 未找到关联 Skill 时的退出码与 `--json` 结构约定。
  5. **`ipab skills sync`
     与本机安装账本（`~/.ipab/skills/installations.json`）**：
     - 仅扫描 `<skillPath>/global/*`；短选择器继续匹配 frontmatter
       `identity`（如
       `ipab`），完整路径选择器变为 `<skillPath>/global/<name>`（如
       `ipab/skills/global/ipab`）；
     - **已安装设备账本影响**：`apps/cli/src/skills.ts:624–630` 中跨源冲突检测为
       `saved.swarm !== swarm || saved.name !== skill.name`。旧设备账本记录的是
       `name: "ipab/skills/ipab"`，同步新路径 `ipab/skills/global/ipab` 时会触发
       `Cross-source collision` 并保留本机文件（符合需求“不做自动迁移，手工迁移
       即可”），但需在技术方案与文档中明确告知手工迁移步骤。

### 1.5 Daemon 同步、Store Retain 与 `daemon-ui` 展示

- **现状**：
  - [apps/cli/src/skills.ts](../../../../apps/cli/src/skills.ts) 第 515–564 行
    `syncDaemonSwarm` 依次执行 `pivot-index`、`skills`（`syncDaemonSkills`）、
    `templates`（`syncSwarmTemplates`）、`registry`（`syncSwarmRegistry`），各自
    异常隔离并汇总到 `DaemonSyncSummary`。
  - `syncSwarmTemplates`（`apps/cli/src/swarm.ts:6441`）与 `syncSwarmRegistry`
    （`apps/cli/src/swarm.ts:6476`）均使用独立 Store owner
    （`daemon-templates:${sha256(configUrl)}`、`daemon-registry:${sha256(configUrl)}`），
    通过 `retainDaemonRoots` 递归 retain 校验通过的 CID（并在 v7 下对 root 做
    `retainDirect`），最后 `reconcile` 清理已移除条目。
- **待设计项**：
  - 新增 `<skillPath>/types/*` 的 daemon retain 逻辑（例如
    `syncSwarmTypeSkills`）：遍历 `<skillPath>/types/` 扁平条目，校验叶段为规范
    `schemaCid`、目标为直接链接的精确 Skill 类型且含合法根 `SKILL.md`，使用独立
    owner（如 `daemon-type-skills:${sha256(configUrl)}`）执行
    `retainDaemonRoots`
    （并在 v7 下对 root 做 `retainDirect`），绝不调用 `skills@1.9.1` 安装器。
  - **计数与故障隔离边界**：需明确 `syncDaemonSwarm` 中 `types/*` retain 是合并
    在 `skills` 任务内还是拆为独立子项，以及
    `DaemonSyncSummary.skills.count`（与
    `apps/cli/src/daemon-ui.ts:641` 的 `Skills` pill）应展示 `global` 数量还是
    `global + types` 总数；当 `global/*` 因本机编辑冲突安装失败时，是否仍应保证
    `types/*` 的本地 Store retain 独立完成不受阻塞。
  - 当旧 v5（无 `skillPath`）或旧 v2–v4 Meta（无 `skillPath`）执行 daemon 同步
    时，确认错误边界与既有行为一致。

### 1.6 `swarm status` 计数与 Swarm Explorer 联动

- **现状**：
  - [apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts) 第 1297–1356 行
    仅对 `local` Swarm 统计本地树计数（远程 Swarm `swarm status`
    不拉取 State，返回
    `state.status = "unavailable"`）。
  - 当前 `local` 统计使用 `walkUnixfsNames(..., { stopAtBundle: true })`，以
    `entry.name.startsWith(`${meta.skillPath}/`)` 累加
    `skills`；[apps/cli/src/cli.ts](../../../../apps/cli/src/cli.ts)
    第 2596 行渲染为：
    `Names: N (Templates: T, Skills: S, Registrations: R)`。
- **待确认点**：
  - `walkUnixfsNames` 在 `stopAtBundle: true` 下会穿过 `global/` 与 `types/`
    中间
    目录并停在每个 Skill Bundle 处，因此 `ipab/skills/global/*` 与
    `ipab/skills/types/*` 均会被计入 `walked.entries`。
  - 需明确 `status.local` 是否只统计 `${skillPath}/global/*` 与
    `${skillPath}/types/*`（排除 `${skillPath}/`
    下其他非规范路径），以及是否需要
    将 `skills` 细分为 `globalSkills`／`typeSkills`（或保留 `skills`
    总数并补充明
    细字段），同时保持 `--json` 与文本输出清晰。
- **Swarm Explorer 影响排查**：
  - [bundles/swarm-explorer/src/shared/model.ts](../../../../bundles/swarm-explorer/src/shared/model.ts)
    第 90 行通过前缀 `[state.skillPath, "Skills"]` 归类，天然兼容
    `ipab/skills/global/*` 与 `ipab/skills/types/*`，无需修改应用逻辑；其测试
    fixture（`bundles/swarm-explorer/test/data.ts:27`、
    `bundles/swarm-explorer/test/fixture.ts:106`）中出现
    `"ipab/skills/ipab"`，可
    按需同步或保持兼容。

## 2. 文档与测试基线盘点

### 2.1 文档更新范围

- **需求明确要求更新**：
  - [docs/swarm-meta.md](../../../../docs/swarm-meta.md)（第 22、154、198–244、
    383 行）：说明 `skillPath` 下 `global/` 与 `types/` 目录拆分、1:1 类型关联
    契约、空目录兼容、`ipab skills set/remove/list/show/sync` 完整规范及种子路径
    `ipab/skills/global/ipab`。
  - [skills/ipab/references/USAGE.md](../../../../skills/ipab/references/USAGE.md)（第
    150–175 行）：更新内置 Skill 使用参考中的目录路径、`skills set/remove/show`
    示例与 `types/` 发现用法。
- **其他含 `ipab/skills/ipab` 的仓库文档**（需确认是否在本 Idea 中一并同步，避免
  文档漂移）：
  - [README.md](../../../../README.md)（第 395、418 行）
  - [apps/cli/README.md](../../../../apps/cli/README.md)（第 9、95、123 行）
  - [docs/local-swarm.md](../../../../docs/local-swarm.md)（第 118、224 行）
  - [docs/reference.md](../../../../docs/reference.md)（第 202、377、1017、1024 行）
  - [docs/design-overview.md](../../../../docs/design-overview.md)（第 114 行）
  - [docs/agent-project.md](../../../../docs/agent-project.md)（第 210、214 行）

### 2.2 硬编码旧路径的测试资产清单

| 测试文件                                                                                                       | 涉及行号（当前基线）                  | 影响内容                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| [apps/cli/test/local-swarm.test.ts](../../../../apps/cli/test/local-swarm.test.ts)                             | 317, 765                              | 断言 `local` Swarm 初始化后 `skills list` 包含 `"ipab/skills/ipab"`                                                                          |
| [apps/cli/test/skills-cli.test.ts](../../../../apps/cli/test/skills-cli.test.ts)                               | 13, 26                                | CLI 语法单测使用 `"ipab/skills/ipab"`，需更新并补充 `set`/`remove`/`show` 语法与 help 覆盖                                                   |
| [apps/cli/test/skills.test.ts](../../../../apps/cli/test/skills.test.ts)                                       | 136, 334, 386, 620, 805, 816, 831     | Mock `swarmSkills` 返回 `"ipab/skills/hello"`／`"ipab/skills/other"`，需对齐 `global/` 并补充 `types/` daemon retain 隔离测试                |
| [apps/cli/test/swarm-workflow-catalog.test.ts](../../../../apps/cli/test/swarm-workflow-catalog.test.ts)       | 269, 1013, 1037–1049, 1093, 1109–1165 | 覆盖新建 Swarm seed、`swarmSkills` 发现、legacy Meta 迁移、重名／类型／根 `SKILL.md` 校验                                                    |
| [apps/cli/test/swarm-workflow-membership.test.ts](../../../../apps/cli/test/swarm-workflow-membership.test.ts) | 231                                   | 断言新 Swarm 初始 Names 列表包含 `"ipab/skills/ipab"`                                                                                        |
| [test/daemon-sync-assets/src/testcase.ts](../../../../test/daemon-sync-assets/src/testcase.ts)                 | 191                                   | 端到端测试发布 `ipab/skills/${skillName}`，需改为 `ipab/skills/global/${skillName}` 或 `skills set --global`（并可扩展验证 `types/` retain） |
| [test/daemon-sync-assets/src/assertions.mjs](../../../../test/daemon-sync-assets/src/assertions.mjs)           | 195, 265                              | 断言 `skills list` 与 `installations.json` 中 `name` 为 `ipab/skills/${skillName}`                                                           |
| [test/daemon-sync-assets/test/assertions.test.ts](../../../../test/daemon-sync-assets/test/assertions.test.ts) | 122, 128, 300                         | 对应 `assertions.mjs` 的单元测试数据                                                                                                         |

## 3. 关键技术风险与待决策项

进入 `technical-spec` 前，以下问题需由架构负责人评审并明确口径：

1. **`<skillPath>/global/<name>` 的链接形态**：`ipab skills set --global` 写入
   直接 Skill Bundle CID 链接还是 Artifact 包装？读取 `global/*` 时是否继续通过
   `artifactValue` 兼容手工 `ipab publish` 发布的 Artifact，而 `types/*`
   严格要求
   直接链接并拒绝 Artifact？
2. **`ipab skills set <SKILL>` 对“Skill 目录”的支持范围**：仅接受含
   `.bundle.yaml`
   的完整 Skill Bundle 目录，还是同时支持仅含 `SKILL.md` 的裸 Skill 目录自动补齐
   `.bundle.yaml` + `skillType` 后构建？
3. **`ipab skills show <SCHEMA_OR_CONTENT>`
   的输入形态与 Swarm 选择**：是否同时支
   持 `schemaCid`（含 alias）、内容 Bundle CID（自动解包 Artifact）、Swarm URI
   （URI 中的 Swarm 优先于 `--swarm`/默认 Swarm，对齐 `ipab open`）以及本地
   `.car`／Bundle 目录？未找到关联 Skill 时返回退出码 1（报错）还是返回空结果？
4. **Daemon `types/*` retain 的隔离与计数口径**：`syncDaemonSwarm` 中 `types/*`
   retain 应独立于 `global/*` 本机安装冲突（防止某一个 global Skill 本地编辑冲突
   阻断 `types/*` retain）；`DaemonSyncSummary.skills.count`（以及 `daemon-ui`）
   是合并计数还是分列 `global`／`types`？
5. **`swarm status` 本地计数字段设计**：`status.local.skills` 保持单一总数还是拆
   分／补充 `globalSkills` 与 `typeSkills` 字段？
6. **文档同步边界**：除需求明列的 `docs/swarm-meta.md` 与
   `skills/ipab/references/USAGE.md` 外，是否一并同步更新 `README.md`、
   `apps/cli/README.md`、`docs/local-swarm.md`、`docs/reference.md`、
   `docs/design-overview.md`、`docs/agent-project.md` 中过时的
   `ipab/skills/ipab`
   路径？

## 4. 调研结论交付标准

进入 `technical-spec` 时，方案设计需逐项落定以下契约：

1. `<skillPath>/global/<name>` 与 `<skillPath>/types/<schemaCid>` 的精确读写校验
   规则、空目录语义、直接链接／Artifact 处理策略与超长 `skillPath` 报错行为；
2. 基于 `swarm-unixfs-layer` 多路径原子提交原语的 `skills set`／`skills remove`
   调用契约（涵盖 v7、`local` Swarm 及兼容 v5/v6 的冲突、幂等与回滚语义）；
3. `skills list`／`skills show`／`skills set`／`skills remove`／`skills sync` 的
   完整 CLI 语法、人类可读输出与 `--json` Schema（及 `skills show` 不触发
   `skills@1.9.1`／Node 22.20 门禁的调用路径）；
4. Daemon 对 `global/*` 安装与 `types/*` 本地 Store retain 的 owner 命名、隔离策
   略、`DaemonSyncSummary` 与 `swarm status` 计数规则；
5. 全量受影响测试（含 `apps/cli/test/` 与 `test/daemon-sync-assets/`）与文档的更
   新清单。

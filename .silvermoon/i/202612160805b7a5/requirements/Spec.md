# 需求规格：面向人机协作的 Swarm Bundle 类型与 App 精准发现（N:M 双视角 + Swarm `v: 8` 四目录规范）

> Idea：`202612160805b7a5`；alias：`swarm-bundle-discovery`。
> 触发来源：人与 Agent 在同一 Swarm 中协作编辑 Bundle 时，需要让 Agent（经由 MCP）与人类开发者（经由 CLI）能够基于使用场景精准发现 Swarm 当前支持哪些可打开／可协作的 Bundle 类型与可用 App；同时在
> `0.1.0` 正式版发布前，厘清 **`binding`（从类型查 App）** 与
> **`app`（从 App 查类型）** 的 N:M 双视角边界，并将 Swarm Root State 升级至
> `v: 8`，把 **App 目录（`ipab/apps`）** 与 **绑定目录（`ipab/bindings`）**
> 一并固化下来。

## 问题背景

在客观领域模型中，**Bundle 类型（`schemaCid`）与 App（`appCid`）天生是多对多（N:M）关系**：

- 一个 App 可以支持多种精确类型（由 App Bundle 内置的
  `resources/supported-schemas.car` 声明）；
- 同一种精确类型也可以被多个 App 支持（例如只读 Viewer、协作 Editor、不同工作流偏好的编辑器），打开时既可走默认绑定，也可显式指定备选 App。

核验当前代码后，现有发现与存储体系存在四处结构性断点：

1. **视角混淆，无法表达 N:M 关系**：
   - `ipab/registry/<schemaCid> -> <appCid>`
     本质上是「精确类型 → 唯一默认打开 App」的 `1:1` 路由表（Binding）；
   - 当前 MCP 的 `app_list`（`apps/cli/src/daemon-api.ts`）只是读取
     `ipab/registry/*` 后按 `appCid`
     分组——未设为默认绑定的 App 根本无法被发现，同一类型的多个备选 App 也无法被反查。
2. **Swarm 缺少 App 的标准放置目录**：
   - 当前 Swarm 已在 `SwarmMeta` / `SwarmRootState`
     中固化了三类系统约定目录：`ipab/templates`、`ipab/registry`、`ipab/skills`（`apps/cli/src/swarm.ts`、`apps/hub/src/server.ts`），唯独缺少 App 的标准目录；
   - 导致 App 散落在任意用户路径或仅以裸 CID 存在于 `ipab/registry/*`
     中，既不利于人机发现，也无法作为 N:M 聚合的权威 App 清单。
3. **类型与 App 的可读元数据未在发现链路透出**：
   - `BundleType`（`packages/bundle/src/types.ts`）顶层仅有 `contentType` 与可选
     `schema`，JSON Schema 中的 `title` / `description` 非必填；App 的
     `.bundle.yaml` 虽必有 `title` 与可选 `description`，但当前 MCP `app_list` /
     `app_resolve` 直接用裸 CID 充当 `name` / `appName`，CLI `ipab binding list`
     仅输出两列裸 CID。
4. **已有 Type Skill 与静态协作能力未联动**：
   - Swarm 已有 `ipab/skills/types/<schemaCid>`
     承载面向 Agent 的类型协作规范与适用场景说明，但未与绑定／App 发现目录聚合；
   - 发现阶段也尚无法在不启动 App 子进程的前提下区分某 App 是只读 Viewer 还是可编辑 Editor。

## 目标与预期结果

1. **在 `0.1.0` 前通过 `v: 8` 固化 Swarm 四目录规范（`ipab/apps` +
   `ipab/bindings`）**：
   - 将 `SwarmRootState` 升级至 `v: 8`，统一声明四个系统目录：`appPath`（默认
     `ipab/apps`）、`bindingPath`（默认 `ipab/bindings`，取代旧名 `registryPath`
     / `ipab/registry`）、`skillPath`（默认
     `ipab/skills`）、`templatePath`（默认 `ipab/templates`）；
   - 提供专用 CLI/MCP 入口管理 Swarm
     App，引导用户与 Agent 形成统一的 App 存放习惯；
   - 保持对存量 `v: 7` Swarm 100% 零迁移兼容读写（绑定沿用其
     `registryPath`，App 目录默认回退
     `ipab/apps`，并兼容合并仅出现在存量绑定表中的历史 App）。
2. **拆分并理顺 `binding`（类型视角）与 `app`（App 视角）的 N:M 发现模型**：
   - **`binding`
     视角（主键：`schemaCid`）**：从数据类型出发，回答「Swarm 支持哪些类型？它是什么数据？默认由哪个 App 打开？还有哪些备选 App 也支持它？对应什么 Type
     Skill？」；
   - **`app` 视角（主键：`appName` /
     `appCid`）**：从 App 出发，回答「Swarm 里有哪些可用 App？它是什么、能看还是能改？声明支持哪些类型？其中哪些类型默认绑定到它？」。
3. **在 Daemon 层建立统一的只读目录聚合器，支持按场景搜索与渐进披露**：
   - 聚合 `appPath/*`、`bindingPath/*`（兼容 `v: 7` `registryPath/*`）、App
     `.bundle.yaml`、App 内置
     `resources/supported-schemas.car`、可选静态协作能力声明及
     `skillPath/types/<schemaCid>`，作为 MCP 与 CLI 的唯一事实源；
   - 列表级接口提供关键词过滤与紧凑可读摘要，详查级接口按需返回完整 JSON
     Schema 与详细元数据，全程纯静态、只读、不启动任何 App 子进程。
4. **严守向后兼容与降级纪律**：
   - 不改动 `BundleType` 顶层结构与任何存量 `schemaCid`，不破坏
     `ipab/registry/<schemaCid>` 直指 App Bundle CID 的契约；
   - 离线或部分块缺失时保留基础条目并明确标注
     `metadataAvailable: false`，不阻断整个目录查询。

## 核心接口与存储结构变更需求

### 1. MCP 侧 Tools 变更清单

按 **App 视角** 与 **Binding（类型）视角** 清晰拆分职责，共涉及 **2 个增强工具 +
4 个新增工具**（`app_associate` 保持兼容并增强引用能力）：

| 视角             | 工具名            | 变更类型 | 职责与核心输入／输出要求                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------- | ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **App 视角**     | `app_list`        | **增强** | 以 **App** 为主键列出 Swarm 中全部可用 App（合并 `ipab/apps/*` 与仅在 `ipab/registry/*` 引用的存量 App）。<br>- **新增参数**：`query?: string`（按关键词在 App 标题／描述／名称／标签及其支持类型与关联 Skill 描述中过滤）。<br>- **输出增强**（向后兼容既有 `swarm`、`apps[].cid`、`apps[].supportedSchemas`、`apps[].associations`）：新增 `appName`（来自 `ipab/apps/<name>`，仅在 registry 中出现的存量 App 为 `null`）、`source`（`"apps"` / `"registry-only"` / `"both"`）、`title`、`description`、静态协作能力摘要、`defaultForSchemas`（当前默认绑定到该 App 的 `schemaCid` 列表）、`supportedTypes`（含 `schemaCid`、`contentType`、`schemaTitle`、`schemaDescription`、`isDefault` 的紧凑摘要）及 `metadataAvailable`；`name` 优先可读名称／标题，不可用时回退 CID。 |
| **App 视角**     | `app_inspect`     | **新增** | 按 App 名称（`ipab/apps/<name>`）、`ipab://` URI 或 `appCid` 详查单个 App：返回完整可读元数据（`title`、`description`、静态协作能力声明）、其在 `ipab/apps/` 中的登记信息、声明支持的全部类型摘要及在当前 Swarm 中的默认绑定状态。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **App 视角**     | `app_set`         | **新增** | 将合法 App Bundle（CID / 本地路径 / CAR）登记或更新到目标 Swarm 的 `ipab/apps/<name>`，固化 App 放置规范（校验 `node-app.v1` 合法性，支持 CAS／覆盖控制）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **App 视角**     | `app_rm`          | **新增** | 从目标 Swarm 的 `ipab/apps/<name>` 移除 App 登记（明确不静默删除已有 `ipab/registry/<schemaCid>` 默认绑定，并在返回中提示是否仍被某些默认绑定引用）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| **Binding 视角** | `binding_list`    | **新增** | 以 **类型（`schemaCid`）** 为主键列出 Swarm 中可被发现的数据类型（聚合 `ipab/registry/*` 的默认绑定与 `ipab/apps/*` 声明支持的全部类型，呈现完整 N:M 视图）。<br>- **输入**：可选 `swarm?: string`、`query?: string`（按场景关键词过滤）、`onlyBound?: boolean`（默认 `false`，为 `true` 时仅返回已设默认绑定的类型）。<br>- **输出**：每条返回 `schemaCid`、`contentType`、`schemaTitle`、`schemaDescription`、`defaultApp`（默认绑定 App 摘要或 `null`）、`candidateApps`（所有在 `ipab/apps/*` 中声明支持该类型的 App 摘要列表）、`skill`（`ipab/skills/types/<schemaCid>` 摘要或 `null`）及 `metadataAvailable`。列表不内联完整 JSON Schema 与 `SKILL.md` 正文。                                                                                                            |
| **Binding 视角** | `binding_inspect` | **新增** | 面向渐进披露的类型详查工具。输入 `schemaCid?: string` 或 `target?: string`（二选一必填，支持 `builtin://schema/<name>` 与 Bundle CID / `ipab://` URI）、可选 `swarm?: string`。<br>- **输出**：返回**完整解码后的 `BundleType`（`contentType` + 完整 JSON `schema`）**、默认绑定 `defaultApp`、全部备选 `candidateApps` 列表、以及关联 Type Skill 摘要（含继续调用 `skill_get` 的指引）。                                                                                                                                                                                                                                                                                                                                                                                       |
| **兼容增强**     | `app_resolve`     | **增强** | 保持既有 `target` / `schemaCid` / `swarm` 输入与默认解析语义不变；增量返回默认 App 可读摘要（`appTitle`、`appDescription`、`appName` 优先可读标题）、类型摘要、`candidateApps` 列表及关联 `skill` 摘要。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **兼容增强**     | `app_associate`   | **增强** | 保持既有设置／移除 `ipab/registry/<schemaCid>` 语义不变；`appRef` 除支持 App CID 外，支持直接引用 `ipab/apps/<name>` 名称。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### 2. CLI 侧子命令变更清单

在 CLI 层同样明确拆清 **`ipab app`（App 视角，新增子命令组，与 `ipab binding` /
`ipab template` / `ipab skill` 同属 L4）** 与
**`ipab binding`（类型视角，增强既有子命令组）**：

#### A. `ipab app` 子命令组（新增，从 App 出发）

| 子命令                                | 变更类型 | 职责与交互／输出要求                                                                                                                                                                                                                          |
| ------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab app list`                       | **新增** | 列出目标 Swarm 中 `ipab/apps/*`（并兼容标注仅存在于 `ipab/registry/*` 的存量 App）；支持 `-q, --query <TEXT>` 按场景关键词筛选、`--swarm`、`--refresh`、`--json`。人类表格展示 App 名称、标题、静态协作模式、支持类型数／默认绑定数与短 CID。 |
| `ipab app inspect <APP>`              | **新增** | 接受 `ipab/apps/` 下的名称、App CID、`ipab://` URI 或本地 App 路径/CAR；展示 App 完整可读信息、静态协作能力及所支持的全部类型列表（含各自是否已默认绑定）；支持 `--swarm`、`--refresh`、`--json`。                                            |
| `ipab app set <NAME> <SOURCE_OR_CID>` | **新增** | 将合法 App Bundle 发布／登记到 `ipab/apps/<NAME>`（校验 `node-app.v1` 合法性）；支持 `--swarm`、`--replace`、`--json`。                                                                                                                       |
| `ipab app rm <NAME>`                  | **新增** | 移除 `ipab/apps/<NAME>` 登记；支持 `--swarm`、`--json`，若仍有 `ipab/registry/*` 引用该 App CID 须在输出中给出明确提示。                                                                                                                      |

#### B. `ipab binding` 子命令组（增强，从类型出发）

| 子命令                                    | 变更类型 | 职责与交互／输出要求                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab binding list`                       | **增强** | 新增 `-q, --query <TEXT>`（场景关键词过滤）与 `--all`（默认仅列已绑定类型保持习惯兼容，加 `--all` 时一并列出 `ipab/apps/*` 支持但尚未设默认绑定的类型）。人类表格展示可读类型名／MIME + 短 CID、默认 App 标题、备选 App 数、关联 Type Skill；`--json` 保留既有 `schemaCid` / `appCid` 字段并增量补充 `schema`、`defaultApp`、`candidateApps`、`skill`、`metadataAvailable`。 |
| `ipab binding resolve <TARGET_OR_SCHEMA>` | **增强** | 保持既有参数与退出码语义不变；人类输出与 `--json` 同步展示默认 App 可读信息、类型摘要、备选 App 列表与关联 Type Skill。                                                                                                                                                                                                                                                      |
| `ipab binding inspect <TARGET_OR_SCHEMA>` | **新增** | 接受精确 `schemaCid`（含 `builtin://schema/<name>`）或 Bundle 引用（CID / `ipab://` URI / 本地路径）；展示完整 JSON Schema、默认绑定 App、全部备选 App 与关联 Type Skill 摘要；支持 `--swarm`、`--refresh`、`--json`。                                                                                                                                                       |
| `ipab binding set <SCHEMA> <APP>`         | **增强** | 除既有 App CID / 本地路径 / CAR 外，支持直接传入已登记在 `ipab/apps/<NAME>` 中的 App 名称作为 `<APP>` 参数完成默认绑定。                                                                                                                                                                                                                                                     |

### 3. 现有存储结构与契约的兼容性补充

遵循「**0.1.0 前固化干净的长期存储契约、对存量 Swarm 与 CID 保持零破坏兼容**」原则：

1. **Swarm Root State 升级至 `v: 8` 与四目录规范（兼容存量 `v: 7` 读写）**：
   - **新建 Swarm（`v: 8`，覆盖 Local Swarm 与 `@ipab/hub` 初始化）**：
     - 在 `@ipab/bundle`、`@ipab/cli`、`@ipab/hub` 引入 `v: 8`
       `SwarmRootState`，将四个系统目录字段统一命名为语义清晰、命名对称的：
       - `appPath`（默认
         `ipab/apps`）：**新增标准目录**，存放 Swarm 中共享的可用 App，成为 App 视角发现与 N:M 候选集聚合的权威来源；
       - `bindingPath`（默认 `ipab/bindings`）：取代旧字段名 `registryPath`
         与旧默认路径
         `ipab/registry`，继续严格作为「精确类型 → 唯一默认打开 App」直连路由表，只允许指向合法 App
         Bundle CID；
       - `skillPath`（默认 `ipab/skills`）：保持不变，复用
         `ipab/skills/types/<schemaCid>`
         承载面向 Agent 的类型适用场景说明与协作编辑指南；
       - `templatePath`（默认 `ipab/templates`）：保持不变。
     - `ipab swarm status` / `swarm_meta`
       同步输出四个路径字段（兼容保留读取映射）。
   - **存量 Swarm 兼容性要求（零强制迁移）**：
     - 既有 `v: 7` Swarm（字段为 `registryPath` / `skillPath` /
       `templatePath`，无 `appPath`）**绝不强制迁移或降级为只读**，在
       `@ipab/bundle`、`@ipab/cli`、`@ipab/hub` 中继续完整支持读写：
       - 绑定路径沿用其自身声明的 `registryPath`（如 `ipab/registry`）；
       - App 目录读取／写入在未声明 `appPath` 时自动回退使用约定路径
         `ipab/apps`；
     - 仅存在于存量 `registryPath`（或 `bindingPath`）中而尚未登记到 `appPath`
       的历史 App，仍会被目录聚合器兼容纳入 `app_list` /
       `binding_list`（标记来源为 `registry-only`），确保平滑过渡；
     - `ipab/apps/<name>` 采用 direct App Bundle
       CID 还是 Artifact 版本链的具体权衡，留待 `research-scope` /
       `technical-spec` 论证定案。
2. **Bundle Type 与 Schema 定义（零存量破坏）**：
   - **不修改** `BundleType` 顶层结构（保持仅 `contentType` + 可选
     `schema`），**不改动**既有内建或生态类型的 Schema 内容，确保所有存量
     `schemaCid` 100% 不变；
   - 通过解码 App 内置 `resources/supported-schemas.car` 提取 `contentType`
     与 JSON Schema 2020-12 标准的 `title` / `description`（缺失时平滑回退至
     `contentType` + `schemaCid`）；在文档中确立推荐规范，引导新类型写清 `title`
     / `description`。
3. **App Bundle 可选静态协作能力元数据（保持 `node-app.v1` 兼容）**：
   - 现有 `builtin://schema/node-app.v1`（canonical
     CID：`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`）启用
     `additionalProperties: false` 且被全链路强校验；
   - 为在不启动 App 子进程的情况下识别“只读 Viewer
     vs 可编辑 Editor”及场景标签，在**严格保持 `node-app.v1` 精确 Schema
     CID 向后兼容**的前提下，为 App
     Bundle 补充可选的静态发现／协作能力元数据载体（具体载体形式在
     `research-scope` / `technical-spec` 定案）；未携带该元数据的存量 App
     100% 兼容并平滑降级。

## 范围与非目标

### 本次范围

- 升级 `SwarmRootState` 至
  `v: 8`（`@ipab/bundle`、`@ipab/cli`、`@ipab/hub`），固化
  `appPath`（`ipab/apps`）、`bindingPath`（`ipab/bindings`）、`skillPath`（`ipab/skills`）、`templatePath`（`ipab/templates`）四目录规范，并完整保持对存量
  `v: 7` Swarm 的零迁移兼容读写；
- Daemon 层统一的 N:M 绑定／App 目录聚合器（合并
  `appPath`、`bindingPath`/`registryPath`、App
  manifest、`resources/supported-schemas.car`、可选静态协作元数据、`skillPath/types/<schemaCid>`）、关键词过滤与离线／缺块降级逻辑；
- Daemon HTTP API 对应的 App 管理与双视角发现接口扩展（向后兼容既有客户端）；
- MCP 侧 `app_list` / `app_resolve` / `app_associate` 增强与 `app_inspect` /
  `app_set` / `app_rm` / `binding_list` / `binding_inspect` 新增；
- CLI 侧新增 `ipab app list|inspect|set|rm` 与增强
  `ipab binding list|resolve|inspect|set`，同步 `--help` 与文档；
- App Bundle 可选静态发现元数据的向后兼容声明、构建与读取契约；
- 覆盖 `v: 8` / `v: 7`
  兼容、N:M 聚合、过滤、降级、MCP 与 CLI 双端行为的自动化测试。

### 非目标

- **不修改** `BundleType` 顶层契约或任何既有内建／存量类型的 `schemaCid`；
- **不强制迁移**既有
  `v: 7`（及更早历史版本）Swarm 数据，不破坏既有 Swarm 的读写或只读兼容语义；
- **不引入**语义向量检索／外部 LLM 排序服务（采用确定性、离线可用的本地关键词过滤）；
- **不构建**独立的中心化应用商店或远端索引服务；
- **不自动**启动 App 子进程去动态探测 MCP
  tools（发现链路必须纯静态、只读、零副作用）；
- **不修改** `@ipab/open-sdk`
  外部仓库代码（在本仓定义清晰开放契约并留好跨仓衔接文档）。

## 验收标准

1. **`v: 8` 四目录规范与 `v: 7` 兼容闭环**：
   - 新建 Local Swarm 与 `@ipab/hub` Swarm 均采用 `v: 8`
     `SwarmRootState`，默认路径为
     `appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`、`skillPath: "ipab/skills"`、`templatePath: "ipab/templates"`；
   - 既有 `v: 7` Swarm 无需迁移即可正常读写绑定与发现（绑定沿用其
     `registryPath`，App 目录自动回退 `ipab/apps`）。
2. **N:M 双视角闭环**：
   - 可通过 CLI `ipab app set` / `rm` 与 MCP `app_set` / `app_rm` 在 Swarm 的
     `appPath` 规范管理 App，且 `ipab binding set` / `app_associate`
     可直接按名称引用已登记 App；
   - 当同一类型被多个 App 支持（例如 1 个默认 Editor +
     1 个备选 Viewer）或单个 App 支持多个类型时，`binding_list` /
     `binding_inspect` 能完整展示 `defaultApp` 与 `candidateApps`，`app_list` /
     `app_inspect` 能完整展示 `supportedTypes` 与 `defaultForSchemas`。
3. **MCP 侧闭环**：
   - `app_list` 与 `binding_list` 均支持 `query`
     按使用场景关键词精准过滤，且返回紧凑可读摘要（不内联完整 JSON Schema 与
     `SKILL.md` 正文）；
   - `app_inspect` 与 `binding_inspect`
     分别提供 App 视角与类型视角的完整渐进披露详情（含完整 JSON Schema 与 Type
     Skill 摘要）；
   - `app_resolve` 与 `app_associate`
     保持向后兼容并透出可读摘要／支持按 App 名称引用。
4. **CLI 侧闭环**：
   - `ipab app list|inspect|set|rm` 与 `ipab binding list|resolve|inspect|set`
     全部可用，人类输出可读清晰、`--json` 与 MCP 数据模型同构且兼容既有字段。
5. **存储与向后兼容红线**：
   - 仅在存量 `registryPath` 出现的历史 App、未含新增可选静态元数据的存量
     `node-app.v1` App、无 `schema.title`/`description` 的存量类型、无 Type
     Skill 关联的类型，全部零迁移正常工作并平滑降级；
   - 离线或部分 App 块未缓存时，列表与详查不崩溃、不隐藏条目，明确标示
     `metadataAvailable: false`；
   - 所有发现接口全程只读、不启动任何 App 子进程。
6. **质量门禁**：
   - 仓库根 `pnpm check` 通过，新增自动化测试覆盖 `v: 8` / `v: 7`
     兼容、N:M 聚合、关键词过滤、降级与 MCP / CLI 全量新增／增强入口。

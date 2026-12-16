# 需求规格：面向人机协作的 Swarm Bundle 类型与能力精准发现

> Idea：`202612160805b7a5`；alias：`swarm-bundle-discovery`。
> 触发来源：人与 Agent 在同一 Swarm 中协作编辑 Bundle 时，需要让 Agent（经由 MCP）与人类开发者（经由 CLI）能够基于使用场景精准发现 Swarm 当前支持哪些可打开／可协作的 Bundle 类型、对应 App 的定位与能力，以及关联的协作指南，而不再只能面对裸 `schemaCid` 与裸 `appCid`。

## 问题背景

当前 IPAB 的 Swarm Registry 本质上是「精确类型 CID → App Bundle CID」的打开路由表（`ipab/registry/<schemaCid> -> <appCid>`），尚不具备面向场景的精准发现能力。核验当前代码后，存在三处关键断点：

1. **类型可读解释不保证存在且未透出**：
   - `BundleType`（`packages/bundle/src/types.ts`）顶层仅包含 `contentType` 与可选 `schema`，无独立的类型名称、用途说明或适用场景字段；
   - JSON Schema 2020-12 允许携带 `title` / `description`，但均非必填且 `schema` 本身可省略；
   - 虽然 Open App 打包时已将所支持类型的完整 `SchemaBlock` 写入 App Bundle 内的 `resources/supported-schemas.car`（`apps/cli/src/supported-schemas.ts`），但发现接口并未解码透出其中的 `contentType`、`schema.title` / `schema.description` 或结构定义。
2. **App 可读元数据未在发现链路透出**：
   - App 本身是合法 Content Bundle，其 `.bundle.yaml` 必然包含非空 `title` 与可选 `description`（`packages/bundle/src/parsing.ts`）；
   - 但当前 MCP `app_list` / `app_resolve`（`apps/cli/src/daemon-api.ts`）直接以 App CID 填充 `name` / `appName`，CLI `ipab binding list`（`apps/cli/src/cli.ts`）也仅输出 `SCHEMA CID` 与 `APP CID` 两列，无法直接阅读或按场景搜索。
3. **已有 Type Skill 与协作能力信息未与绑定目录联动**：
   - Swarm 已具备按精确类型挂载 Agent Skill 的标准路径 `ipab/skills/types/<schemaCid>`（`apps/cli/src/swarm.ts`），其中包含面向 Agent 的 `name`、`description` 与 `SKILL.md` 协作规范；
   - 但 `app_list` / `ipab binding list` 未将注册表条目与 `ipab/skills/types/<schemaCid>` 关联呈现，也无法在不启动 App 的前提下区分某已注册 App 是只读 Viewer 还是支持人机协作编辑的 Editor。

## 目标与预期结果

1. **在 Daemon 层构建统一的 Swarm 绑定目录聚合视图**：
   - 以 `ipab/registry/<schemaCid>` 为入口，聚合 App `.bundle.yaml`（`title`、`description`）、App 内置 `resources/supported-schemas.car` 对应的 `SchemaBlock` 摘要（`contentType`、`schema.title`、`schema.description`）、Swarm 内同 `schemaCid` 的 Type Skill 摘要（`ipab/skills/types/<schemaCid>`），以及 App 可选声明的静态协作能力信息；
   - 作为 MCP 与 CLI 两侧的唯一事实源，消除双端口径不一致。
2. **支持基于使用场景的精准搜索与渐进披露**：
   - MCP 与 CLI 均支持关键词过滤（覆盖 App 标题／描述、类型标题／描述／MIME、Type Skill 名称／描述、可选场景标签及 CID 前缀），快速缩小候选范围；
   - 列表级接口返回紧凑摘要以控制上下文／终端体积，详查级接口按需返回完整 JSON Schema 与详细元数据，形成「列表发现 → 详查确认 → 读取 Type Skill → 打开／协作编辑」闭环。
3. **在严格向后兼容的前提下补充存储与清单约定**：
   - 绝不修改 `BundleType` 顶层结构、绝不改动存量 Schema 字节（确保既有 `schemaCid` 绝对不变）、绝不破坏 `ipab/registry/<schemaCid>` 直指 App Bundle CID 的路由契约与 Swarm v7 Root 结构；
   - 离线或部分块缺失时优雅降级（保留基础 CID 映射并标注元数据不可用原因），不因单条记录阻断整个发现流程。

## 核心接口与存储结构变更需求

### 1. MCP 侧 Tools 变更清单

保持在既有 `app_*` 工具域内演进，共涉及 **2 个增强工具 + 1 个新增工具**：

| 工具名 | 变更类型 | 职责与核心输入／输出要求 |
| --- | --- | --- |
| `app_list` | **增强** | **新增可选参数**：`query?: string`（按使用场景／关键词在 App、Schema、Type Skill、标签元数据中做不区分大小写匹配过滤）。<br>**输出增强**（保持既有 `swarm`、`apps[].cid`、`apps[].supportedSchemas`、`apps[].associations` 向后兼容）：<br>- App 级：补充 `title`、`description`、`capabilities` / 静态协作模式摘要（若声明）、`metadataAvailable`；`name` 优先展示可读 `title`（不可用时回退 CID）；<br>- 绑定／类型级：为每个已注册 `schemaCid` 补充 `contentType`、`schemaTitle`、`schemaDescription`、`skill`（`{ cid, name, description } | null`）及 `metadataAvailable`。<br>- **体积约束**：列表响应不内联完整 JSON Schema 原文与 `SKILL.md` 正文。 |
| `app_resolve` | **增强** | 保持既有 `target` / `schemaCid` / `swarm` 输入兼容。<br>**输出增强**：除既有 `target`、`schemaCid`、`appCid`、`source` 外，同步返回 App 可读信息（`appTitle`、`appDescription`，`appName` 优先可读标题并兼容回退 CID）、类型摘要（`contentType`、`schemaTitle`、`schemaDescription`）、静态协作能力摘要与关联 `skill` 摘要（`{ cid, name, description } | null`）。 |
| `app_inspect` | **新增** | 面向渐进披露的详查工具。<br>**输入**：`schemaCid?: string` 或 `target?: string`（二选一必填，兼容 `builtin://schema/<name>` 与 Bundle CID / `ipab://` URI）、可选 `swarm?: string`。<br>**输出**：返回该精确类型在目标 Swarm 中的完整发现详情——包含解析到的绑定关系（`schemaCid`、`appCid`、是否存在注册绑定）、App 完整可读摘要（`title`、`description`、支持的全部 `schemaCid` 列表、可选静态协作能力声明）、**完整解码后的 `BundleType`（`contentType` 与完整 JSON `schema`）**、以及关联 Type Skill 摘要（含可继续调用 `skill_get` 的提示信息）。 |

### 2. CLI 侧子命令变更清单

保持在既有 `ipab binding` 命令树下演进（不新增顶层入口），共涉及 **2 个增强子命令 + 1 个新增子命令**：

| 子命令 | 变更类型 | 职责与交互／输出要求 |
| --- | --- | --- |
| `ipab binding list` | **增强** | **新增选项**：`-q, --query <TEXT>`（与 MCP `app_list.query` 共用同一 Daemon 过滤语义）。<br>**人类可读表格升级**：从仅展示 `SCHEMA CID` / `APP CID` 升级为展示可读摘要列（类型名称／MIME + 短 CID、App 标题 + 短 CID、静态协作模式／标签、关联 Type Skill 名称），对不可用元数据做明确占位提示。<br>**`--json` 向后兼容**：保留既有顶层字段与 `items[].schemaCid`、`items[].appCid`，增量补充 `app`、`schema`、`skill` 与 `metadataAvailable` 等结构化对象，与 MCP 数据模型保持同构。 |
| `ipab binding resolve <TARGET_OR_SCHEMA>` | **增强** | 保持既有参数与退出码语义不变。<br>人类输出同步展示解析到的 App `title` / `description`、类型 `contentType` / `schemaTitle` / `schemaDescription` 及关联 Type Skill；`--json` 同步增量返回对应元数据对象。 |
| `ipab binding inspect <TARGET_OR_SCHEMA>` | **新增** | 接受精确 `schemaCid`（含 `builtin://schema/<name>`）或 Bundle 引用（CID / `ipab://` URI / 本地路径）。<br>人类输出结构化展示：类型标识与完整 JSON Schema、绑定 App 的标题／描述／静态能力声明、关联 Type Skill 摘要（含 `ipab skill sync` / 查看指引）；支持 `--json` 输出与 MCP `app_inspect` 同构的机器可读结果，支持标准 `--swarm` 与 `--refresh` 选项。 |

### 3. 现有存储结构与契约的兼容性补充

遵循「**复用既有结构优先、增量可选扩展、零破坏存量 CID**」原则：

1. **Swarm 文件组织形式（零协议变更，复用作目录关联）**：
   - `ipab/registry/<schemaCid>`：**严格保持现状**，只允许直接指向合法 App Bundle CID，不引入非 App 包装节点，不修改 `SwarmMeta` 与 Swarm v7 Root 结构；
   - `ipab/skills/types/<schemaCid>`：**复用既有路径**作为类型场景说明与人机协作指南的标准承载位（`name`、`description` 用于目录索引与搜索，`SKILL.md` 用于 Agent 深入阅读协作流程与初始创建方式）；
   - Daemon 目录聚合器按同一 `schemaCid` 将 `ipab/registry/<schemaCid>` 与 `ipab/skills/types/<schemaCid>` 自动关联，两类路径保持独立发布与删除语义，互不强制耦合（允许只有 registry 绑定而无 Type Skill，此时 `skill` 为 `null`）。
2. **Bundle Type 与 Schema 定义（零存量破坏）**：
   - **不修改** `BundleType` 顶层 schema（保持仅 `contentType` + 可选 `schema`），**不改动**既有内建或生态类型的 Schema 内容，确保存量 `schemaCid` 100% 稳定；
   - 确立文档与生态规范：面向协作发现的新类型，推荐在 JSON Schema 2020-12 根对象填写清晰的 `title` 与 `description`，由 Daemon 直接从 App 内置 `resources/supported-schemas.car` 解码提取；对未填写或无 `schema` 的历史类型，目录展示优雅回退至 `contentType` + `schemaCid`。
3. **App Bundle 静态协作能力元数据（兼容性补充点）**：
   - 现有 `builtin://schema/node-app.v1`（canonical CID：`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`）启用 `additionalProperties: false` 且被全链路强校验；
   - 为支持在不启动 App 子进程的情况下识别“只读 Viewer vs 可编辑 Editor”以及场景关键词／标签，需要在**严格保持 `node-app.v1` 精确 Schema CID 向后兼容**的前提下，为 App Bundle 补充可选的静态发现／协作能力元数据载体（具体载体形式——如沿用 `session.embed` 的 `resources/` 侧车声明文件或兼容资源约定——在 `research-scope` 与 `technical-spec` 中论证定案）；
   - 未携带该可选补充元数据的所有存量与新构建 App 必须 100% 正常注册、打开与被发现，其对应能力字段平滑降级为 `null` / `"unknown"`。

## 范围与非目标

### 本次范围

- Daemon 层统一的 Swarm 绑定目录聚合、元数据提取（App manifest、`resources/supported-schemas.car`、`ipab/skills/types/<schemaCid>`、可选 App 静态发现元数据）与关键词过滤、离线／缺块降级逻辑；
- Daemon HTTP API 对应的查询／详查接口扩展（向后兼容既有客户端）；
- MCP 侧 `app_list`、`app_resolve` 增强与 `app_inspect` 新增，及工具描述／schema 更新；
- CLI 侧 `ipab binding list`、`ipab binding resolve` 增强与 `ipab binding inspect` 新增，及 `--help` / 文档同步；
- App Bundle 可选静态发现元数据的向后兼容声明、构建与读取契约（保持 `node-app.v1` 兼容）；
- 覆盖聚合、过滤、降级、MCP 与 CLI 双端行为的自动化测试。

### 非目标

- **不修改** `BundleType` 顶层契约或任何既有内建／存量类型的 `schemaCid`；
- **不修改** Swarm v7 Root / `SwarmMeta` 结构，不引入需要迁移存量 Swarm 的新根字段；
- **不引入**语义向量检索／外部 LLM 排序服务（本次采用确定性、离线可用的本地关键词／词项过滤，供宿主 Agent 结合上下文精准筛选）；
- **不构建**独立的中心化应用商店或远端索引服务；
- **不自动**启动注册表中的 App 子进程去动态探测 MCP tools（发现链路必须保持纯静态、只读、零副作用）；
- **不修改** `@ipab/open-sdk` 外部仓库代码（若后续需要 SDK 自动生成静态元数据，在本仓定义好开放文件／契约规范并留清跨仓衔接说明即可）。

## 验收标准

1. **MCP 侧闭环**：
   - 调用 `app_list`（无参及带 `query`）可返回已注册 App 的 `title`、`description`、每个关联 `schemaCid` 的 `contentType` / `schemaTitle` / `schemaDescription`、关联 Type Skill 摘要及可选静态能力摘要，且 `query` 能准确按场景关键词过滤；
   - 调用 `app_resolve` 返回与目录口径一致的 App、类型与 Type Skill 可读摘要；
   - 调用 `app_inspect` 可按 `schemaCid` 或 Bundle `target` 返回完整 JSON Schema、App 详情与关联 Type Skill 摘要，缺失或不合法输入返回明确结构化错误。
2. **CLI 侧闭环**：
   - `ipab binding list` 人类表格清晰展示类型、App 可读信息与 Type Skill 摘要，支持 `-q` / `--query` 过滤；`--json` 保持旧字段兼容并包含完整聚合元数据；
   - `ipab binding resolve` 人类输出与 `--json` 均展示可读元数据；
   - `ipab binding inspect <TARGET_OR_SCHEMA>` 可输出完整类型 Schema、App 详情与 Type Skill 摘要，支持 `--json`、`--swarm`、`--refresh`。
3. **存储与向后兼容红线**：
   - 存量 `ipab/registry/<schemaCid>`、`node-app.v1` App Bundle（未含新增可选静态元数据）、无 `schema.title`/`description` 的存量类型、无 Type Skill 关联的类型，全部无需迁移即可正常展示并平滑降级；
   - 离线或单个 App 块未缓存时，列表与详查接口不崩溃、不隐藏该绑定条目，而是明确标示 `metadataAvailable: false` 及降级信息；
   - 发现操作全程只读、不启动任何 App 子进程。
4. **质量门禁**：
   - 仓库根 `pnpm check` 通过，且新增自动化测试覆盖 Daemon 聚合／过滤／降级、MCP 三个工具与 CLI 三个子命令的正向与边界用例。


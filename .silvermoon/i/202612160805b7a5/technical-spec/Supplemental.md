# 补充技术规格：Hub/Local 一致性、过滤排序、缓存策略与测试文档矩阵

> Idea：`202612160805b7a5`（alias：`swarm-bundle-discovery`）
> 本文档回答 `research-scope/Spec.md` 中标记为 `[ ]` 的 **Q7–Q10**，与同目录
> [Spec.md](./Spec.md)（核心设计 Q1–Q6）配套实施。

---

## Q7 / `@ipab/hub` 与 Local Swarm 一致性对齐

### 7.1 `v: 8` 初始化与根目录路径读取对齐

| 维度                 | Local Swarm（`apps/cli/src/swarm.ts`）                                                                                                                                                                    | Hub Swarm（`apps/hub/src/server.ts` + `apps/cli/src/daemon-hub.ts`）                                                                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **新建初始化**       | `writeSwarmRootBundle()`（原 `writeV7RootBundle` 升级）写入 `v: 8` `SwarmRootState`：`appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`、`skillPath: "ipab/skills"`、`templatePath: "ipab/templates"` | `initHub()` 使用同一 `@ipab/bundle/swarm-state` 的 `swarmRootType` 与 `parseSwarmRootState({ v: 8, ... })` 创建 `fsRootCid`                                                                                                                                                             |
| **存量 `v: 7` 读取** | `readSwarmRoot()`（原 `readV7Root` 升级）经 `isSwarmRootSchema()` 同时接受 `v: 7` 与 `v: 8`，经 `resolveSwarmRootPaths()` 映射 `bindingPath = registryPath`、`appPath = "ipab/apps"`                      | `daemon-hub.ts` `status()` 与 `resolveSwarmPaths()` 优先读取 `fsRootCid` 的 `entry.json`（在线 `catTarget({ path: "entry.json" })`；离线 `openBundle(offline.fsRootCid, { shallow: true })`）并经 `parseSwarmRootState()` + `resolveSwarmRootPaths()` 归一化；`.ipab/meta` 仅作次级回退 |
| **受保护根文件**     | `v7RootSkipFiles(snapshot)` 兼容 `unixfsRoot.version === 7 \| 8`                                                                                                                                          | `DEFAULT_PROTECTED_ROOT_FILES`（`server.ts`）与 `HUB_ROOT_METADATA_FILES`（`daemon-hub.ts`）已包含 `entry.json` / `.bundle.yaml` / `.bundle-type.yaml`，保持不变，防止用户写入覆盖 Root State                                                                                           |
| **同步与冲突**       | `commitSwarmPaths` 乐观并发控制                                                                                                                                                                           | `fsSet` / `fsRm` 携带 `expect`（CAS）经 `/v1/fs/mutate` 返回 `PATH_CONFLICT`（exitCode 3）                                                                                                                                                                                              |

### 7.2 Hub 侧 App / Binding / Type Skill 读取与桥接

`apps/cli/src/daemon-hub.ts` 新增对称方法（与 Local `swarm.ts` 对应）：

- `resolveSwarmPaths(ref, options)`：返回
  `{ entry, paths: ResolvedSwarmRootPaths, fsRootCid, offline }`（取代原仅返回
  `registryPath` 的 `resolveRegistryPath`）；
- `listApps(ref, options)`：列举 `${paths.appPath}` 下直属文件条目（过滤非合法
  `appName` 的子目录或无关项），目录不存在返回空数组；
- `setApp(ref, params)` / `removeApp(ref, params)`：复用 `fsSet` / `fsRm` +
  CAS + `node-app.v1` 校验；`removeApp` 同步调用 `listBindings` 计算
  `referencedByBindings` 与 `warning`；
- `listTypeSkills(ref, options)`：列举 `${paths.skillPath}/types`
  下直属条目（目录不存在返回空数组），供聚合器提取 Type Skill 摘要；
- **块读取与离线降级**：聚合器在 Hub 模式下通过
  `createHubStore()`（在线按需拉取并写入本地缓存）或
  `openOfflineVerifiedState()`（离线仅读本地缓存块）读取 App Bundle 与 Type
  Skill 块；任一缺失块捕获 `NOT_FOUND` / `HUB_UNAVAILABLE` 并按 Q6 降级为
  `metadataAvailable: false`，不中断其他条目。

---

## Q8 / 确定性离线 `query` 过滤与稳定排序规则

### 8.1 分词与匹配规则（纯本地、零外部依赖）

1. **预处理**：
   - `const normalized = query?.trim().toLowerCase() ?? "";`
   - 若 `normalized === ""`，不过滤（返回全量）；
   - 按任意空白字符拆分为多词元：`const tokens = normalized.split(/\s+/u).filter(Boolean);`（最多取前 16 个词元防异常长输入）。
2. **AND 语义子串匹配**：
   - 每个条目构建归一化可检索语料数组 `haystack: string[]`（统一转小写，跳过
     `null`/空串）；
   - 仅当 **每个 `token` 都至少命中 `haystack`
     中某一项的子串**（`tokens.every((t) => haystack.some((h) => h.includes(t)))`）时保留该条目。
3. **跨字段匹配范围**：
   - **`app_list` / `ipab app list`**：
     - App 自身：`appName`、`appNames`、`name`、`title`、`description`、`cid`、`discovery.mode`、`discovery.capabilities`、`discovery.tags`、`discovery.summary`；
     - 关联支持类型（每个 `supportedTypes`
       项）：`schemaCid`、`contentType`、`title`、`description`；
     - 关联 Type Skill（每个支持类型的
       `skill`）：`skill.name`、`skill.description`。
   - **`binding_list` / `ipab binding list`**：
     - 类型自身：`schemaCid`、`contentType`、`schemaTitle`、`schemaDescription`；
     - 关联 Type Skill：`skill.name`、`skill.description`；
     - 默认与候选 App（`defaultApp` 与
       `candidateApps`）：`appName`、`name`、`title`、`description`、`cid`、`discovery.mode`、`discovery.capabilities`、`discovery.tags`、`discovery.summary`。

### 8.2 确定性稳定排序规则

所有排序统一使用代码点序（`a < b ? -1 : a > b ? 1 : 0`），保证跨平台、跨 locale
100% 一致：

- **`app_list`**：
  1. 来源优先级：`"both"` (0) < `"apps"` (1) < `"registry-only"` (2)；
  2. 显示名小写（`appName ?? title ?? cid`）升序；
  3. `cid` 升序（最终平局打破）。
- **`binding_list`**：
  1. 是否已设默认绑定：`defaultApp !== null` (0) < `defaultApp === null` (1)；
  2. 类型可读名小写（`schemaTitle ?? contentType ?? schemaCid`）升序；
  3. `schemaCid` 升序（最终平局打破）。
- **`candidateApps`（单类型内部）**：
  1. `isDefault === true` 排最前；
  2. `declaredSupport === true` 次之；
  3. `appName ?? title ?? cid` 小写升序，最后按 `cid` 升序。

---

## Q9 / 聚合缓存、写后失效与 `--refresh` 机制

为避免每次 `app_list` / `binding_list` 反复解压
`resources/supported-schemas.car` 与解析 `.bundle.yaml` / `SKILL.md`，在
`apps/cli/src/swarm-directory.ts`
内构建**两级有界内存 LRU 缓存**（生命周期绑定 Daemon 进程，纯内存无落盘）：

### 9.1 Tier 1：内容寻址静态解码缓存（不可变 CID 级）

- **App 解码缓存**：`Map<appCid, DecodedAppStaticInfo>`，容量上限 **256**
  条（LRU 淘汰）；
  - 仅缓存 **`metadataAvailable === true`** 的完整解码结果；
  - `metadataAvailable === false`（离线／缺块降级）**绝不永久缓存**（不写入 Tier
    1，确保下次拉块或恢复在线后立即自愈）。
- **Type Skill 解码缓存**：`Map<skillCid, TypeSkillSummary>`，容量上限 **256**
  条，同样仅缓存 `metadataAvailable === true`。

### 9.2 Tier 2：Swarm 快照目录缓存（Head 级）

- 键格式：`${swarmUrl}@${snapshotKey}`（Local Swarm 为 `header.head.root`，Hub
  Swarm 为 `statusResult.fsRootCid`），容量上限 **32** 条（LRU 淘汰）；
- 值：聚合完成的完整 `SwarmDirectorySnapshot`（未过滤全集，支持不同 `query` /
  `onlyBound` 复用同一快照直接内存筛选，O(N) 亚毫秒响应）；
- **自动失效**：任何写入导致 `head.root` / `fsRootCid`
  变化时，新快照键自然未命中旧缓存；
- **显式失效**：`app_set`、`app_rm`、`binding set/rm`（`app_associate`）、`skill set/rm`
  成功提交后，主动清除该 `swarmUrl` 前缀对应的 Tier 2 条目；
- **`--refresh` 行为**：强制先刷新 Swarm Head（Local 传
  `forceRefresh: true`；Hub 传 `refresh: true`），并跳过 Tier
  2 缓存重新聚合（若此前存在缺块，同时尝试重新拉取未命中 Tier 1 的 CID）。

---

## Q10 / 帮助文案、规范文档与自动化测试矩阵

### 10.1 CLI `--help` 与规范文档联动

1. **`apps/cli/src/cli-spec.ts`**：
   - 在 L4 命令组表注册 `"app"`
     组（summary：`Manage and discover Apps in Swarms`）及 4 个叶子规格：`app list`、`app inspect`、`app set`、`app rm`；
   - 更新 `binding list`（补充
     `-q, --query`、`--all`、`--refresh | --no-refresh`）、`binding set`（说明
     `<APP>` 支持 `ipab/apps/<NAME>`）、新增 `binding inspect`。
2. **项目文档补充**：
   - **Bundle Type Schema 规范**：在用户/开发文档中明确推荐新类型在 JSON
     Schema 顶层填写 `title` 与
     `description`，说明聚合器如何将其用于人机发现与关键词搜索，同时强调既有 Schema 不需修改即可兼容；
   - **App 静态发现规范与 `@ipab/open-sdk` 跨仓衔接**：文档化 `ipab.yaml` 的
     `discovery` 字段与产出的 `resources/ipab-discovery.v1.json` v1 契约，以及
     `@ipab/open-sdk` 后续可在 `defineApp` / 打包器中透传 `discovery` 与
     `supportedTypes` 的开放接口约定（本仓不修改外部仓库代码）。

### 10.2 自动化测试矩阵

| 包／模块                          | 测试文件（新增或扩展）                                                                                | 核心覆盖场景                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ipab/bundle`                    | `packages/bundle/test/swarm-state.test.ts`                                                            | `v: 8` `SwarmRootState` 序列化与严格校验；`legacyV7SwarmRootSchema` CID 保持不变；`parseSwarmRootState` 同时接受 `v: 7` 与 `v: 8`；`resolveSwarmRootPaths` 路径归一化与回退                                                                                                                                                 |
| `@ipab/hub`                       | `apps/hub/test/server.test.ts`（或现有 hub 测试）                                                     | `initHub` 生成 `v: 8` Root Bundle（`ipab/apps` + `ipab/bindings`）；`entry.json` 受保护不可覆盖                                                                                                                                                                                                                             |
| `@ipab/cli`（Root & Meta）        | `apps/cli/test/swarm-meta.test.ts`、`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts` | 新建 Local/Hub Swarm 为 `v: 8`；存量 `v: 7` Swarm 零迁移读写（绑定走 `registryPath`，App 走 `ipab/apps`）；Hub 在线/离线读取 `entry.json` 元数据                                                                                                                                                                            |
| `@ipab/cli`（Discovery Sidecar）  | `apps/cli/test/app-discovery.test.ts`（新增）                                                         | `ipab.yaml` `discovery` 校验与编译产出 `resources/ipab-discovery.v1.json`；`node-app.v1` Schema CID 不变；缺失/损坏 sidecar 平滑降级；资源冲突检测                                                                                                                                                                          |
| `@ipab/cli`（Aggregator & Cache） | `apps/cli/test/swarm-directory.test.ts`（新增）                                                       | N:M 聚合（1 App 多类型、1 类型多 App）；`registry-only` 与 `both` 来源标记；多 `ipab/apps/<name>` 指向同 CID 去重；`query` 多词元 AND 过滤与稳定排序；缺块/离线/无标题 Schema/无 Type Skill 降级（`metadataAvailable: false`）；Tier 1/Tier 2 缓存与写后失效；静态零子进程保证                                              |
| `@ipab/cli`（MCP）                | `apps/cli/test/daemon-mcp-tools.test.ts`                                                              | `app_list`（兼容既有字段 + 新增字段 + `query`）、`app_inspect`、`app_set`、`app_rm`（含 `referencedByBindings` warning）、`binding_list`（`onlyBound` / `query` / 不内联完整 Schema）、`binding_inspect`（完整 `bundleType`）、`app_resolve`（增强可读信息）、`app_associate`（按 `appName` 引用）；覆盖 Local 与 Hub Swarm |
| `@ipab/cli`（CLI）                | `apps/cli/test/cli-redesign.test.ts` / `cli-redesign-coverage.test.ts`                                | `ipab app list                                                                                                                                                                                                                                                                                                              | inspect | set | rm`与`ipab binding list | resolve | inspect | set` 的人类表格、`--json` 同构与向后兼容、退出码（`2` 校验失败、`3`CAS 冲突）及`--help` 快照 |

最终验收门禁：仓库根运行 `pnpm check` 全量通过。

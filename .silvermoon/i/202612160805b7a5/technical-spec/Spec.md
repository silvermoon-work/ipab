# 核心技术规格：Swarm Bundle 类型与 App 精准发现（N:M 双视角 + Swarm `v: 8` 四目录规范）

> Idea：`202612160805b7a5`（alias：`swarm-bundle-discovery`）
> 本文档逐条回答 `research-scope/Spec.md` 中标记为 `[x]` 的
> **Q1–Q6**，给出可直接落地的存储契约、TypeScript 类型、接口定义与兼容规则；`[ ]`
> 项（Q7–Q10）见同目录 [Supplemental.md](./Supplemental.md)。

---

## Q1 / Swarm `v: 8` 四目录规范与存量 `v: 7` 零迁移兼容

### 1.1 `@ipab/bundle` Root State 契约升级

涉及文件：`packages/bundle/src/swarm-state-contract.ts`、`packages/bundle/src/swarm-state.ts`。

1. **升级 `swarmRootType` 至 `v: 8`**（新建 Swarm 的默认根状态）：
   ```ts
   export const DEFAULT_SWARM_APP_PATH = "ipab/apps";
   export const DEFAULT_SWARM_BINDING_PATH = "ipab/bindings";
   export const DEFAULT_SWARM_SKILL_PATH = "ipab/skills";
   export const DEFAULT_SWARM_TEMPLATE_PATH = "ipab/templates";

   export const swarmRootType: BundleType = {
     contentType: "application/json",
     schema: {
       type: "object",
       required: [
         "v",
         "configUrl",
         "appPath",
         "bindingPath",
         "skillPath",
         "templatePath",
       ],
       properties: {
         v: { const: 8 },
         configUrl: { type: "string", minLength: 1 },
         appPath: { type: "string", minLength: 1, maxLength: 196 },
         bindingPath: { type: "string", minLength: 1, maxLength: 196 },
         skillPath: { type: "string", minLength: 1, maxLength: 196 },
         templatePath: { type: "string", minLength: 1, maxLength: 196 },
       },
       additionalProperties: false,
     },
   };
   ```
2. **完整保留 `legacyV7SwarmRootType` / `legacyV7SwarmRootSchema`**（确保既有
   `v: 7` Schema CID 100% 不变）：
   ```ts
   export const legacyV7SwarmRootType: BundleType = {
     contentType: "application/json",
     schema: {
       type: "object",
       required: [
         "v",
         "configUrl",
         "templatePath",
         "registryPath",
         "skillPath",
       ],
       properties: {
         v: { const: 7 },
         configUrl: { type: "string", minLength: 1 },
         templatePath: { type: "string", minLength: 1, maxLength: 196 },
         registryPath: { type: "string", minLength: 1, maxLength: 196 },
         skillPath: { type: "string", minLength: 1, maxLength: 196 },
       },
       additionalProperties: false,
     },
   };
   ```
   在 `packages/bundle/src/swarm-state.ts` 同步导出：
   - `export const swarmRootSchema = await encodeSchema(swarmRootType);`（`v: 8`）
   - `export const legacyV7SwarmRootSchema = await encodeSchema(legacyV7SwarmRootType);`（原
     `v: 7` CID）
3. **联合类型与解析函数**：
   ```ts
   export interface SwarmRootStateV8 {
     v: 8;
     configUrl: string;
     appPath: string;
     bindingPath: string;
     skillPath: string;
     templatePath: string;
   }
   export interface LegacyV7SwarmRootState {
     v: 7;
     configUrl: string;
     templatePath: string;
     registryPath: string;
     skillPath: string;
   }
   export type SwarmRootState = SwarmRootStateV8 | LegacyV7SwarmRootState;

   export interface ResolvedSwarmRootPaths {
     rootVersion: 7 | 8;
     appPath: string;
     bindingPath: string;
     /** 向后兼容别名，恒等于 bindingPath */
     registryPath: string;
     skillPath: string;
     templatePath: string;
   }
   ```
   - `parseSwarmRootState(value: unknown): SwarmRootState`：
     - 当 `data.v === 8` 时，严格校验排序后键集为
       `appPath,bindingPath,configUrl,skillPath,templatePath,v`，逐个经由
       `swarmStatePath(p, 196)` 与 `swarmStateConfigUrl(configUrl)` 校验，返回
       `SwarmRootStateV8`；
     - 当 `data.v === 7` 时，严格校验排序后键集为
       `configUrl,registryPath,skillPath,templatePath,v`，返回
       `LegacyV7SwarmRootState`；
     - 其余版本或多余/缺失字段一律抛错。
   - `resolveSwarmRootPaths(state: SwarmRootState): ResolvedSwarmRootPaths`：
     - `v: 8` ->
       `{ rootVersion: 8, appPath: state.appPath, bindingPath: state.bindingPath, registryPath: state.bindingPath, skillPath: state.skillPath, templatePath: state.templatePath }`；
     - `v: 7` ->
       `{ rootVersion: 7, appPath: DEFAULT_SWARM_APP_PATH, bindingPath: state.registryPath, registryPath: state.registryPath, skillPath: state.skillPath, templatePath: state.templatePath }`。

### 1.2 CLI `SwarmMeta` 与 UnixFS Root 兼容层

涉及文件：`apps/cli/src/swarm-meta.ts`、`apps/cli/src/swarm.ts`、`apps/cli/src/swarm-fs-core.ts`。

1. **`isSwarmRootSchema(cid: string)`**：
   - 同时认可 `swarmRootSchema.cid.toString()`（`v: 8`）与
     `legacyV7SwarmRootSchema.cid.toString()`（`v: 7`）。
2. **`SwarmMeta` 接口归一化**：
   ```ts
   export interface SwarmMeta {
     appPath: string;
     bindingPath: string;
     /** 兼容别名，始终与 bindingPath 相同 */
     registryPath: string;
     templatePath: string;
     skillPath?: string;
     rootVersion?: 7 | 8;
   }
   ```
   - `parseSwarmMeta(value)` 接受 `v: 8` 形态（含 `appPath` +
     `bindingPath`）以及存量形态（含 `registryPath`、无
     `appPath`），归一化后始终填充 `appPath`（缺失回退 `"ipab/apps"`）并保持
     `bindingPath === registryPath`。
   - `Snapshot.stateBundle.unixfsRoot` 的 `version` 扩展为
     `7 | 8`；`isV7Snapshot(snapshot)`（保留函数名兼容现有调用，或新增
     `isUnixfsRootSnapshot` 并将 `isV7Snapshot` 作为别名）判断
     `version === 7 || version === 8`，保证
     `v7RootSkipFiles`、`listSubtreeNames`、`resolveSnapshotName`、`indexV7UnixfsSwarm`
     无缝支持 `v: 7` 与 `v: 8`。
3. **初始化行为**：
   - Local Swarm（`apps/cli/src/swarm.ts`）与
     `@ipab/hub`（`apps/hub/src/server.ts` `initHub`）初始化时均写入 `v: 8`
     `SwarmRootState`：`appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`、`skillPath: "ipab/skills"`、`templatePath: "ipab/templates"`。
   - 存量 `v: 7` Swarm 读到 `v: 7` Root State 时**绝不改写 Root
     Bundle**：绑定继续读写其声明的 `registryPath`（如
     `ipab/registry`），App 目录读写自动使用回退路径 `ipab/apps`。

### 1.3 `swarm_meta` / `swarm status` 与 Hub Root 读取修复

代码核查发现的关键细节：`apps/hub/src/server.ts` 将 `SwarmRootState` 写入 Hub
`fsRootCid` 的 `entry.json`，但 `apps/cli/src/daemon-hub.ts` 的 `status()`
此前仅尝试读取 `.ipab/meta`，导致新建 Hub 上 `statusResult.meta` 为 `null` 且
`resolveRegistryPath()` 总是硬回退到 `"ipab/registry"`。升级 `v: 8`
后若不修正，Hub 绑定会错写进 `ipab/registry` 而非 `ipab/bindings`。

- **修正契约**：
  - `daemon-hub.ts` 新增 `readHubSwarmMeta(entry, clientOrOffline)`：
    - 在线时优先读取
      `entry.json`（`client.catTarget({ path: "entry.json" })`）并经由
      `parseSwarmRootState` -> `resolveSwarmRootPaths` 提取四目录；仅当
      `entry.json` 缺失或非 SwarmRootState 时才回退读取 `.ipab/meta`；
    - 离线时从 `offline.store` 中通过
      `openBundle(offline.fsRootCid, { shallow: true })` 读取 `entry.json`
      并按同一逻辑解析。
  - `swarm_meta` 与 `swarm status`（Local 与 Hub 一致）在 `meta`
    对象中同时输出：
    `appPath`、`bindingPath`、`registryPath`（兼容别名，等于
    `bindingPath`）、`skillPath`、`templatePath`、`rootVersion`（`7 | 8`）。

---

## Q2 / `ipab/apps/<name>` 存储语义

### 2.1 存储形态：直连 App Bundle CID（Direct Reference，非 Artifact 版本链）

结论：**`ipab/apps/<name>` 直接指向合法的 `node-app.v1` App Bundle CID**（与
`ipab/bindings/<schemaCid>`、`ipab/skills/global/<name>`、`ipab/skills/types/<schemaCid>`
保持一致，不包裹 `Artifact`）。

依据：

1. `node-app.v1` App Bundle 自身在 `app.json` 中已包含 SemVer `version` 及可选
   `source.cid`，且 UnixFS Head 历史已保留每次发布快照；
2. `ipab/bindings/<schemaCid>` 强约束直连 `node-app.v1` App Bundle
   CID（`setBinding` / `editSwarmAssociation` 拒绝 Artifact）；直连存储使得
   `ipab binding set <schema> <appName>`、`app_associate` 与
   `ipab open --app <appName>` 可直接复用 `ipab/apps/<name>`
   的目标 CID，零解包歧义；
3. 目录聚合器可直接 `openBundle(CID.parse(appCid))`
   静态读取元数据，无需区分 Artifact 外壳。

### 2.2 命名规范与引用解析优先级

1. **`appName(raw: string): string` 校验规则**：
   - 仅允许单段安全标识符：`^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$`（长度 1..64，禁止
     `/`、`:`、`..`、首尾非字母数字、空白与控制字符）；
   - 禁止传入合法 CIDv1 字符串（`tryParseCid(raw) !== null`）或 `builtin://` /
     `ipab://` URI，防止与 CID / URI 混淆；
   - 最终拼接路径 `${meta.appPath}/${name}` 再经 `formalName(...)` 校验（总长 ≤
     256）。
2. **当命令／工具接受 `<APP>` / `appRef`（如
   `app inspect`、`binding set`、`app_associate`）时的确定性解析顺序**：
   1. `builtin://...` -> 内建 App 解析；
   2. `ipab://...` -> Swarm 名称路径解析；
   3. `tryParseCid(ref)` 命中 -> 精确 CIDv1；
   4. （仅 CLI 本地输入）本地文件系统路径存在（文件／目录／`.car`）-> 本地 Bundle 快照导入；
   5. 满足 `appName(ref)` 格式 -> 在目标 Swarm 的 `${meta.appPath}/${ref}`
      查找已登记 App CID；找不到则报
      `HostError(..., 1, "NOT_FOUND", "validation")`。

### 2.3 `node-app.v1` 合法性校验与写入／CAS 语义

1. **写入前强校验（Local 与 Hub 一致）**：
   - 调用 `openBundle(CID.parse(appCid), ...)` 验证：
     - `bundle.schemaKey === appSchemaCid.toString()`（即
       `bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`）；
     - `bundle.validation.status === "validated"`；
     - `app.json` 可通过 `appDescription(...)` 解析；
   - 校验失败抛出
     `HostError("App entries must directly reference a validated node-app.v1 App Bundle CID.", 2, "INVALID_APP_BUNDLE", "validation")`。
2. **幂等、`--replace` 与 `--expect`（CAS）语义**：
   - `--replace` 与 `--expect` 互斥，同时传入返回 `VALIDATION_ERROR`（exitCode
     2）；
   - 读取当前 `${meta.appPath}/${name}` 的 `existingCid`（不存在为 `null`）：
     - 若传入 `expect`：必须 `existingCid === expect`，否则返回 `EDIT_CONFLICT`
       / `PATH_CONFLICT`（exitCode 3）；
     - 若未传 `expect` 且 `existingCid === targetCid`：幂等 no-op，返回
       `updated: false`；
     - 若未传 `expect`、`existingCid !== null` 且
       `replace !== true`：拒绝覆盖，抛出
       `HostError('App "<name>" already exists with a different CID; pass --replace to overwrite.', 3, "EDIT_CONFLICT", "publication")`；
     - 写入时底层统一携带 CAS 基线 `expect: existingCid`（Hub 走 `fsSet` +
       `expect`，Local 走 `commitSwarmPaths` 原子提交），确保并发写入冲突可见。

### 2.4 `app_rm` / `ipab app rm <NAME>` 与默认绑定引用提示

- 仅删除 `${meta.appPath}/${name}`（支持可选 `--expect OLD_CID`
  CAS 保护），**绝不静默删除** `${meta.bindingPath}/*` 中的任何默认绑定；
- 删除前（或同快照内）扫描 `${meta.bindingPath}/*`，收集所有
  `binding.appCid === removedCid` 的 `schemaCid` 列表（排序去重）记为
  `referencedByBindings: string[]`；
- 当 `referencedByBindings.length > 0` 时，返回：
  ```ts
  warning: `App CID ${removedCid} is still referenced by ${referencedByBindings.length} default binding(s): ${referencedByBindings.join(", ")}. Update or remove them explicitly with "ipab binding set" / "ipab binding rm".`;
  ```
  否则 `warning: null`。

---

## Q3 / Daemon 层统一只读 N:M 目录聚合器

新增模块：`apps/cli/src/swarm-directory.ts`，作为 MCP 与 CLI（涵盖 Local
Swarm 与 Hub Swarm）的唯一只读事实源。

### 3.1 数据源与聚合流程

对目标 Swarm 在同一快照视图（Local 为 `header.head.root`，Hub 为
`statusResult.fsRootCid`）下采集四类只读输入：

1. **Swarm 路径元数据**：`{ appPath, bindingPath, skillPath, templatePath, rootVersion }`；
2. **`appPath/*` 目录项** ->
   `appEntries: Map<appName, appCid>`（目录不存在视为空）；
3. **`bindingPath/*` 目录项** ->
   `bindings: Map<schemaCid, appCid>`（仅保留合法 canonical
   `schemaCid`，目录不存在视为空）；
4. **`skillPath/types/*` 目录项** ->
   `typeSkills: Map<schemaCid, TypeSkillSummary>`（目录不存在视为空；单条 Skill 解码失败不阻断整体）。

接着对去重后的全部
`appCid`（`new Set([...appEntries.values(), ...bindings.values()])`）执行**纯静态解码**：

- 读取 `.bundle.yaml`（`manifest.title`、`manifest.description`）；
- 读取
  `app.json`（`appDescription`：`name`、`version`、`description`、`author`、`license`、`icon`、`i18n`、`source`）；
- 若存在 `resources/supported-schemas.car`，通过扩展后的
  `readSupportedSchemaBlocks(stream, signal)`（见
  `apps/cli/src/supported-schemas.ts` 新增导出，保留既有 `readSupportedSchemas`
  返回 `ReadonlySet<string>`）提取
  `Map<schemaCid, BundleType>`，从而无损获得每个支持类型的 `contentType` 与 JSON
  Schema `title` / `description`；
- 读取可选 `resources/ipab-discovery.v1.json`（见 Q4）与
  `resources/ipab-capabilities.v1.json`（`readCapabilityDeclaration`）。

### 3.2 `registry-only` 归并、多名称指向同 CID 去重与来源标识

1. **多 `ipab/apps/<name>` 指向同一 `appCid` 的去重规则**：
   - 在 App 视角（`app_list`）与候选集（`candidateApps`）中以 **`appCid`
     作为唯一去重键**，避免同一 App Bundle 在 N:M 关系中重复计数；
   - 收集指向同一 `appCid` 的全部名称按字典序升序排为 `appNames: string[]`；
   - `appName: string | null` 取主名称
     `appNames[0] ?? null`（既满足需求规格的单值 `appName`，又通过 `appNames`
     无损保留所有别名）。
2. **`source` 来源枚举**：
   - `"both"`：同时存在于 `appPath/*` 且被至少一条 `bindingPath/*` 引用；
   - `"apps"`：仅存在于 `appPath/*`（未被设为任何类型的默认绑定）；
   - `"registry-only"`：未在 `appPath/*` 登记，仅被存量 `bindingPath/*`（或
     `v: 7` `registryPath/*`）引用（此时 `appName: null, appNames: []`）。
3. **可读显示名优先级（`name` 字段）**：
   - `app.json` 的 `name`（或 `.bundle.yaml` 的 `title`） -> `appName` ->
     `cid`（离线／缺块时自然回退至 `appName` 或裸 `cid`，兼容旧版 `app_list`）。
4. **Binding 视角（主键：`schemaCid`）的 N:M 构造**：
   - 全集 `allSchemaCids` = `bindings.keys()` ∪ 所有已解码 App（含 `appPath/*`
     与 `registry-only`）在 `resources/supported-schemas.car` 中声明的
     `schemaCid`；
   - `defaultApp`：若 `bindings.has(schemaCid)`，指向对应
     `AppCompactSummary`，否则 `null`；
   - `candidateApps`：包含所有在 `appPath/*` 中声明支持该 `schemaCid` 的 App（按
     `appCid` 去重），若 `defaultApp` 存在且未在前述集合中（例如 `registry-only`
     App 或未在 `supported-schemas.car`
     声明该 schema 的默认绑定 App），一并纳入并标注
     `isDefault: true`、`declaredSupport: boolean`，确保调用方遍历
     `candidateApps` 即可见到全部可用 App；
   - `schema` 元数据来源优先级：优先取 `defaultApp` 的 `supported-schemas.car`
     解码结果，其次取按 `appCid` 排序首个包含该 `schemaCid`
     的候选 App 解码结果；若均不可用（如 `defaultApp`
     缺块且无候选 App），尝试从本地 `store` 直接解码 `schemaCid`
     块（`decodeSchema`），仍失败则 `metadataAvailable: false`。

### 3.3 核心 TypeScript 类型定义

```ts
export type AppDiscoveryMode = "viewer" | "editor" | "tool";
export type AppDiscoveryCapability =
  "read" | "edit" | "create" | "export" | "collaborate";

export interface AppStaticDiscovery {
  readonly version: 1;
  readonly mode: AppDiscoveryMode | null;
  readonly capabilities: readonly AppDiscoveryCapability[];
  readonly tags: readonly string[];
  readonly summary: string | null;
}

export interface SchemaSummary {
  readonly schemaCid: string;
  readonly contentType: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly metadataAvailable: boolean;
}

export interface TypeSkillSummary {
  readonly cid: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly metadataAvailable: boolean;
}

export interface AppCompactSummary {
  readonly cid: string;
  readonly name: string;
  readonly appName: string | null;
  readonly appNames: readonly string[];
  readonly title: string | null;
  readonly description: string | null;
  readonly version: string | null;
  readonly source: "apps" | "registry-only" | "both";
  readonly discovery: AppStaticDiscovery | null;
  readonly discoveryStatus: "declared" | "missing" | "invalid";
  readonly isDefault?: boolean;
  readonly declaredSupport?: boolean;
  readonly metadataAvailable: boolean;
  readonly degradedReason?: string | null;
}

export interface AppSupportedTypeSummary extends SchemaSummary {
  readonly isDefault: boolean;
  readonly skill: TypeSkillSummary | null;
}

export interface AppDirectoryEntry extends AppCompactSummary {
  /** 向后兼容既有 app_list：包含支持类型与已绑定类型的去重 schemaCid 列表 */
  readonly supportedSchemas: readonly string[];
  /** 向后兼容既有 app_list：当前默认绑定到此 App 的 Association 列表 */
  readonly associations: readonly Association[];
  readonly defaultForSchemas: readonly string[];
  readonly supportedTypes: readonly AppSupportedTypeSummary[];
}

export interface BindingDirectoryEntry {
  readonly schemaCid: string;
  /** 向后兼容既有 binding list：已绑定时为默认 App CID，未绑定时为 null */
  readonly appCid: string | null;
  readonly contentType: string | null;
  readonly schemaTitle: string | null;
  readonly schemaDescription: string | null;
  readonly schema: SchemaSummary;
  readonly defaultApp: AppCompactSummary | null;
  readonly candidateApps: readonly AppCompactSummary[];
  readonly skill: TypeSkillSummary | null;
  readonly metadataAvailable: boolean;
  readonly degradedReason?: string | null;
}

export interface AppInspectResult {
  readonly swarm: string;
  readonly alias: string | null;
  readonly app: AppDirectoryEntry & {
    readonly path: string | null;
    readonly author: { readonly name: string; readonly email?: string } | null;
    readonly license: string | null;
    readonly icon: string | null;
    readonly i18n: Record<
      string,
      { readonly name?: string; readonly description?: string }
    > | null;
    readonly sourceCid: string | null;
    readonly embedCapability: "declared" | "missing" | "invalid";
  };
}

export interface BindingInspectResult {
  readonly swarm: string;
  readonly alias: string | null;
  readonly target: string | null;
  readonly schemaCid: string;
  readonly contentType: string | null;
  readonly schemaTitle: string | null;
  readonly schemaDescription: string | null;
  /** 渐进披露核心：完整解码后的 BundleType（含完整 JSON schema） */
  readonly bundleType: BundleType | null;
  readonly defaultApp: AppCompactSummary | null;
  readonly candidateApps: readonly AppCompactSummary[];
  readonly skill: (TypeSkillSummary & { readonly getHint: string }) | null;
  readonly builtinDefault: boolean;
  readonly metadataAvailable: boolean;
  readonly degradedReason?: string | null;
}
```

---

## Q4 / App 静态协作元数据载体（保持 `node-app.v1` 100% 兼容）

### 4.1 Sidecar 载体设计（复用 `app-capabilities.ts` 模式）

参考现有
`apps/cli/src/app-capabilities.ts`（`resources/ipab-capabilities.v1.json`），新增模块
`apps/cli/src/app-discovery.ts`，在 App Bundle 内使用独立可选资源文件：

- **资源路径**：`resources/ipab-discovery.v1.json`
- **`node-app.v1` 零改动**：`appSchema` 与 canonical CID
  `bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`
  保持 100% 不变，`app.json` 继续保持 `additionalProperties: false`。

### 4.2 Authoring（`ipab.yaml`）与构建校验

1. 在 `apps/cli/src/app-authoring.ts` 的 `ipab.yaml` 允许顶层键集合中新增可选
   `"discovery"`（与 `"capabilities"` 并列）：
   ```yaml
   discovery:
     mode: editor # "viewer" | "editor" | "tool"
     capabilities: [read, edit, collaborate]
     tags: [markdown, notes, team]
     summary: Collaborative Markdown editor with live preview
   ```
2. `buildDiscoveryDeclaration(value: unknown): string | undefined`：
   - `value === undefined` 返回 `undefined`（不生成文件）；
   - 严格校验对象仅允许
     `mode`、`capabilities`、`tags`、`summary`（`additionalProperties: false`）；
   - `mode`：可选，枚举 `"viewer" | "editor" | "tool"`；
   - `capabilities`：可选数组，元素限定
     `["read", "edit", "create", "export", "collaborate"]`，去重并按固定字典序规范化；
   - `tags`：可选数组，最多 16 项，每项为
     `^[a-z0-9][a-z0-9._-]{0,31}$`（1..32 字符），去重排序；
   - `summary`：可选非空字符串，去首尾空白后 ≤ 280 字符；
   - 序列化为确定性 JSON（带 `version: 1` 及尾换行），写入
     `resources/ipab-discovery.v1.json`；
   - 在 `buildApp()` 中禁止 `config.resources` 与 `ipab-discovery.v1.json`
     冲突（与 `capabilityResource` 冲突检查一致）。

### 4.3 静态读取与降级契约

`readDiscoveryDeclaration(bundle, signal)`：

- 文件不存在且无同名目录前缀 -> `{ status: "missing", discovery: null }`；
- 读取字节上限 **8 KiB**（防恶意超大文件）；超限、非法 UTF-8/JSON、非
  `version: 1`、未知字段或类型不符 -> `{ status: "invalid", discovery: null }`；
- 合法 -> `{ status: "declared", discovery: AppStaticDiscovery }`。
- **兼容性**：未携带该文件的存量 App 返回
  `discoveryStatus: "missing", discovery: null`，**不会**拉低
  `metadataAvailable`；文件损坏返回
  `discoveryStatus: "invalid", discovery: null`，不阻断发现列表。

---

## Q5 / Daemon HTTP API、MCP 与 CLI 对称契约及向后兼容边界

### 5.1 Daemon HTTP API（`daemon-api.ts` / `daemon-client.ts`）

所有新接口均通过 `resolveTargetSwarm()` 统一支持 **Local Swarm 与 Hub Swarm**：

| 方法与路径                                          | 请求体                                              | 响应体                                                                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/swarms/apps/list`                         | `{ swarm, query?, refresh? }`                       | `{ swarm, alias, appPath, bindingPath, apps: AppDirectoryEntry[] }`                                                                                                         |
| `POST /v1/swarms/apps/inspect`                      | `{ swarm, app, refresh? }`                          | `AppInspectResult`                                                                                                                                                          |
| `POST /v1/swarms/apps/set`                          | `{ swarm, name, source?, cid?, replace?, expect? }` | `{ swarm, name, path, cid, updated, app: AppCompactSummary }`                                                                                                               |
| `POST /v1/swarms/apps/rm`                           | `{ swarm, name, expect? }`                          | `{ swarm, name, path, removedCid, referencedByBindings, warning }`                                                                                                          |
| `POST /v1/swarms/bindings/list`                     | `{ swarm, query?, onlyBound?, refresh? }`           | `{ swarm, alias, bindingPath, appPath, items: BindingDirectoryEntry[] }`                                                                                                    |
| `POST /v1/swarms/bindings/inspect`                  | `{ swarm, schemaCid?, target?, refresh? }`          | `BindingInspectResult`                                                                                                                                                      |
| `POST /v1/swarms/bindings/resolve`（增强）          | `{ targetOrSchema, swarm?, refresh? }`              | 保留 `{ target, schemaCid, appCid, source, builtinDefault }`，增量补充 `{ appName, appTitle, appDescription, schema, defaultApp, candidateApps, skill, metadataAvailable }` |
| `POST /v1/swarms/fs/set`（`kind: "register"` 增强） | 既有参数不变                                        | `resolveBindingAppCid()` 新增支持按 `ipab/apps/<name>` 解析 `app`                                                                                                           |

### 5.2 MCP Tools（`daemon-mcp.ts` + `daemon-api.ts` MCP Backend）

> 关键修复：此前 MCP `appList` / `appResolve` 仅调用 `swarmRegistrations` /
> `swarmAssociation`（仅限 Local Swarm）。本次统一通过 `resolveTargetSwarm`
> 路由至统一聚合器，**Local Swarm 与 Hub Swarm 100% 行为对称**。

| 工具名            | 变更 | `inputSchema`（`additionalProperties: false`）                                                                              | 输出与向后兼容要点                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ---- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app_list`        | 增强 | `{ swarm?: string, query?: string }`                                                                                        | 保留 `swarm`、`apps[].name`、`apps[].cid`、`apps[].supportedSchemas`、`apps[].associations`；新增 `appPath`、`bindingPath`、`apps[].appName`、`apps[].appNames`、`apps[].source`、`apps[].title`、`apps[].description`、`apps[].version`、`apps[].discovery`、`apps[].discoveryStatus`、`apps[].defaultForSchemas`、`apps[].supportedTypes`、`apps[].metadataAvailable` |
| `app_inspect`     | 新增 | `{ app: string, swarm?: string }`（`required: ["app"]`）                                                                    | 返回 `AppInspectResult`（`app` 接受 `ipab/apps/<name>` 名称、`ipab://` URI 或 `appCid`）                                                                                                                                                                                                                                                                                |
| `app_set`         | 新增 | `{ name: string, appRef: string, swarm?: string, replace?: boolean, expectCid?: string }`（`required: ["name", "appRef"]`） | 校验 `node-app.v1` 后写入 `${appPath}/${name}`，返回 `{ swarm, name, path, cid, updated, app }`                                                                                                                                                                                                                                                                         |
| `app_rm`          | 新增 | `{ name: string, swarm?: string, expectCid?: string }`（`required: ["name"]`）                                              | 删除 `${appPath}/${name}`，返回 `{ swarm, name, path, removedCid, referencedByBindings, warning }`                                                                                                                                                                                                                                                                      |
| `binding_list`    | 新增 | `{ swarm?: string, query?: string, onlyBound?: boolean }`（`onlyBound` 默认 `false`）                                       | 返回 `{ swarm, alias, bindingPath, appPath, items: BindingDirectoryEntry[] }`（不内联完整 `schema` 与 `SKILL.md` 正文）                                                                                                                                                                                                                                                 |
| `binding_inspect` | 新增 | `{ schemaCid?: string, target?: string, swarm?: string }`（`schemaCid` / `target` 二选一必填）                              | 返回 `BindingInspectResult`（含完整解码 `bundleType`、`defaultApp`、`candidateApps`、`skill`）                                                                                                                                                                                                                                                                          |
| `app_resolve`     | 增强 | `{ target?: string, schemaCid?: string, swarm?: string }`（不变）                                                           | 保留 `target`、`schemaCid`、`appCid`、`appName`、`source`；`appName` 优先可读标题/名称，增量补充 `appTitle`、`appDescription`、`schema`、`defaultApp`、`candidateApps`、`skill`、`builtinDefault`、`metadataAvailable`                                                                                                                                                  |
| `app_associate`   | 增强 | `{ action: "set" \| "remove", schemaCid: string, appRef?: string, swarm?: string }`（不变）                                 | `appRef` 支持传入已登记在 `ipab/apps/<name>` 的 App 名称，返回保留 `{ schemaCid, appCid?, updated: true }`                                                                                                                                                                                                                                                              |

所有只读工具（`app_list`、`app_inspect`、`binding_list`、`binding_inspect`、`app_resolve`）标记
`annotations: { readOnlyHint: true }`。

### 5.3 CLI 子命令与向后兼容（`cli-spec.ts` / `cli.ts`）

#### A. 新增 L4 命令组 `ipab app`

| 子命令                                | 参数与选项                                       | 退出码与输出                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab app list`                       | `[-q, --query TEXT] [--refresh \| --no-refresh]` | 表格列：`NAME`、`TITLE`、`MODE`、`TYPES (DEFAULT)`、`SOURCE`、`CID`（短 CID）；`--json` 与 `POST /v1/swarms/apps/list` 同构                                                       |
| `ipab app inspect <APP>`              | `[--refresh \| --no-refresh]`                    | `<APP>` 支持 App 名称、CID、`ipab://` URI、本地路径/CAR；人类输出展示标题、版本、描述、静态模式/能力/标签、路径、完整支持类型表（含默认绑定标记）；`--json` 为 `AppInspectResult` |
| `ipab app set <NAME> <SOURCE_OR_CID>` | `[--replace] [--expect OLD_CID]`                 | 校验 `node-app.v1` 并登记到 `${appPath}/${NAME}`；冲突退出码 `3`，校验失败 `2`                                                                                                    |
| `ipab app rm <NAME>`                  | `[--expect OLD_CID]`                             | 移除 `${appPath}/${NAME}`；若 `referencedByBindings` 非空，在人类输出中打印明确 `Warning:` 提示                                                                                   |

#### B. 增强 L4 命令组 `ipab binding`

| 子命令                                    | 变更与参数                                                          | 向后兼容边界                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab binding list`                       | 新增 `[-q, --query TEXT]`、`[--all]`、`[--refresh \| --no-refresh]` | 默认 `onlyBound: true`（保持既有只列已绑定类型的习惯），加 `--all` 时 `onlyBound: false`；**`--json` 保持 `{ swarms: [{ configUrl, items: [...] }] }` 外壳**，且每条保留既有 `schemaCid`、`appCid`（未绑定为 `null`）字段，增量补充 `schema`、`defaultApp`、`candidateApps`、`skill`、`metadataAvailable`；人类表格列：`TYPE / SCHEMA`、`DEFAULT APP`、`CANDIDATES`、`SKILL` |
| `ipab binding resolve <TARGET_OR_SCHEMA>` | 保持参数与退出码不变                                                | 人类输出与 `--json` 保留既有 `target`/`schemaCid`/`appCid`/`source`/`builtinDefault`，增量展示 `defaultApp`、`schema`、`candidateApps`、`skill`                                                                                                                                                                                                                              |
| `ipab binding inspect <TARGET_OR_SCHEMA>` | 新增，`[--refresh \| --no-refresh]`                                 | 支持 `builtin://schema/<name>`、精确 `schemaCid`、Bundle CID / `ipab://` URI / 本地路径；人类输出展示类型元数据、完整 JSON Schema、默认绑定、备选 App 列表及 Type Skill 摘要；`--json` 为 `BindingInspectResult`                                                                                                                                                             |
| `ipab binding set <SCHEMA> <APP>`         | `<APP>` 增强支持 `ipab/apps/<NAME>` 名称                            | 保持既有 `--swarm` 多 Swarm 批量绑定、`--replace` 与 `--json` 输出结构不变                                                                                                                                                                                                                                                                                                   |

---

## Q6 / 渐进披露边界与离线／缺块降级语义

### 6.1 渐进披露载荷边界

| 维度            | 列表级（`app_list` / `binding_list`）                                                                                              | 详查级（`app_inspect` / `binding_inspect`）                                                                      |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **JSON Schema** | **禁止内联**；仅透出 `schemaCid`、`contentType`、`title`、`description`（超 240 字符截断并追加 `…`）                               | `binding_inspect` 返回完整解码的 `bundleType: { contentType, schema }`                                           |
| **Type Skill**  | 仅透出 `{ cid, name, description, path }`（不读取/不内联 `SKILL.md` 正文）                                                         | 同左 + `getHint`（引导按需调用 `skill_get` / `ipab skill show` 获取完整指导正文）                                |
| **App 详情**    | 仅透出 `cid`、`name`、`appName`、`title`、`description`（超 240 字符截断）、`version`、`discovery` 摘要、`supportedTypes` 紧凑列表 | `app_inspect` 额外返回 `author`、`license`、`icon`、`i18n`、`sourceCid`、`embedCapability`、未截断 `description` |

### 6.2 离线、缺块与残缺元数据降级矩阵

聚合器对每个 `appCid`、每个 `schemaCid`、每条 `typeSkill` 使用独立 `try/catch`
隔离，**单条异常绝不阻断整个目录查询**：

| 故障／残缺场景                                | `metadataAvailable`                                             | `degradedReason`                                              | 展示与字段回退                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 离线或 App Bundle 块未缓存                    | `false`                                                         | `"BLOCKS_UNAVAILABLE"`                                        | 条目保留；`title: null`、`name: appName ?? cid`、`supportedTypes: []`、`discovery: null`        |
| App 块存在但非合法 `node-app.v1`              | `false`                                                         | `"INVALID_APP_BUNDLE"`                                        | 条目保留；`name: appName ?? cid`、`supportedTypes: []`                                          |
| `resources/supported-schemas.car` 缺失或损坏  | 缺失：`true`；损坏：`false`                                     | 缺失：`null`；损坏：`SUPPORTED_SCHEMAS_UNREADABLE`            | `supportedTypes` 仅包含已绑定项（或空数组），App 标题与描述正常显示                             |
| `resources/ipab-discovery.v1.json` 缺失或损坏 | **`true`**（不影响 App 主体可用性）                             | `null`（通过 `discoveryStatus: "missing" \| "invalid"` 区分） | `discovery: null`                                                                               |
| JSON Schema 无 `title` / `description`        | **`true`**（合法无标题 Schema）                                 | `null`                                                        | `schemaTitle: null`、`schemaDescription: null`；人类表格回退展示 `contentType` + 短 `schemaCid` |
| 无 `skillPath/types/<schemaCid>` 关联         | **`true`**                                                      | `null`                                                        | `skill: null`                                                                                   |
| `skillPath/types/<schemaCid>` 缺块或损坏      | Skill 条目本身 `metadataAvailable: false`；Binding 主体不受影响 | Skill 侧回退 `name: cid, description: ""`                     | 不抛错、不隐藏该类型                                                                            |

### 6.3 纯静态与零子进程红线

- `apps/cli/src/swarm-directory.ts` 与 `apps/cli/src/app-discovery.ts`
  **严格禁止**引入
  `node:child_process`、`session-registry.ts`、`explorer-host.ts`
  或任何 App 运行时启动模块；
- 所有发现接口（`app_list`、`app_inspect`、`binding_list`、`binding_inspect`、`app_resolve`）仅执行只读存储读取与静态解码，零网络写操作、零子进程派生、零本地状态修改。

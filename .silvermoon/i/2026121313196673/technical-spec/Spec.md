# 核心设计：US-01 在选定 Swarm 中找到内容

> **Idea ID**：`2026121313196673`
>
> **配套补充设计**：[Supplemental.md](./Supplemental.md)

## 用户关注的问题（调研结果）

### 问题 1：成熟 File Explorer 与 Command Palette / Spotlight 方案调研与适配评估

#### 1.1 现有 System Console 构建与运行约束核查

经核对 `pnpm-workspace.yaml`、`bundles/system-console/package.json` 与
`bundles/system-console/scripts/ipab-prebuild.mjs`：

- **运行时与依赖规范**：工作区统一使用
  `react: 19.3.1`、`react-dom: 19.3.1`、`typescript: 6.0.3`，并启用
  `strictPeerDependencies: true` 与 `minimumReleaseAge` 策略；工作区 `catalog`
  已内置 `radix-ui: 1.8.2` 与 `lucide-react: 1.88.0`（已在 `bundles/hub-ui`
  中验证可用）。
- **离线单文件 CAR 打包**：`bundles/system-console` 通过 `esbuild` 将
  `src/web/mcp-view.tsx` 打包为浏览器 IIFE，并内联 `src/web/style.css`
  生成单文件 `resources/mcp/console.html`，再装配进 `dist/app.car`（并由
  `@ipab/cli` 打包为内置
  `app.system-console.car`）。无外部 CDN、无独立静态字体或远程 CSS。
- **双入口统一架构**：Web UI 与 MCP Apps 嵌入式视口渲染同一份
  `console.html`，均通过
  `@ipab/mcp-apps-sdk/view`（`connectMcpAppView`）调用 MCP 工具（`console_*`），经
  `ConsoleClientPort` → `context.systemConsole` → `SystemConsoleHost`
  访问宿主机能力；受限 iframe 与窄屏（`<= 760px`）均须无损可用。

#### 1.2 候选方案对比

##### A. Command Palette / Spotlight 候选

| 方案                                   | 版本与 React 19 兼容                                                          | 体积与依赖                                                               | 适配度与取舍                                                                                                                                                                                                                                                       |
| -------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`cmdk`**                             | `1.1.1`（发布于 2025-03，满足 `minimumReleaseAge`），peer 声明 `^18 \|\| ^19` | ~17.1 kB min+gzip（上限），tree-shakeable，依赖 `@radix-ui/react-dialog` | **推荐**。原生提供 WAI-ARIA `combobox` + `listbox` + `Dialog`、键盘 `↑`/`↓`/`Enter`/`Esc` 焦点管理与 `aria-activedescendant`；通过 `shouldFilter={false}` 关闭客户端过滤，由宿主 `console_fs_search` 负责全 Swarm 排序、元数据匹配与截断语义，避免前后端语义冲突。 |
| `radix-ui` `Dialog` + 自研列表键盘控制 | `1.8.2`（已在工作区 `catalog` 中）                                            | 复用已有目录依赖，增量极小                                               | **备选降级方案**。若实施期遇到 `cmdk` 与 `radix-ui@1.8.2` 重复引入 Dialog 原语或 peer 冲突，可直接用 `radix-ui` `Dialog` 承接模态焦点陷阱与 `Esc` 关闭，配合小型 `useRovingIndex` 钩子实现 ARIA `combobox`/`listbox`。                                             |

##### B. File Explorer 候选

| 方案                                                                                               | 版本与 React 19 兼容                                                    | 依赖与运行成本                                                                                               | 适配度与取舍                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chonky`（及 fork `@samuelncui/chonky`）                                                           | 上游 `2.3.2` 已 5 年未维护（React 16/17）；fork `0.3.10` 仍处早期 `0.x` | 重度绑定桌面多选/拖拽/网格/工具栏模型与样式体系                                                              | **不采用**。与 US-01 轻量只读、单层按需浏览及自定义明暗主题变量冲突，引入大量非目标交互与体积负担。                                                                                                                                                                      |
| `react-arborist`                                                                                   | `4.0.1`（React 18+）                                                    | 强制要求 `react-dnd` 与 `react-dnd-html5-backend`（`^16`）作为 peer 依赖，注册全局 `HTML5Backend` 单例       | **不采用**。以全量展开树和拖拽为核心抽象，与单层按需列举（AC-02）不匹配，且全局 DnD 单例在受限 MCP Apps iframe 与多视口场景下存在兼容性风险。                                                                                                                            |
| `@tanstack/react-table`                                                                            | `9.x`（React 19 兼容，维护活跃）                                        | Headless 核心，无样式耦合                                                                                    | **本轮不引入**。US-01 目录列表为 3 列固定语义（类型/名称、简介摘要、操作）+ 单层按需加载，暂不需要复杂多列服务端排序/分组/虚拟滚动；若后续引入超大目录虚拟化可再评估。                                                                                                   |
| **复用 `bundles/swarm-explorer` 浏览模式 + 标准 WAI-ARIA 列表/表格 + `radix-ui` / `lucide-react`** | 100% 兼容 React 19.3.1 与 `esbuild` 单文件打包                          | 零重型第三方表/树依赖；图标与下拉菜单直接复用工作区 `catalog` 中的 `lucide-react@1.88.0` 与 `radix-ui@1.8.2` | **推荐**。直接延续 `bundles/swarm-explorer/src/shared/FileBrowser.tsx` 已验证的单层按需导航、`AbortController` 取消、面包屑与 Bundle/Dir/File 区分语义，结合无障碍 `role="grid"` / `<table>` 键盘导航与右侧 `FileInspector`，体积可控、样式与既有 `style.css` 原生一致。 |

#### 1.3 最终选型结论

1. **Spotlight 浮层**：采用
   **`cmdk`（`1.1.1`）**（`shouldFilter={false}`，由宿主 `console_fs_search`
   驱动结果），负责弹窗焦点陷阱、键盘上下移动/回车/`Esc`
   与无障碍角色；若实施阶段出现 Radix 重复依赖或锁定策略冲突，平滑降级至工作区已有
   `radix-ui` `Dialog` + 标准 ARIA `combobox`/`listbox`。
2. **右上角「Swarm & Profile」下拉入口**：复用工作区 `catalog` 中已有的
   **`radix-ui`（`1.8.2`）`DropdownMenu`**，保证键盘导航、点击外部关闭、焦点回退与受限视口边界定位。
3. **File Explorer 主列表与图标**：采用 **轻量标准 WAI-ARIA 列表 + 复用
   `swarm-explorer` 单层按需浏览模式**，图标复用工作区 `catalog` 中的
   **`lucide-react`（`1.88.0`）**（按需静态导入
   `Package`、`Folder`、`FileText`、`Search`、`Copy`、`Check`、`ChevronRight`、`ArrowUp`
   等少量图标，支持 tree-shaking）。

---

### 问题 2：宿主能力扩展与最小安全边界契约

#### 2.1 通信链路核查（Web 与 MCP Apps 统一）

经核对 `apps/cli/src/daemon-api.ts`、`apps/cli/src/system-console.ts` 与
`bundles/system-console/src/server/app.ts`：

- System Console 没有独立的未鉴权 HTTP `/api/*` 路由；Web 入口与 MCP
  Apps 入口均通过 MCP 通道调用 `console_*` 工具 → `createConsoleService(port)` →
  `context.systemConsole.query(request, { signal })` →
  `SystemConsoleHost.query(consoleGrant, request, signal)`。
- 每次调用均经过 `SystemConsoleHost.assertAuthorized(grant, "observe")`（校验
  `currentBuiltinConsoleCid` 精确匹配、当前 Daemon `generation`、活跃
  `runId`、`observe`
  权限）、并发槽位上限（`CONSOLE_MAX_CONCURRENT_QUERIES = 4`）与响应体安全上限（`CONSOLE_MAX_RESPONSE_BYTES = 1 MiB`）。

#### 2.2 新增只读查询与 MCP 工具契约

在 `SystemConsoleHost.query()` 的 `ALLOWED_QUERY_KINDS`
中新增 4 个只读查询类型（全部仅需 `observe` 权限，不引入写权限），并在
`bundles/system-console/src/server/app.ts`
注册对应只读 MCP 工具（`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false`）：

| `SystemConsoleHost.query` `kind` | MCP 工具名          | `ConsoleClientPort` 方法   | 复用底层逻辑                                                                                                                                                             |
| -------------------------------- | ------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `"profile"`                      | `console_profile`   | `profile(signal?)`         | `accountProfile(ctx)`（`apps/cli/src/swarm.ts`，`includeSecrets: false`）                                                                                                |
| `"fsLs"`                         | `console_fs_ls`     | `fsLs(input, signal?)`     | `listSwarmFsPath`（local/legacy，`recursive: false, mode: "local-first"`）与 `hubManager.fsLs`（hub，`recursive: false`）+ 有界浅层 `openBundle(..., { shallow: true })` |
| `"fsStat"`                       | `console_fs_stat`   | `fsStat(input, signal?)`   | `statSwarmFsPath`（local/legacy）与 `hubManager.fsStat`（hub）+ 浅层 `openBundle(..., { shallow: true })`                                                                |
| `"fsSearch"`                     | `console_fs_search` | `fsSearch(input, signal?)` | `indexV7UnixfsSwarm` + `queryLocalSearchIndex`（`apps/cli/src/search-index.ts`、`state.ts`）                                                                             |

#### 2.3 `SystemConsolePorts` 增量接口（向后兼容）

为保持既有单测与 Mock 兼容，新增端口均声明为可选字段并在
`DaemonService`（`apps/cli/src/daemon-api.ts`）中注入真实实现：

```ts
export interface SystemConsolePorts {
  // ...既有端口保持不变...
  readonly getProfile?: (
    signal: AbortSignal,
  ) => Promise<{ readonly displayName: string | null }>;
  readonly fsLs?: (
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
      readonly limit: number;
      readonly cursor?: string;
    },
    signal: AbortSignal,
  ) => Promise<ConsoleFsListPayload>;
  readonly fsStat?: (
    params: {
      readonly target: SwarmCatalogEntry;
      readonly path: string;
    },
    signal: AbortSignal,
  ) => Promise<ConsoleFsStatPayload>;
  readonly fsSearch?: (
    params: {
      readonly target: SwarmCatalogEntry;
      readonly q: string;
      readonly kind: "all" | "bundle" | "dir" | "file";
      readonly limit: number;
      readonly offset: number;
    },
    signal: AbortSignal,
  ) => Promise<ConsoleFsSearchPayload>;
}
```

#### 2.4 请求校验与最小安全边界

1. **Swarm 作用域强约束**：`fsLs`、`fsStat`、`fsSearch` 均只接受
   `identityKey: string`，由 `SystemConsoleHost` 在当前已登记目录中解析对应
   `SwarmCatalogEntry`；**绝不接受前端传入任意 URL、本地磁盘路径或未登记的
   `ipab://` URI**。若 `identityKey` 不存在于当前目录，返回结构化错误
   `CONSOLE_STALE_TARGET`。
2. **路径与查询校验**：
   - `path` 使用现有
     `normalizeSwarmFsPath(raw, { allowRoot: true, allowTrailingSlash: false })`
     规范化，拒绝 `..`、控制字符与非法斜杠。
   - `q` 复用 `validateSearchQuery`（1..256 字符，无控制字符）；`limit` 默认
     `50`（`fsLs` 默认 `100`、上限 `200`；`fsSearch` 默认 `30`、上限
     `100`）；`offset` 上限 `MAX_SEARCH_OFFSET`。
   - 所有入口在 MCP 层使用 `z.object(...).strict()`，在 `SystemConsoleHost`
     层使用 `assertAllowedKeys(...)` 白名单校验。
3. **Profile 最小脱敏返回**：`console_profile` 仅返回
   `{ snapshotVersion, sampledAt, displayName: string | null }`（若底层
   `accountProfile(ctx).name` 为空或纯空白则规范化为 `null`，前端明确降级显示
   `Profile`，不虚构名称、不暴露私钥或多余凭据）。
4. **权限隔离不变**：
   - 绝不向前端暴露 Daemon token、签名私钥或任意 CLI 命令执行通道；
   - 不修改 `bundles/swarm-explorer` 的权限模型（仍为独立只读快照 App）；
   - `ConsoleGrant` 仍严格绑定精确的内置 `builtin://console`
     CID，非内置 App 无法调用上述任何查询。

---

### 问题 3：现有 UnixFS / Bundle 浏览与搜索语义复用

#### 3.1 现有实现核查

- **Bundle 识别与元数据提取**：
  - `apps/cli/src/swarm-fs-core.ts`（`inspectBlockMetadata`）与
    `bundles/swarm-explorer/src/server/explorer.ts`（`listDirectory`）均通过
    `dag-pb` UnixFS 目录是否包含 `.bundle.yaml` 链接识别 Bundle。
  - `apps/cli/src/search-index.ts`（`indexV7UnixfsSwarm`）已实现规范的浅层 Bundle 读取：`openBundle(dirCid, { resolveCid, shallow: true, signal })`，提取
    `bundle.manifest.title`、`bundle.manifest.description` 与
    `bundle.schemaKey`（`schemaCid`），并且**不会在 Bundle 处停止遍历**——它会跳过 Bundle 内的
    `.bundle.yaml` 与
    `.bundle-type.yaml`，继续索引 Bundle 内部的普通目录与文件。
- **全 Swarm 搜索索引**：
  - `apps/cli/src/state.ts`（`querySearchIndex`）对
    `path_lower`、`title_lower`、`description_lower`
    执行大小写不敏感子串匹配，并按「路径精确 → 路径前缀 → 标题精确 → 标题前缀 → 路径包含 → 标题包含 → 简介包含」排序，天然返回
    `total`、`hasMore`、`nextOffset` 与 `SearchIndexMatch[]`（含
    `kind: "bundle" | "dir" | "file"` 及
    `bundle?: { title, description, schemaCid }`）。
  - 当前 `DaemonService.handleSwarmSearch` 仅对 `local` 启用了
    `indexV7UnixfsSwarm`，对 Hub Swarm 抛 `UNSUPPORTED_OPERATION`。但经核查
    `apps/cli/src/daemon-hub.ts` 与 `hub-client.ts`，Hub
    Swarm 验证后的快照同样具有标准的 v7 UnixFS `fsRootCid`（且本地 `hub-cache` +
    `IpfsStore` 可读取已同步或拉取的目录块）。因此：
    - **`local:builtin`**：直接复用
      `indexV7UnixfsSwarm(state, store, LOCAL_SWARM_URL, head.root, { skipRootFiles })` +
      `queryLocalSearchIndex`。
    - **`hub:*`**：在 `DaemonService` 的 `fsSearch` 端口中，基于 `hubManager`
      获取验证后的 `fsRootCid` 与 `hubStore`（优先在线校验，离线时复用
      `openOfflineVerifiedState`），以 `target.identityKey` 为索引键复用同一套
      `indexV7UnixfsSwarm` +
      `queryLocalSearchIndex`；若因离线且本地缓存缺块导致无法构建完整索引，返回结构化错误而非伪造空结果。
    - **`legacy:*`**：v2–v6 快照无 v7 UnixFS 树，在 `fsSearch` 中基于
      `snapshot.names`
      执行路径子串匹配与分页（`total`、`hasMore`），对本地已缓存的叶子块尝试浅层
      `openBundle` 补充类型/简介，不猜测未知块。

#### 3.2 统一数据结构契约

```ts
export type ConsoleFsEntryKind = "bundle" | "dir" | "file" | "unknown";

export interface ConsoleFsEntry {
  readonly name: string; // 当前段名（basename）
  readonly path: string; // Swarm 内规范相对路径，不含前导 "/"
  readonly kind: ConsoleFsEntryKind;
  readonly cid: string | null; // 规范 CIDv1；legacy 虚拟目录可为 null
  readonly contentLink: string | null; // cid ? `ipfs://${cid}` : null
  readonly title: string | null; // Bundle 的 manifest.title；无则 null
  readonly description: string | null; // Bundle 的 manifest.description；无则 null
  readonly schemaCid: string | null; // Bundle 的 schemaKey；无则 null
  readonly size: number | null;
  readonly entryCount: number | null;
  readonly available: boolean; // 目标块（及 Bundle manifest）是否可读
  readonly unavailableReason: string | null;
}

export interface ConsoleFsListResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
  readonly path: string; // "" 表示根目录
  readonly cid: string | null;
  readonly parentPath: string | null;
  readonly isInsideBundle: boolean;
  readonly entries: readonly ConsoleFsEntry[];
  readonly total: number | null; // 当前层总条目数（已知时返回）
  readonly truncated: boolean; // 是否因上限/分页未展示全部
  readonly nextCursor: string | null;
  readonly source: "cache" | "network" | "offline-cache";
}

export interface ConsoleFsStatResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
  readonly entry: ConsoleFsEntry;
  readonly source: "cache" | "network" | "offline-cache";
}

export interface ConsoleFsSearchResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly identityKey: string;
  readonly query: string;
  readonly scope: "entire-swarm"; // 显式声明全 Swarm 范围
  readonly indexedAt: string | null;
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
  readonly hasMore: boolean;
  readonly nextOffset: number | null;
  readonly matches: readonly ConsoleFsEntry[];
}
```

#### 3.3 列表中“选中 Bundle 看详情”与“进入 Bundle 内部文件”的双态交互

- **目录列举展示规则**：
  - 排序：目录/Bundle 优先于普通文件（同组内按名称字典序），与 `swarm-explorer`
    一致；
  - 辨认优先：每行显示**类型图标与徽章**（`Bundle` / `目录` / `文件` /
    `未知`）、**主名称**（Bundle 优先展示 `title`，无 `title` 时回退 `name`
    并可附路径名消歧）、**简介摘要**（单行截断
    `description`）；完整 CID 不占满列表，统一收在详情区。
  - 进入 Bundle 内部目录时，默认隐藏 `.bundle.yaml` 与 `.bundle-type.yaml`（与
    `indexV7UnixfsSwarm`
    保持一致），并在面包屑与路径栏明确标识当前位于某 Bundle 内部。
- **Bundle 交互约定（避免单击误跳转）**：
  1. **单击行**（或键盘 `↑`/`↓` 移动选中）：选中该 Bundle，在右侧
     `FileInspector`（窄屏下抽屉/详情视图）立即展示其所属 Swarm、名称、类型、完整路径、完整简介、完整 CID 与「复制 CID 内容链接」。
  2. **进入内部文件**：提供三种清晰入口——**双击该 Bundle 行**、行尾轻量操作按钮
     **「进入内部」**、或详情区内的 **「查看内部文件」** 按钮（键盘聚焦该行时按
     `Enter` 或 `→` 也可进入）。点击后调用
     `fsLs({ identityKey, path: entry.path })`
     按需加载该 Bundle 的内部目录，面包屑自动追加该段，随时可点上级路径返回。
  3. 普通**目录**：单击选中看基本信息，双击 / `Enter` / 点击目录名称进入该目录。
  4. 普通**文件**：单击选中看详情与复制 CID 内容链接，无“进入”动作。

---

### 问题 4：空态、截断、失败与内容不可用的状态边界语义

宿主与前端建立严格互斥的 5 类状态映射，绝不以空列表伪装失败或将部分结果呈现为全部：

| 状态场景                    | 宿主判定与返回字段                                                                                                                                                                                                                                                                 | 前端 UI 呈现与用户动作                                                                                                                                                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 空目录**               | `fsLs` 成功返回，`entries.length === 0 && truncated === false`                                                                                                                                                                                                                     | 列表区显示明确空态：**「此目录没有内容」**（若在子目录则提供「返回上级」按钮）；不与搜索无匹配混用文案。                                                                                                                                 |
| **2. 搜索无匹配**           | `fsSearch` 成功返回，`matches.length === 0 && total === 0`                                                                                                                                                                                                                         | Spotlight 内显示：**「没有匹配结果」**，并附明确说明「仅匹配名称、路径与已有元数据，不含正文全文」，提供一键 **「清空关键词」** 按钮。                                                                                                   |
| **3. 读取失败**             | `fsLs` / `fsStat` / `fsSearch` 抛出结构化错误（如 `HUB_UNAVAILABLE`、`PATH_NOT_FOUND`、`CONSOLE_UNAVAILABLE`、`CONSOLE_LIMIT_EXCEEDED`）                                                                                                                                           | 目录区、详情区或 Spotlight 浮层内各自独立呈现错误横幅（含错误码与可读原因）+ **「重试」** 按钮；绝不渲染「此目录没有内容」或「没有匹配结果」掩盖失败。                                                                                   |
| **4. 达到上限 / 截断**      | `fsLs`：`truncated === true` 或 `nextCursor !== null`（单页默认 100 / 上限 200 或触发宿主保护上限）；`fsSearch`：`hasMore === true`（`offset + matches.length < total`）                                                                                                           | 目录列表底部与 Spotlight 底部显示醒目范围提示条：例如 **「结果已截断：当前展示前 N 项（共 M 项），未显示全部内容」**；当 `nextCursor` / `nextOffset` 可用时提供 **「加载更多」** 按钮，否则提示缩小关键词或逐层浏览。                    |
| **5. 记录存在但内容不可用** | 目录链接或搜索索引存在该 `path` 与 `cid`，但宿主读取目标块或 Bundle manifest 时触发缺块/离线不可达：不丢弃该条目，返回 `available: false` 与 `unavailableReason`（如 `"本地缓存缺少该内容块，当前无法读取详情"`），`kind` 保持已知类型或 `"unknown"`，不虚构 `title`/`description` | 列表行与详情区同时保留已找到的名称记录、路径与已知 CID，并显示醒目警示徽章 **「记录存在 · 内容暂不可用」** 与原因说明，清晰区分「找到了这个名称记录」与「当前能取得其内容」；详情区仍允许复制已知 CID 内容链接（并标注当前不可读提示）。 |

---

### 问题 5：与 US-02 已交付代码的集成与三段式顶栏交互架构

#### 5.1 顶层布局与组件拆分

在 `bundles/system-console/src/shared/` 下演进模块化组件（保持
`SwarmSelectionProvider` / `useSelectedSwarm` 作为单一数据源）：

- **`TopBar.tsx`（三段式顶栏）**：
  - 宽屏采用
    `display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px;`；
  - **左段**：品牌标识 + **`Files`** 与 **`Sessions`** 主导航按钮（`Sessions`
    复用现有 `runs`
    观测与受控关闭视图，不重做 Sessions）；当处于本机全局视图时，左侧 `Files` 与
    `Sessions` 均处于未选中态。
  - **中段**：全局 **Spotlight 搜索触发框**（例如
    `在 <selectedSwarm.displayName> 中搜索…  ⌘K`），点击或按 `⌘K` / `Ctrl+K`
    唤出 `SpotlightSearchModal`；当 `selectionState`
    无有效 Swarm（`invalid-default` / `removed` / `identity-changed` /
    `catalog-error`）时禁用并提示先选择空间。
  - **右段**：合并后的 **`SwarmProfileMenu.tsx`**。
- **`SwarmProfileMenu.tsx`（合并的「Swarm & Profile」下拉入口）**：
  - 收起态：药丸按钮，同时展示当前 Swarm 可用性圆点 + `Swarm displayName` +
    `·` + `Profile displayName || "Profile"` +
    `▾`（始终可辨认当前所在 Swarm 与当前 Profile）。
  - 展开态（`radix-ui` `DropdownMenu`）：
    1. **当前身份区（只读，不切换 Profile）**：展示当前 Profile 名称（未配置时显示
       `Profile（未配置名称）`）。
    2. **切换 Swarm 区**：直接列出 `swarmCtx.catalog` 全部已登记空间（`local` +
       Hub + Legacy，复用 US-02 的同名/无名消歧规则与可用性状态标签），点击调用
       `swarmCtx.selectSwarm(entry.identityKey)`。
    3. **分隔线 + 本机全局视图区**：列出 `Overview`、`Swarms`（原
       `Connections`）、`Storage`、`Diagnostics`。
- **`GlobalSystemView.tsx`（本机全局视图容器）**：
  - 从右上角菜单选择上述 4 项之一时，**替代当前主视图**（保留顶栏，不使用 Floating
    Panel）；
  - 视图顶部渲染醒目的 **「本机全局范围」**
    标示条、4 个子视图的快捷切换标签（`Overview` / `Swarms` / `Storage` /
    `Diagnostics`）以及返回 `Files`
    的快捷按钮；完整复用既有 4 个视图的数据加载、轮询与手动刷新逻辑，能力不退化。
- **`FileExplorerView.tsx` + `FileInspector.tsx`（`Files` 工作区）**：
  - 整行留给**路径导航栏**：`返回上级` 按钮 + 完整面包屑
    `<Swarm> / seg1 / seg2`（可点任意上级段跳转）+ 当前目录刷新按钮。
  - 主区域：宽屏采用两栏（左列表 + 右 `FileInspector`
    320–360px 固定列）；窄屏（`<= 760px`）自动切为单栏与抽屉/详情视图切换。
  - 路径保留：由 `ConsoleApp` 在顶层按当前 `selectedIdentityKey` 维护
    `filesState`（`currentPath`、`selectedPath`），用户在 `Files` ↔ `Sessions` ↔
    `GlobalSystemView` 之间切换时无损保留原目录路径与选中项。
- **`SpotlightSearchModal.tsx`（全局 Spotlight 浮层）**：
  - 顶部明确标示作用域：**「在 `<Swarm>`
    全局搜索 · 匹配名称、路径与已有元数据（不含正文全文）」**；
  - 输入框防抖（180ms）调用
    `client.fsSearch({ identityKey, q, limit: 30, offset: 0 })`；
  - 宽屏采用左结果列表 + 右实时预览（预览区复用 `FileInspector`
    核心元数据与复制组件），窄屏为单栏列表 + 详情切换；
  - 两个核心动作：**「复制 CID 内容链接」**（带即时成功/失败反馈，一步完成交接）与
    **「定位到所在目录」**（关闭浮层、切回 `Files`
    视图、导航到目标的父目录并高亮选中目标项）；
  - 按 `Esc` 或点击浮层外部关闭时，背后 `Files` 视图的原目录与选中位置保持不变。

#### 5.2 US-02 衔接与异步竞态隔离方案

完整继承并保护 US-02 已验收的 `SwarmSelectionProvider`
契约（视口级切换、不修改 CLI 默认值、不关闭任何已有 Session、`unset-default` /
`invalid-default` / `removed` / `identity-changed` / `catalog-error`
五态与登记刷新对账），并在 US-01 侧增加三层竞态防线：

1. **Swarm 切换立即重置**：监听 `selectedIdentityKey` 变化（含切换至 `null`）：
   - 递增
     `swarmEpochRef.current`、`lsSeqRef.current`、`statSeqRef.current`、`searchSeqRef.current`；
   - 立即 `abort()` 全部在途
     `AbortController`（目录列表、详情 stat、Spotlight 搜索）；
   - 立即重置 `currentPath = ""`、清空 `entries` / `selectedEntry` /
     `inspectorStat` /
     `fsError`、关闭并清空 Spotlight 关键词与结果，确保旧空间的任何列表、详情、搜索结果或报错绝不出现在新空间标题下（AC-07）。
2. **目录快速翻页与连续搜索竞态**：
   - 每次 `navigate(path)` 取消上一次 `lsAbortRef` 并生成新
     `seq = ++lsSeqRef.current`；
   - 每次 Spotlight 输入取消上一次 `searchAbortRef` 并生成新
     `seq = ++searchSeqRef.current`；
   - 响应返回或异常捕获时统一校验：`mountedRef.current && !signal.aborted && seq === latestSeqRef.current && targetKey === selectedKeyRef.current && epoch === swarmEpochRef.current`，不满足则静默丢弃。
3. **有效 Swarm 前置守卫**：当 `selectedSwarm` 为 `null`（如
   `invalid-default`、`removed`、`identity-changed`、`catalog-error`）或
   `selectedSwarm.availability` 处于失败状态时，`Files`
   视图直接渲染 US-02 的空间状态/原因与「选择空间 / 重试探测」引导，不发出无效的
   `fsLs` 请求。

---

### 问题 6：CID 内容链接格式规范与交接语义

经核对 `docs/reference.md`、`docs/design-overview.md` 与
`apps/cli/src/swarm-fs-path.ts`（`parseFsReadTarget`）：

- **唯一规范格式**：IPAB 体系中指向不可变内容的 CID 内容链接格式为：
  ```text
  ipfs://<CIDv1>
  ```
  （当指向某根 CID 内部路径时支持
  `ipfs://<CIDv1>/<subpath>`；不包含查询串、fragment 或空白字符，可被
  `ipab fs stat` / `ipab fs ls` / `ipab fs cat` / `ipab fs get` 及 Bundle Schema
  `$ref` 直接解析）。
- **统一复用实现**：
  - 宿主在 `ConsoleFsEntry` 中规范化返回 `cid`（CIDv1）与
    `contentLink: cid ? \`ipfs://${cid}\` : null`；
  - 前端在 `bundles/system-console/src/shared/model.ts` 提供统一纯函数
    `formatCidContentLink(cid: string | null): string | null`（返回
    `ipfs://<cid>`），`FileInspector` 与 `SpotlightSearchModal`
    预览区共用同一只读展示与复制动作，绝不另建新引用协议。
- **诚实交接提示**：在详情区与 Spotlight 预览区以简洁辅助文案说明：CID 标识当前这份确定内容（内容更新后会生成新的 CID）；复制链接仅传递内容标识，不代表接收方必然具备访问或拉取该内容的网络条件。
- **本轮克制边界**：详情区与预览区仅提供「复制 CID 内容链接」（以及对 Bundle 提供的「查看内部文件」 /
  Spotlight 提供的「定位到所在目录」），不放置「用应用打开」「编辑」「发布」「删除」等未实现入口。

---

## 实施文件规划（预览）

| 区域           | 拟新增 / 修改文件                                                                                                                                                                                                                                                 | 职责概要                                                                                                                                                                  |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 宿主与 Daemon  | `apps/cli/src/system-console.ts`、`apps/cli/src/daemon-api.ts`                                                                                                                                                                                                    | 扩展 `SystemConsolePorts` 与 `SystemConsoleHost.query()`（`profile` / `fsLs` / `fsStat` / `fsSearch`），接入 `accountProfile`、`swarm-fs`、`hubManager` 与 `search-index` |
| MCP App 服务端 | `bundles/system-console/src/server/app.ts`、`src/shared/model.ts`、`scripts/ipab-prebuild.mjs`                                                                                                                                                                    | 注册 4 个只读 `console_*` 工具、扩展 `ConsoleClientPort` 与类型契约、更新默认 Tab 为 `files`                                                                              |
| 前端组件与样式 | `bundles/system-console/src/shared/ConsoleApp.tsx`、新增 `TopBar.tsx` / `SwarmProfileMenu.tsx` / `FileExplorerView.tsx` / `FileInspector.tsx` / `SpotlightSearchModal.tsx` / `GlobalSystemView.tsx` / `clipboard.ts`、`src/web/mcp-view.tsx`、`src/web/style.css` | 实现三段式顶栏、合并 Swarm & Profile 菜单、按需目录浏览、Spotlight 浮层、状态边界与剪贴板降级                                                                             |
| 自动化测试     | `apps/cli/test/system-console.test.ts`、`bundles/system-console/test/server.test.ts`、`console.test.tsx`、`mcp-view.test.tsx`                                                                                                                                     | 覆盖新增宿主接口、安全边界、双态交互、5 类边界态、切域竞态与剪贴板降级                                                                                                    |

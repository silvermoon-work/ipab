# 核心设计：UX-01 顶栏导航与系统管理 UI 重构

> **Idea ID**：`2026121416075e33`（`console-nav-and-system-settings-redesign` /
> `UX-01`）
>
> 本文档对应 [research-scope/Spec.md](../research-scope/Spec.md) 中标记为 `[x]`
> 的核心问题（RQ-01 ~ RQ-06），给出可直接指导实现的工程设计；补充工程问题（RQ-07
> ~ RQ-08）见 [Supplemental.md](./Supplemental.md)。

## RQ-01 顶栏双工作区切换、活跃会话轻计数与「返回工作区」状态机

### 1.1 路由与状态机定义

在 `bundles/system-console/src/shared/model.ts`
中显式区分主工作区与系统管理模块：

```ts
export type PrimaryWorkspace = "files" | "runs";

export type SystemSettingsSection =
  "connections" | "storage" | "diagnostics" | "profile";
```

`ConsoleAppInner`（`bundles/system-console/src/shared/ConsoleApp.tsx`）维护三组核心路由状态（均从
`normalizeConsoleTab(initial.config.defaultTab)` 初始化）：

1. **`activeTab: NormalizedConsoleTab`**（`"files" | "runs" | "connections" | "storage" | "diagnostics" | "profile"`）：当前正在渲染的顶层页面或系统管理模块。
2. **`lastWorkspace: PrimaryWorkspace`**（默认 `"files"`；若初始
   `defaultTab === "runs"` 则初始化为 `"runs"`）：记录最近一次所在的主工作区。
3. **`lastSystemSection: SystemSettingsSection`**（默认
   `"connections"`；若初始 tab 属于系统管理模块则初始化为对应模块）：记录最近一次打开的系统管理子模块。

状态转换规则：

| 触发动作                                      | 目标 `activeTab`                              | `lastWorkspace` 更新                    | `lastSystemSection` 更新 |
| --------------------------------------------- | --------------------------------------------- | --------------------------------------- | ------------------------ |
| 点击顶栏品牌按钮 `topbar-brand` 或分段 `文件` | `"files"`                                     | `"files"`                               | 保持不变                 |
| 点击顶栏分段 `会话`                           | `"runs"`                                      | `"runs"`                                | 保持不变                 |
| 点击右上角菜单「当前身份」按钮                | `"profile"`                                   | 保持进入前的值（`"files"` 或 `"runs"`） | `"profile"`              |
| 点击右上角菜单底部「系统管理…」按钮           | `lastSystemSection`（首次为 `"connections"`） | 保持进入前的值                          | 保持不变                 |
| 在系统管理左侧栏点击 4 个模块之一             | 对应 `SystemSettingsSection`                  | 保持进入前的值                          | 更新为所选模块           |
| 在系统管理左上角点击「← 返回工作区」          | `lastWorkspace`                               | 保持不变                                | 保持不变                 |

> **关键约束**：`FileExplorerView` 的目录与选中态由 `ConsoleAppInner` 顶层持有的
> `useFileExplorerState(...)` 维护，切换至 `runs` 或系统管理后再返回 `files`
> 时，目录路径与 `FileInspector` 选中状态保持不丢失。

### 1.2 活跃会话轻计数口径与刷新时机

- **展示规则**：仅当计算得到的活跃会话数 `activeSessionsCount > 0` 时，在顶栏
  `会话` 分段按钮旁渲染轻计数徽标（`data-testid="workspace-runs-badge"`）；当
  `activeSessionsCount === 0` 或尚未获取有效数据时，**不渲染徽标**（不显示
  `0`）。
- **计算口径与数据来源优先级**：
  1. **优先复用已加载的 `runs` 列表**：当 `runs !== null` 时，取
     `(runs.counts ?? computeLoadedSampleCounts(runs.items)).active`（即
     `sessions-model.ts` 中 `isActiveEntry`
     口径：`!isHistoryEntry(entry) && !isAttentionEntry(entry)`，对应
     `SessionsView` 的「进行中」视角）。
  2. **未加载 `runs` 时回退复用 `overview`**：当 `runs === null` 且
     `overview?.runs.value` 存在时，取 `overview.runs.value.activeCount`。
  3. **两者均不可用时**：视为 `0`（不显示徽标）。
- **刷新时机**：
  - 初始启动时利用 `initial.overview` 即刻显示（不额外发多余请求）；若
    `initial.overview === null` 且存在 `client`，在首次挂载时按需拉取一次轻量
    `client.overview()` 以提供顶栏计数与侧栏摘要。
  - 进入 `runs` 工作区或执行 `closeCommit` / 手动刷新后，`runs`
    更新会立即驱动轻计数同步变化。
  - 在 `files` 或系统管理页面轮询时，沿用现有
    `pollIntervalMs`（`POLL_INTERVAL_MS = 3_000`）与 `visibilitychange`
    机制，不新增高频独立轮询器。

### 1.3 `TopBar` 与瘦身后的 `SwarmProfileMenu`

#### `TopBar`（`bundles/system-console/src/shared/TopBar.tsx`）

保留三栏布局（`.topbar-3col`），调整左侧与右侧接口：

- **左侧（`.topbar-left`）**：
  - 品牌按钮（`data-testid="topbar-brand"`）：展示 `IC`
    图标与紧凑标题（窄屏可折叠文字保留图标），点击回 `"files"` 并更新
    `lastWorkspace = "files"`。
  - 紧邻其后放置 macOS 风格分段控件（`.topbar-workspace-segmented`，`role="tablist"`，`aria-label="主工作区切换"`）：
    - **`文件`**（`data-testid="workspace-tab-files"`，`role="tab"`，`aria-selected={activeTab === "files"}`）
    - **`会话`**（`data-testid="workspace-tab-runs"`，`role="tab"`，`aria-selected={activeTab === "runs"}`），当
      `activeSessionsCount > 0` 时内嵌
      `<span className="topbar-count-badge" data-testid="workspace-runs-badge">{activeSessionsCount}</span>`。
  - 当处于系统管理视图时，两个主工作区分段均为
    `aria-selected="false"`，视觉上清晰表明当前不在主工作区。
- **中间（`.topbar-center`）**：完整保留 Spotlight 搜索触发按钮（`data-testid="spotlight-trigger"`，`⌘K`）及既有 US-01
  / US-02 作用域与禁用态规则。
- **右侧（`.topbar-right`）**：渲染瘦身后的 `SwarmProfileMenu`。

#### `SwarmProfileMenu`（`bundles/system-console/src/shared/SwarmProfileMenu.tsx`）

保持触发器 `data-testid="swarm-profile-trigger"`（状态圆点 + 当前 Swarm 名称 +
`·` + Profile 短名称 + 下拉箭头）不变；下拉面板
`data-testid="swarm-profile-menu"` 仅保留 3 个区块：

1. **当前身份按钮**（`DropdownMenu.Item`，`data-testid="menu-open-profile"`）：展示「当前身份」标签与本机 Profile 名称（`displayName`
   缺失时显示 `未配置名称`），点击调用 `onOpenSystemSettings("profile")`
   直达系统管理「资料与配置」。
2. **切换空间**（`DropdownMenu.Separator` +
   `DropdownMenu.Label`「切换空间（仅当前视口）」）：保留既有
   `data-swarm-key={entry.identityKey}` 列表、可读状态标签（`本机` / `已连接` /
   `未探测` / `离线` / `无权限` / `暂不支持` /
   `异常`）以及底部「刷新空间目录 / 探测连接 / 重试加载目录」动作项。
3. **系统管理统一入口**（`DropdownMenu.Separator` + 唯一
   `DropdownMenu.Item`，`data-testid="menu-open-system-settings"`）：文案为
   **「系统管理…」**，当前位于系统管理时显示勾选状态，点击调用
   `onOpenSystemSettings()` 进入 `lastSystemSection`（默认
   `"connections"`）。**彻底移除**原 `GLOBAL_VIEW_ITEMS` 5 项平铺菜单。

---

## RQ-02 `ConsoleTab`、`consoleConfigType` 与 `"overview"` 向后兼容映射

### 2.1 类型与 Schema 兼容定义

不破坏任何既有外部配置或测试中的 `defaultTab: "overview"` 声明：

- `bundles/system-console/src/shared/model.ts`：
  - `ConsoleTab` 保留 `"overview"` 并可选纳入 `"profile"`：
    ```ts
    export type ConsoleTab =
      | "files"
      | "overview"
      | "runs"
      | "connections"
      | "storage"
      | "diagnostics"
      | "profile";

    export type NormalizedConsoleTab = Exclude<ConsoleTab, "overview">;
    ```
  - `consoleConfigType.schema.properties.defaultTab.enum` 与
    `bundles/system-console/src/server/app.ts` 中的 `consoleConfigSchema`
    保持包含
    `"files" | "overview" | "runs" | "connections" | "storage" | "diagnostics" | "profile"`（向后完全兼容旧 6 值枚举）。
  - 提供类型守卫与回退归一化函数：
    ```ts
    export function normalizeConsoleTab(tab: ConsoleTab): NormalizedConsoleTab {
      return tab === "overview" ? "connections" : tab;
    }

    export function isSystemSettingsSection(
      tab: NormalizedConsoleTab,
    ): tab is SystemSettingsSection {
      return (
        tab === "connections" ||
        tab === "storage" ||
        tab === "diagnostics" ||
        tab === "profile"
      );
    }
    ```
  - `GlobalConsoleTab` 与 `isGlobalConsoleTab` 可标记为兼容别名或更新为
    `SystemSettingsSection` 判断，确保包内无死代码且外部配置校验零回归。

### 2.2 `console_overview` MCP 工具保留与侧栏摘要复用

- `bundles/system-console/src/server/app.ts` 中的 `console_overview`
  MCP 工具（含 `formatOverviewSummary`）与 `ConsoleClientPort.overview()`
  **保持原样、不做删减或破坏性修改**。
- 在系统管理左窄侧栏的 4 个导航项旁，按需复用
  `overview`（若对应明细已加载则优先取明细实时值）渲染轻量摘要数字：
  - **空间与连接**：显示已登记空间总数（`connections?.items.length ?? overview?.connections.value?.total`），若有异常连接可附带轻量告警色调。
  - **本地存储**：显示已缓存或受保护摘要（如
    `formatBytes(storage?.storage.cachedBytes ?? overview?.storage.value?.cachedBytes)`），无数据时省略。
  - **同步与诊断**：仅当冲突数 `> 0`
    时显示冲突计数（`overview?.diagnostics.value?.recentConflicts` 或
    `diagnostics` 中 `status === "conflict"` 条数）。
  - **资料与配置**：无需数字徽标，未配置名称时可显示轻提示点或保持简洁。

---

## RQ-03 `SessionsView` 脱壳与单行紧凑工具栏

### 3.1 独立主工作区渲染

- 在 `ConsoleAppInner` 中，当 `activeTab === "runs"` 时，**直接渲染**
  `<div className="sessions-workspace-root">` 包装的 `<SessionsView ... />`
  与 redacted 日志抽屉（`selectedLog`），**不再经过 `GlobalSystemView` /
  `SystemSettingsView`**。
- 由此彻底消除原本叠加在 `SessionsView` 之上的两层
  `global-view-header`（返回栏 + 全局标签栏），将顶部垂直空间完整让渡给会话列表、详情面板及 US-03
  `EmbeddedSessionFrame`。

### 3.2 单行紧凑工具栏设计

重构 `bundles/system-console/src/shared/SessionsView.tsx` 的 `.sessions-toolbar`
为**单行紧凑工具栏**：

- **左侧**：四视角分段切换（`.segmented.sessions-scope-tabs`，`role="tablist"`，`aria-label="会话视角"`）：
  - `全部` / `进行中` / `需关注` / `已结束`，每项继续携带已载入样本计数
    `countForScope(id)`。
- **右侧**：
  - 本地筛选输入框（`data-testid="sessions-local-search"`），保留占位提示「筛选已载入会话…」与清空按钮；
  - 简洁中文 **「刷新」**
    按钮（`data-testid="sessions-refresh-btn"`，`aria-label="刷新会话列表"`，调用
    `onRetryRuns`，`disabled={busy || loading}`，展示 `RefreshCw`
    图标 +「刷新」）。
- **底部**：完整保留
  `<footer className="sessions-status-footer muted" data-testid="sessions-status-footer">`（文案：`本机全部空间 · 计数为已载入样本`，历史受限时追加
  `（历史受限）`）。
- **无退化保证**：
  - `SessionInspector`、US-03 `EmbeddedSessionFrame`（含 `hasWideEmbeddedPanel`
    三栏展开/收起、实时脏态与确认 CID 同步）、US-04 列表/详情键盘导航与历史分页、US-07
    `CloseConfirmDialog`（含 `lastActionTriggerRef` 焦点恢复与 `uncertain`
    状态「刷新核验状态」）逻辑全部保留不变。
  - 焦点恢复回退选择器中，原 `'[aria-label="刷新当前视图"]'` 同步更新为包含
    `'[data-testid="sessions-refresh-btn"]'`。

---

## RQ-04 系统管理 4 模块数据结构映射与技术细节折叠区

将原 `GlobalSystemView.tsx` 重构为 macOS System Settings 风格的系统管理壳（保留
`data-testid="global-system-view"` 兼顾兼容，同时提供语义化
`data-testid="system-settings-view"`），可按模块拆分为 `SystemSettingsView.tsx`
及清晰子组件（`ConnectionsSection`、`StorageSection`、`DiagnosticsSection`、`ProfileSection`）。

### 4.1 整体两栏框架

- **左窄侧栏（`.settings-sidebar`，桌面端固定宽度 `220px`）**：
  - 顶部返回按钮（`data-testid="system-settings-back"`）：文案
    **「← 返回工作区」**（`aria-label` 可包含目标工作区名，如 `返回文件工作区` /
    `返回会话工作区`），点击切回 `lastWorkspace`。
  - 4 个统一中文导航项（`role="tablist"`，`aria-orientation="vertical"`，`aria-label="系统管理导航"`）：
    1. **空间与连接**（`data-testid="system-nav-connections"`）
    2. **本地存储**（`data-testid="system-nav-storage"`）
    3. **同步与诊断**（`data-testid="system-nav-diagnostics"`）
    4. **资料与配置**（`data-testid="system-nav-profile"`）
  - 侧栏底部轻提示：`本机全局设置` + 最近采样时间（`staleNotice`
    时显示「显示上次观测结果」轻标签）。
- **右侧内容区（`.settings-content`，`min-width: 0; overflow-y: auto`）**：渲染当前激活模块。

### 4.2 模块 1：空间与连接（`connections`）

采用主从分栏（左列表 + 右详情，窄屏自动上下堆叠），数据源合并
`connections.items` 与 `swarmCtx.catalog`（以 `identityKey`
关联，确保即使尚未单独拉取 `connections` 也能感知当前选中空间）：

| UI 位置                                  | 展示内容 / 中文文案                                                                                                                                                                                                                                                                                    | 数据来源                                                                     |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| 模块顶栏                                 | 标题「空间与连接」+ **「探测全部连接」** 按钮（`data-testid="connections-probe-all"`）                                                                                                                                                                                                                 | 触发 `client.refresh({})` 并刷新 `connections` 与 `swarmCtx.reloadCatalog()` |
| 左侧列表项                               | 空间名称（`alias ?? "(未命名)"` / `local`）、来源标签（`本机` / `Hub` / `Legacy`）、可读状态标签（`本机` / `已连接` / `未探测` / `离线` / `无权限` / `暂不支持` / `异常`）                                                                                                                             | `ConnectionEntry` + `SwarmCatalogEntry`                                      |
| 当前浏览徽章                             | 对 `item.identityKey === swarmCtx.selectedIdentityKey` 标注 **「当前浏览」** 徽章                                                                                                                                                                                                                      | `swarmCtx.selectedIdentityKey`                                               |
| 右侧详情 - 四层诊断                      | `可达性`（`reachability`）、`信任校验`（`trust`）、`读权限`（`read`）、`写权限`（`write`），状态值映射为中文（`ok`→`正常`，`unobserved`→`未探测`，`denied`→`无权限`，`error`/`offline`→`异常`/`离线`，`unsupported`→`不支持`，其余回退原文）                                                           | `ConnectionEntry.{reachability, trust, read, write}`                         |
| 右侧详情 - 状态与动作                    | 最近观测时间（`observedAt ?? "尚未探测"`）、新鲜度标签（`stale ? "缓存可能过期" : "最新观测"`）、错误原因（`errorCode` / `errorMessage`）；对 `hub` 类型提供 **「探测连接」** / **「重试」** 按钮（`data-testid="connection-probe-one"`，调用 `client.refresh({ identityKeys: [item.identityKey] })`） | `ConnectionEntry` + `ConsoleClientPort.refresh`                              |
| 右侧详情 - 技术详情折叠区（`<details>`） | 完整 `url`、`owner`、`swarmId`、`identityKey`、`lastSeq`、完整 `lastHeadCid`、`lastSuccessAt`、`lastFailureAt`                                                                                                                                                                                         | `ConnectionEntry`                                                            |

### 4.3 模块 2：本地存储（`storage`）

数据源为 `StorageResponse.storage`：

- **顶部 4 个紧凑中文指标卡**：
  1. **本地缓存总计**：`formatBytes(storage.cachedBytes)`
  2. **已受保护并集**：`formatBytes(storage.protectedBytes)`（副注：含固定 Pin
     `formatBytes(storage.pinnedBytes)`）
  3. **临时保护**：`formatBytes(storage.tempProtection.uniqueLocalBytes)`（副注：`{intentRoots} 意图 · {stagedBlocks} 暂存块`）
  4. **可回收空间**：固定显示 **`未估算`**（对应 `reclaimableBytes: null`）
- **轻量比例条（`.storage-ratio-bar`）**：以 `cachedBytes`
  为基准（`cachedBytes > 0`
  时计算占比，否则显示空轨），直观呈现「已受保护并集」与「临时保护」占比；若
  `!storage.complete`，显示中文告警条提示部分观测（`incompleteReason`）导致数值为下界。
- **归属列表（按类别标注）**：
  - 将 `owner.category` 映射为中文归属标签：
    - `pin` / `pinned` → `固定 Pin`
    - `history` / `run` / `runs` → `运行历史`
    - `session` / `sessions` / `active-session` → `活跃会话`
    - `sync` / `cache` / `swarm` → `同步缓存`
    - 其他未知值 → 保留原始 `category` 文案（保证前向兼容）。
  - 每行展示归属名称（`ownerId`）、中文类别徽章、生命周期（`lifecycle`）、独占本地字节（`formatBytes(uniqueLocalBytes)`）与完整性状态（`完整`
    / `缺失 {missingBlocks.length} 块`）。
- **技术详情与口径说明折叠区（`<details data-testid="storage-tech-details">`）**：
  - 收纳各 owner 的完整 `recursiveRoots` / `directRoots` CID 列表与
    `missingBlocks`；
  - 收纳
    **共享块去重说明**（`storage.overlapNote`）、**可回收空间口径说明**（`storage.reclaimableNote`）以及
    **内置应用 CAR 独立口径**（`hostBuiltin.count`
    个应用、`formatBytes(hostBuiltin.totalBlockBytes)`、`hostBuiltin.note`）。

### 4.4 模块 3：同步与诊断（`diagnostics`）

数据源为 `DiagnosticsResponse`：

- **顶栏摘要**：显示中文「同步与诊断」、保留记录总数（`totalRetained`）、观测起点（`coverageStart ?? "暂无记录"`）及刷新按钮。
- **时间线列表**：
  - 优先突出 `status === "conflict"`（`PATH_CONFLICT`）与 `status === "failed"`
    异常记录，每条卡片直觉展示：
    - 状态徽章（`冲突` / `失败` / `已同步`）与操作名（`operation`）；
    - **冲突路径**：`ev.path ?? "（未记录路径）"`；
    - **所属空间**：`ev.swarm.alias || ev.swarm.url || ev.swarm.swarmId || "本机 / 未知空间"`；
    - **发生时间**：可读时间（`ev.observedAt`）与来源（`ev.source`）；
    - **影响说明**：优先展示
      `ev.message`；若为空则按状态给出简洁中文影响说明（例如冲突时提示「远端内容已先于本次写入更新，未发生静默覆盖」）。
  - **展开技术详情（`<details data-testid="diagnostic-tech-details">`）**：收纳原始
    `eventId`、错误码
    `code`、期望 CID（`expectedCid`）、实际 CID（`actualCid`）、序号
    `seq`、返回 HEAD（`headCid`）、以及自动合并证据（`mergeEvidence`：`explicit`→`已明确记录`
    / `unknown`→`未知`）。
- **空态 / 加载态**：统一中文提示（如「观测起点以来暂无写入冲突或同步异常记录」）。

---

## RQ-05「资料与配置」模块与 `console_profile` 降级展示

### 5.1 状态模型与数据获取

扩展 `ConsoleAppInner` 中的 Profile 状态，使其不仅保存
`displayName`，还显式区分读取生命周期：

```ts
export type ProfileLoadState =
  | {
      readonly status: "loading";
      readonly displayName: null;
      readonly sampledAt: null;
      readonly error: null;
    }
  | {
      readonly status: "ready";
      readonly displayName: string | null;
      readonly sampledAt: string | null;
      readonly error: null;
    }
  | {
      readonly status: "error";
      readonly displayName: null;
      readonly sampledAt: null;
      readonly error: string;
    };
```

- 若 `initial.profile !== undefined`：直接初始化为
  `status: "ready"`（`displayName: initial.profile?.displayName ?? null`，`sampledAt: initial.profile?.sampledAt ?? null`）。
- 若 `initial.profile === undefined` 且存在 `client`：挂载时通过
  `client.profile(signal)`（对应 MCP 工具 `console_profile`）异步读取；成功转
  `ready`，失败转 `error` 并记录错误信息（不抛出未捕获异常，不影响顶栏降级显示
  `"Profile"`）。
- 在「资料与配置」模块提供 **「重新读取」** 按钮（仅只读重拉
  `client.profile()`）。

### 5.2 四种状态的中文展示与预留落点

| 状态                                    | 展示标题 / 状态徽章                       | 中文说明                                                         |
| --------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| `loading`                               | `读取中…`                                 | 正在读取本机账号 Profile 信息…                                   |
| `ready` 且 `displayName` 非空           | 展示 `displayName.trim()` + `已配置` 徽章 | 当前本机身份名称已配置（采样时间：`sampledAt`）。                |
| `ready` 且 `displayName` 为 `null`/空白 | `未配置名称` + `未配置` 徽章              | 本机尚未设置 Profile 显示名称，顶栏将以默认占位「Profile」展示。 |
| `error`                                 | `读取失败` + `异常` 徽章                  | 展示错误摘要并提供「重试」按钮。                                 |

- **只读落点声明**：明确以说明卡片展示两块只读落点——「本机身份资料（当前只读，后续版本将支持在此编辑）」与「有效配置（预留给 US-16，后续支持查看配置来源与生效值）」。**严禁**渲染 disabled 的假输入框或假保存按钮。

---

## RQ-06 窄屏（`<= 760px`）、暗色模式与键盘无障碍适配

### 6.1 窄屏（`<= 760px`）响应与无横向溢出

在 `bundles/system-console/src/web/style.css` 的 `@media (max-width: 760px)`
区块中落实以下规则：

1. **顶栏（`.topbar-3col`）**：保持两行网格（`"left right"` +
   `"center center"`）；`.topbar-brand-title` 在 `<= 760px` 下隐藏（保留 `IC`
   图标与 `aria-label`），为 `文件 | 会话`
   分段切换与右侧触发器留出充足宽度，防止挤出视口。
2. **会话单行工具栏（`.sessions-toolbar`）**：窄屏下允许
   `.sessions-toolbar-controls` 优雅换行（`flex-wrap: wrap`），筛选输入框
   `flex: 1 1 180px; min-width: 0`，确保不撑破容器宽度。
3. **系统管理两栏折叠（`.settings-shell`）**：
   - 桌面端：`display: grid; grid-template-columns: 220px minmax(0, 1fr); min-height: 0; flex: 1 1 auto;`。
   - `<= 760px`：改为 `display: flex; flex-direction: column;`；左侧
     `.settings-sidebar`
     折叠为顶部紧凑单行导航条（顶部「← 返回」与 4 个短标签横向紧凑排列，`display: flex; flex-wrap: nowrap`
     配合紧凑内边距与 `min-width: 0` 或受控 `flex-wrap: wrap`，同时全局
     `.console-app-shell` / `.settings-shell` / `.settings-content` 严格约束
     `max-width: 100%; overflow-x: hidden`，表格/长 CID 使用 `.table-wrap`
     内部滚或 `overflow-wrap: anywhere`），保证整页 `scrollWidth <= clientWidth`
     无横向滚动。
   - 空间与连接模块的主从两栏在 `<= 760px` 下自动转为单列上下排布。

### 6.2 暗色模式

- 所有新增样式（分段控件 `.topbar-workspace-segmented`、计数徽标
  `.topbar-count-badge`、系统管理侧栏 `.settings-sidebar`、比例条
  `.storage-ratio-bar`、折叠区 `details.settings-details`）全部复用 `style.css`
  既有的 CSS 变量（`--bg`、`--surface`、`--surface-alt`、`--border`、`--ink`、`--muted`、`--accent`、`--accent-soft`、`--accent-ink`、`--warn`、`--warn-bg`、`--danger`、`--danger-bg`、`--ok-bg`、`--ok-ink`、`--focus`），天然同时适配
  `@media (prefers-color-scheme: dark)` 与 `:root[data-theme="dark"]`（MCP
  Apps 主题注入）。

### 6.3 键盘无障碍与焦点管理

- **顶栏分段切换（`文件` | `会话`）**：`role="tablist"` + `role="tab"` +
  `aria-selected`，支持 `Tab` 聚焦、`Enter`/`Space` 激活以及
  `ArrowLeft`/`ArrowRight` 在两项之间切换并移动焦点。
- **瘦身下拉菜单（`SwarmProfileMenu`）**：沿用 Radix `DropdownMenu`
  原生键盘导航（`ArrowUp`/`ArrowDown`、`Enter`/`Space`、`Escape`
  关闭并将焦点归还触发器），保留 jsdom 点击回退逻辑。
- **全局快捷键**：`⌘K` / `Ctrl+K`
  在任何视图下（只要选中了有效 Swarm）均可呼出 Spotlight 搜索。
- **系统管理左侧导航**：`role="tablist"` + `role="tab"` + `aria-selected`，支持
  `ArrowUp`/`ArrowDown`（桌面端）与
  `ArrowLeft`/`ArrowRight`（窄屏）切换模块；所有 `<details><summary>`
  折叠区原生支持键盘 `Enter`/`Space` 展开收起，且焦点环使用
  `:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }`。
- **双入口一致性**：所有交互全部经由 `ConsoleClientPort` 抽象，Web 与 MCP
  Apps 视图共享同一套 `ConsoleApp` 组件与样式，不直接访问 Daemon
  token 或底层宿主私有接口。

# 补充设计：测试兼容迁移与覆盖率保障

> **Idea ID**：`2026121416075e33`（`console-nav-and-system-settings-redesign` /
> `UX-01`）
>
> 本文档对应 [research-scope/Spec.md](../research-scope/Spec.md) 中标记为 `[ ]`
> 的补充工程问题（RQ-07 ~ RQ-08），与核心设计 [Spec.md](./Spec.md) 配套使用。

## RQ-07 既有测试套件与 `data-testid` 兼容性迁移策略

### 7.1 `data-testid` 变更清单

| 分类                   | 选择器 / 属性                                                                                                                                                                                                                                                                                  | 处理策略与说明                                                                                                                        |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| **保留（零破坏）**     | `topbar-brand`、`spotlight-trigger`、`swarm-profile-trigger`、`swarm-profile-menu`、`data-swarm-key`                                                                                                                                                                                           | 顶栏品牌、Spotlight、空间与身份菜单触发器与空间列表项完全保留。                                                                       |
| **保留（零破坏）**     | `sessions-view`、`sessions-local-search`、`sessions-stale-banner`、`sessions-error-state`、`sessions-no-match`、`sessions-empty`、`sessions-history-limited`、`sessions-status-footer`、`session-inspector`、`data-session-key`、所有 US-03 `embed-*` 与 US-07 `close-*` / `session-actions-*` | US-03、US-04、US-07 全部核心断言选择器零变动。                                                                                        |
| **保留（零破坏）**     | `finder-list`、`artifact-card-grid`、`artifact-card`、`file-inspector`、`explorer-*`、`spotlight-modal`、`spotlight-preview`                                                                                                                                                                   | US-01、US-02、卡片预览全部选择器零变动。                                                                                              |
| **保留并别名兼容**     | `global-system-view`                                                                                                                                                                                                                                                                           | 系统管理根容器继续保留 `data-testid="global-system-view"`（或在同层提供清晰语义类 `.settings-shell`），避免无关测试因根容器变更失效。 |
| **新增**               | `workspace-tab-files`、`workspace-tab-runs`、`workspace-runs-badge`                                                                                                                                                                                                                            | 顶栏双工作区分段切换与活跃会话轻计数徽标。                                                                                            |
| **新增**               | `menu-open-profile`、`menu-open-system-settings`                                                                                                                                                                                                                                               | 瘦身后右上角菜单的「当前身份」与「系统管理…」入口。                                                                                   |
| **新增**               | `sessions-refresh-btn`                                                                                                                                                                                                                                                                         | `SessionsView` 单行紧凑工具栏右侧「刷新」按钮。                                                                                       |
| **新增**               | `system-settings-back`、`system-nav-connections`、`system-nav-storage`、`system-nav-diagnostics`、`system-nav-profile`                                                                                                                                                                         | 系统管理左窄侧栏「← 返回工作区」与 4 个中文导航项。                                                                                   |
| **新增**               | `connections-probe-all`、`connection-probe-one`、`storage-ratio-bar`、`storage-tech-details`、`diagnostic-tech-details`、`profile-section`                                                                                                                                                     | 系统管理 4 个模块的探测、比例条、技术详情折叠区与资料页。                                                                             |
| **移除（需迁移测试）** | `[data-global-view="..."]`、`返回 Files` 按钮文案、`Probe Hubs` 按钮文案、独立 `Overview` 卡片页断言                                                                                                                                                                                           | 随菜单瘦身、全面中文化与 `Overview` 卡片页裁撤同步迁移测试辅助函数与断言。                                                            |

### 7.2 5 个测试文件的逐一影响评估与迁移策略

1. **`bundles/system-console/test/console.test.tsx`**（主要受影响文件）：
   - **辅助函数迁移**：原
     `selectGlobalViewViaMenu(container, viewId)`（第 89–106 行）依赖
     `[data-global-view]`，拆分为：
     - `selectWorkspaceTab(container, "files" | "runs")`：点击
       `workspace-tab-files` / `workspace-tab-runs`；
     - `openSystemSettingsViaMenu(container, section?)`：打开
       `swarm-profile-trigger` → 点击 `menu-open-system-settings`（或
       `menu-open-profile`）→ 如需切换子项则点击 `system-nav-${section}`。
   - **顶栏与菜单测试迁移**（第 2580–2660 行）：原断言 `topbarButtons` 不含
     `Files`/`Sessions` 及菜单包含 5 个
     `[data-global-view]`，更新为断言顶栏左侧存在 `文件` / `会话`
     分段按钮、活跃计数徽标行为，以及菜单仅含「当前身份」「切换空间」「系统管理…」三块。
   - **系统视图与返回工作区测试迁移**（第 693–730、837、1062、1582–1670、2784–2845 行）：
     - `defaultTab: "overview"`
       用例改为验证**配置校验通过且 UI 自动回退渲染「空间与连接」**，不再断言独立
       `Overview` 卡片页文本；
     - `Probe Hubs` 按钮查找迁移为 `connections-probe-all` /「探测全部连接」；
     - `返回 Files` 查找迁移为 `system-settings-back`
       /「← 返回工作区」，并补充从 `会话` 进入系统管理再返回 `会话`
       的状态机断言。
   - **零删减承诺**：US-01（目录浏览与 Spotlight）、US-02（Swarm 切换与异常态）、US-04（Sessions 视角/筛选/分页/详情）、US-07（安全关闭/脏态三路确认/强杀/输出清理/焦点恢复）全部用例 100% 保留，仅调整前置导航方式。
2. **`bundles/system-console/test/server.test.ts`**：
   - 第 624–668 行 `formatOverviewSummary` 与第 754、826 行
     `defaultTab: "overview"` 测试**全部保留不删**，直接验证 `console_overview`
     MCP 工具与 `consoleConfigSchema` 对 `"overview"` 的向后兼容性；补充
     `defaultTab: "profile"` 校验用例。
3. **`bundles/system-console/test/mcp-view.test.tsx`**：
   - 第 1026 行使用 `defaultTab: "runs"` 与 US-07 关闭流程测试，因
     `SessionsView` 与 `CloseConfirmDialog`
     选择器均保留，预期零破坏；补充验证 MCP
     Apps 入口下顶栏分段切换与系统管理导航行为一致。
4. **`bundles/system-console/test/embedded-session.test.tsx`**：
   - 依赖 `session-inspector`、`embed-*`、`open-embedded-bundle-btn`
     等 US-03 选择器，**不受影响**，作为核心回归基线直接运行通过。
5. **`bundles/system-console/test/card-preview.test.tsx`**：
   - 仅涉及
     `defaultTab: "files"`、`finder-list`、`artifact-card-grid`、`file-inspector`，**不受影响**，作为回归基线直接运行通过。

---

## RQ-08 `@ipab/system-console` 四项 >= 90% 覆盖率保障方案

### 8.1 实际覆盖率门槛

核对 `bundles/system-console/scripts/test-coverage.mjs` → `scripts/lib/run.mjs`
→ 根目录 `vitest.config.ts`：

- 覆盖范围：`src/**/*.{ts,tsx,mjs}`（v8 provider）。
- 四项全局门槛：**`statements >= 90`、`branches >= 90`、`functions >= 90`、`lines >= 90`**。
- 执行命令：在 `bundles/system-console` 下运行
  `pnpm run test-coverage`（底层调用
  `vitest run --root . --config ../../vitest.config.ts --coverage`）。

### 8.2 新增与迁移测试必须覆盖的关键分支清单

为确保重构后的新文件与条件分支不拉低 `branches` / `functions`
覆盖率，测试需显式覆盖以下分支：

1. **路由与兼容回退（`model.ts` + `ConsoleApp.tsx`）**：
   - `normalizeConsoleTab("overview") === "connections"` 及所有非 `"overview"`
     值透传；
   - `isSystemSettingsSection` 对 4 个系统模块返回 `true`，对 `"files"` /
     `"runs"` 返回 `false`；
   - `lastWorkspace` 从 `files` → 系统管理 → 返回 `files`，以及 `runs`
     → 系统管理 → 返回 `runs`；
   - 从 `topbar-brand` 无论在 `runs` 还是系统管理中点击均回到 `files`。
2. **顶栏活跃会话轻计数（`TopBar.tsx` + `ConsoleApp.tsx`）**：
   - `activeSessionsCount === 0` 时不渲染 `workspace-runs-badge`；
   - `activeSessionsCount > 0`（分别来自 `runs` 样本与
     `overview.runs.value.activeCount` 回退）时渲染徽标；
   - 分段切换键盘 `ArrowLeft` / `ArrowRight` 导航分支。
3. **瘦身菜单（`SwarmProfileMenu.tsx`）**：
   - 点击 `menu-open-profile` 直接进入 `profile`；
   - 点击 `menu-open-system-settings` 进入 `lastSystemSection`；
   - `catalog` 空态、`catalog-error` 重试分支、`hub` 探测分支、`local`
     刷新分支、重名 disambiguator 分支。
4. **空间与连接（`ConnectionsSection`）**：
   - 加载态、空态、包含 `local` + `hub`（已连接 / 未探测 / 离线带错误码）+
     `legacy` 多条记录；
   - 「当前浏览」徽章命中与未命中分支；
   - 点击列表项切换右侧详情、展开 `<details>`
     技术详情、点击「探测连接」单条探测与「探测全部连接」全量探测（含失败报错分支）。
5. **本地存储（`StorageSection`）**：
   - 加载态、完整观测与部分观测（`complete: false` 显示 `incompleteReason`
     告警）；
   - `cachedBytes === 0` 与 `cachedBytes > 0` 两种比例条计算分支；
   - 各类 owner `category` 中文映射（含未知 category 回退）与
     `owner.complete === false` 缺失块展示；
   - 展开 `<details data-testid="storage-tech-details">`
     查看完整 CID 根与去重/内置 CAR 口径说明。
6. **同步与诊断（`DiagnosticsSection`）**：
   - 加载态、空态、包含 `conflict`（`PATH_CONFLICT`）/ `failed` / `succeeded`
     记录；
   - 所属空间回退链（`alias` → `url` → `swarmId` → 兜底文案）；
   - 展开 `<details data-testid="diagnostic-tech-details">`
     查看期望/实际 CID、HEAD、`mergeEvidence`（`explicit` vs `unknown`）。
7. **资料与配置（`ProfileSection`）**：
   - 4 种完整状态分支：`loading`、`ready`（已配置
     `displayName`）、`ready`（`displayName: null`
     / 空白）、`error`（含点击「重试」恢复）。
8. **窄屏（`<= 760px`）与 `SessionsView` 单行工具栏**：
   - `SessionsView` 单行工具栏刷新按钮点击与禁用态；
   - `matchMedia("(max-width: 760px)")`
     匹配时，系统管理侧栏导航渲染与模块切换正常，且不出现假编辑控件。

# 实现记录（Ledger）

> Idea：`2026121416075e33`（`UX-01`）  
> 本文件记录 `implementation`
> 阶段实际交付的代码改动、测试用例变更与已执行的本地验证证据。

## 实现内容（做了哪些东西）

- **实现提交**：`b08cc7a341a15d6a2234da28b657b552e6ee01ce`（`feat(system-console): redesign top-nav, unshell sessions, and macOS system settings UI`）
- **源码改动清单（9 个文件）**：
  1. `bundles/system-console/src/shared/model.ts`：新增
     `PrimaryWorkspace`、`SystemSettingsSection`、`NormalizedConsoleTab`、`ProfileLoadState`、`normalizeConsoleTab`、`isSystemSettingsSection`，保留
     `"overview"` 兼容并新增 `"profile"`。
  2. `bundles/system-console/src/server/app.ts`：`consoleConfigSchema` 保留
     `"overview"` 并纳入 `"profile"`，保留 `console_overview` MCP 工具。
  3. `bundles/system-console/src/shared/ConsoleApp.tsx`：实现 `activeTab` /
     `lastWorkspace` / `lastSystemSection` 状态机、`ProfileLoadState`
     四态与重试、`activeSessionsCount`、`runs`
     脱壳独立主工作区、单条/全量探测连接。
  4. `bundles/system-console/src/shared/TopBar.tsx`：左侧新增 `文件` | `会话`
     分段切换、活跃轻计数徽标与键盘方向键切换。
  5. `bundles/system-console/src/shared/SwarmProfileMenu.tsx`：移除 5 项平铺菜单，瘦身为当前身份 / 切换空间 / 系统管理… 三块。
  6. `bundles/system-console/src/shared/SessionsView.tsx`：顶部收敛为 1 行紧凑工具栏（含四视角 + 本地筛选 + 中文「刷新」按钮），保留底部轻状态栏与 US-03/04/07 行为。
  7. `bundles/system-console/src/shared/GlobalSystemView.tsx`：重构为 macOS
     System Settings 两栏框架，裁撤独立 `Overview`
     卡片页，提供「← 返回工作区」及侧栏复用 `overview` 摘要数字。
  8. `bundles/system-console/src/shared/SystemSettingsSections.tsx`（新增）：拆分实现系统管理 4 个统一中文模块与
     `<details>` 技术细节折叠区。
  9. `bundles/system-console/src/web/style.css`：新增分段切换、系统管理两栏、比例条、折叠区、浅/暗色 CSS 变量与
     `<= 760px` 窄屏防横向溢出适配样式。

## 测试用例变更记录

零删减既有 US-01/02/03/04/07 回归，共涉及 5 个测试文件：

- **新增**：
  - `bundles/system-console/test/console.test.tsx`：新增 `TC-01` ~ `TC-13`
    测试组共 8 条用例，覆盖顶栏分段切换、会话脱壳主工作区、身份菜单瘦身、系统管理两栏导航、`ProfileLoadState`
    四态与重试、连接探测与兼容迁移等行为。
  - `bundles/system-console/test/server.test.ts`：补充
    `defaultTab: "profile"`、`normalizeConsoleTab`、`isSystemSettingsSection`
    及 20 个 MCP 工具清单测试。
  - `bundles/system-console/test/mcp-view.test.tsx`：补充 MCP
    Apps 入口顶栏分段切换与系统管理导航一致性断言。
- **修改**：
  - `bundles/system-console/test/console.test.tsx`：迁移导航辅助函数与顶栏/系统管理契约断言。
  - `bundles/system-console/test/server.test.ts`：保留 `console_overview` 与
    `defaultTab: "overview"` 兼容回归断言并适配新配置。
  - `bundles/system-console/test/embedded-session.test.tsx`：迁移
    `child-crashed` 隔离回归中的系统管理导航方式。
  - `bundles/system-console/test/card-preview.test.tsx`：补齐 mock
    `client.overview`。
- **删除**：无（零删减既有 US-01/02/03/04/07 回归）。
- **提交 commit**：`b08cc7a341a15d6a2234da28b657b552e6ee01ce`

## 验证记录（验了哪些东西）

以下验证均在包含提交 `b08cc7a341a15d6a2234da28b657b552e6ee01ce`
的本地工作树中实际执行并全部通过：

1. **根级全仓检查**
   - 命令：`pnpm check`
   - 覆盖范围：全仓 Prettier 格式检查、Turbo
     19 包构建、Typecheck、ESLint、`test-ci`、交付包检查
   - 结果：退出码 `0`，全部通过。
2. **目标包测试与覆盖率**
   - 命令：`pnpm --filter @ipab/system-console test-coverage`
   - 测试结果：5 个测试文件，**72 / 72 通过**
   - 覆盖率结果（四项均 >= 90%）：
     - Statements：**92.85%**（2640 / 2843）
     - Branches：**90.04%**（2658 / 2952）
     - Functions：**96.05%**（536 / 558）
     - Lines：**94.84%**（2486 / 2621）

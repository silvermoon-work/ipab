# 测试规格（索引）：UX-01 顶栏导航与系统管理 UI 重构

> **Idea ID**：`2026121416075e33`（`console-nav-and-system-settings-redesign` /
> `UX-01`）
>
> 本索引承接 [test-scope/Spec.md](../test-scope/Spec.md)
> 的 16 条测试用例（`TC-01` ~ `TC-16`），并严格对齐
> [technical-spec/Spec.md](../technical-spec/Spec.md) 与
> [technical-spec/Supplemental.md](../technical-spec/Supplemental.md) 中约定的
> `data-testid`、状态机与中文文案。

## 公共测试环境与前置条件

- **自动化测试**：在 `bundles/system-console` 包内使用 Vitest +
  jsdom 运行（`pnpm run test` / `pnpm run test-coverage`），通过
  `ConsoleClientPort` mock 或 `createConsoleApp`
  注入可控初始数据（`initial`）与异步响应。
- **部署手工测试**：构建 `@ipab/system-console`
  后，在真实本机 Daemon 运行态下同时通过 Web 浏览器与 MCP Apps 宿主打开 System
  Console，验证双入口、浅/暗主题、桌面宽屏与 `<= 760px` 窄屏表现。

## 测试用例索引

| 编号    | 分组                           | 类型   | 用例文档                     | 简要目标                                                                                 |
| ------- | ------------------------------ | ------ | ---------------------------- | ---------------------------------------------------------------------------------------- |
| `TC-01` | 顶栏双工作区与空间身份菜单     | 自动化 | [TC-01.md](./cases/TC-01.md) | 顶栏 `文件` \| `会话` 分段切换、品牌返回 `文件` 保持目录态与键盘方向键切换               |
| `TC-02` | 顶栏双工作区与空间身份菜单     | 自动化 | [TC-02.md](./cases/TC-02.md) | 活跃会话轻计数徽标仅在 `activeCount > 0` 时显示（含 `runs` 与 `overview` 回退口径）      |
| `TC-03` | 顶栏双工作区与空间身份菜单     | 自动化 | [TC-03.md](./cases/TC-03.md) | Spotlight（`⌘K`）作用域/禁用态保持与右上角瘦身下拉菜单三区块职责                         |
| `TC-04` | 顶栏双工作区与空间身份菜单     | 自动化 | [TC-04.md](./cases/TC-04.md) | 菜单「当前身份」直达资料页、「系统管理…」进入系统管理及空间切换/探测动作                 |
| `TC-05` | 会话主工作区脱壳与工具栏       | 自动化 | [TC-05.md](./cases/TC-05.md) | `会话` 工作区脱壳直接渲染 `SessionsView`、单行紧凑工具栏与底部轻状态栏                   |
| `TC-06` | 会话主工作区脱壳与工具栏       | 自动化 | [TC-06.md](./cases/TC-06.md) | 会话列表/详情、历史分页、US-03 实时嵌入与 US-07 安全关闭/强杀/焦点恢复回归               |
| `TC-07` | 系统管理视图与向后兼容         | 自动化 | [TC-07.md](./cases/TC-07.md) | 两栏框架、「← 返回工作区」回退至进入前主工作区与侧栏 `overview` 摘要复用                 |
| `TC-08` | 系统管理视图与向后兼容         | 自动化 | [TC-08.md](./cases/TC-08.md) | `defaultTab: "overview"` 校验与 UI 自动回退至「空间与连接」，`console_overview` 保持可用 |
| `TC-09` | 系统管理视图与向后兼容         | 自动化 | [TC-09.md](./cases/TC-09.md) | 「空间与连接」左列表、「当前浏览」徽章、四层中文诊断、技术详情折叠区与单条/全量探测      |
| `TC-10` | 系统管理视图与向后兼容         | 自动化 | [TC-10.md](./cases/TC-10.md) | 「本地存储」4 项中文指标（含「未估算」）、比例条、部分观测告警、中文归属与折叠区         |
| `TC-11` | 系统管理视图与向后兼容         | 自动化 | [TC-11.md](./cases/TC-11.md) | 「同步与诊断」异常时间线、空间名称回退链、影响说明与原始 CID/HEAD/`mergeEvidence` 折叠区 |
| `TC-12` | 系统管理视图与向后兼容         | 自动化 | [TC-12.md](./cases/TC-12.md) | 「资料与配置」基于 `console_profile` 的 4 种状态展示与只读落点（无假编辑表单）           |
| `TC-13` | 响应式、双入口与门禁           | 自动化 | [TC-13.md](./cases/TC-13.md) | `<= 760px` 窄屏侧栏折叠为顶部导航且切换正常，MCP Apps 与 Web 双入口交互一致              |
| `TC-14` | 响应式、双入口与门禁           | 自动化 | [TC-14.md](./cases/TC-14.md) | `@ipab/system-console` 类型检查、构建、全量测试与四项覆盖率（>= 90%）全部通过            |
| `TC-15` | 真实运行态视觉、主题与响应验证 | 手工   | [TC-15.md](./cases/TC-15.md) | 真实 Daemon 下 Web 与 MCP Apps 双入口验证顶栏、会话脱壳可视高度与系统管理 4 模块         |
| `TC-16` | 真实运行态视觉、主题与响应验证 | 手工   | [TC-16.md](./cases/TC-16.md) | 宽/窄屏与浅/暗色模式对比度、无横向滚动、全键盘焦点可见性与无 Daemon token 暴露           |

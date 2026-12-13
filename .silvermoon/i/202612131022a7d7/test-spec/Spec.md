# 测试规格（索引）：US-02 方便地切换 Swarm

> **Idea ID**：`202612131022a7d7`
>
> **关联文档**：[测试范围](../test-scope/Spec.md) ·
> [需求规格](../requirements/Spec.md) · [核心设计](../technical-spec/Spec.md)

## 公共测试环境与前置条件

- 运行环境符合仓库根 `.node-version` 与 `package.json` 的
  `packageManager`（pnpm），已完成 `pnpm install`。
- 自动化单测与组件测通过 `apps/cli` 与 `bundles/system-console`
  的 Vitest 套件执行，不依赖外部真实互联网 Hub。
- 端到端与手工 GUI 验证必须使用独立临时 `--state-dir`
  与独立端口启动测试 Daemon，严禁复用、修改或关闭用户及其他会话已有的 IPAB App
  Sessions。

## 实现测试（自动化）

- **宿主层（`apps/cli`：`SystemConsoleHost` 与 Hub 默认值读取）**
  - **Swarm 登记目录与可用性观测**
    - [TC-01：Swarm 目录合并、身份消歧、七态可用性分类与读取失败不降级](./cases/TC-01.md)
  - **CLI 默认 Swarm 解析契约**
    - [TC-02：CLI 默认值四态解析（配置主源、旧版 `defaultAlias` 回退、未设置、悬空与歧义）](./cases/TC-02.md)
  - **定向探测与安全授权边界**
    - [TC-03：`refresh({ identityKeys })` 定向探测、本机/Legacy 零网络放行与最小权限脱敏校验](./cases/TC-03.md)
- **服务与 MCP 适配层（`bundles/system-console` Server / Client Port）**
  - **工具注册与双入口契约一致**
    - [TC-04：`console_swarms` 与 `console_refresh` 参数白名单校验、工具注册及客户端端口一致性](./cases/TC-04.md)
- **前端交互与状态管理层（`bundles/system-console` `ConsoleApp` /
  `SwarmSelectionProvider`）**
  - **跨页切换栏、无障碍交互与作用域区分**
    - [TC-05：全站持久 Swarm 切换栏、键盘与窄屏交互、作用域徽章及全域 Connections 高亮](./cases/TC-05.md)
  - **初始选择四态与视口隔离**
    - [TC-06：视口初始化四态呈现及视口隔离（不改 CLI 默认值、不跨视口同步、不干扰 Session）](./cases/TC-06.md)
  - **异步切换竞态隔离**
    - [TC-07：无 `AbortSignal` 依赖的单调轮次守卫（`A → B`、`A → B → A` 与后台轮询竞态隔离）](./cases/TC-07.md)
  - **不可用目标状态与定向重试**
    - [TC-08：目标离线、无权限、观测过期、未观测及不支持状态的显式保留与定向重试](./cases/TC-08.md)
  - **外部登记变动对账**
    - [TC-09：外部登记刷新后「仅改别名」「目标消失」「身份变化」三类情形的精确对账](./cases/TC-09.md)

## 部署测试（端到端／手工）

- **内置打包、全量校验与真实 GUI 双入口验收**
  - **独立隔离实例端到端验证**
    - [TC-10：内置 CAR 构建、`pnpm link-cli`、根 `pnpm check` 及独立隔离实例 Web UI 与 MCP Apps 真实 GUI 验证](./cases/TC-10.md)

# 测试范围：US-02 方便地切换 Swarm

> **Idea ID**：`202612131022a7d7`
>
> **关联文档**：[需求规格](../requirements/Spec.md) ·
> [核心设计](../technical-spec/Spec.md) ·
> [补充设计](../technical-spec/Supplemental.md)

## 实现测试（自动化）

- **宿主层（`apps/cli`：`SystemConsoleHost` 与 Hub 默认值读取）**
  - **Swarm 登记目录与可用性观测**
    - `TC-01：Swarm 目录合并、身份消歧、七态可用性分类与读取失败不降级`：验证
      `query({ kind: "swarms" })` 合并 `local`、Hub 与 Legacy
      来源，提供消歧标识与七态可用性，且登记读取失败时直接抛出结构化错误而不以仅含
      `local` 的列表掩盖（AC-01、AC-03、AC-08）。
  - **CLI 默认 Swarm 解析契约**
    - `TC-02：CLI 默认值四态解析（配置主源、旧版 defaultAlias 回退、未设置、悬空与歧义）`：验证
      `swarm.default` 与 `readRawDefaultHubSwarmAlias`
      两级读取能准确输出 `resolved`、`unset` 与
      `invalid`（含悬空与歧义）结果（AC-07）。
  - **定向探测与安全授权边界**
    - `TC-03：refresh({ identityKeys }) 定向探测、本机/Legacy 零网络放行与最小权限脱敏校验`：验证按
      `identityKeys` 精确探测 Hub、`local`/`legacy`
      零网络回退、精确内置 App CID `observe`
      授权拒绝及零凭据脱敏（AC-03、AC-05、AC-08）。
- **服务与 MCP 适配层（`bundles/system-console` Server / Client Port）**
  - **工具注册与双入口契约一致**
    - `TC-04：console_swarms 与 console_refresh 参数白名单校验、工具注册及客户端端口一致性`：验证
      `console_swarms` 注册、非法/写配置参数拒绝、`console_refresh`
      支持 `identityKeys` 及 `createMcpConsoleClient`
      双入口调用一致（AC-01、AC-08）。
- **前端交互与状态管理层（`bundles/system-console` `ConsoleApp` /
  `SwarmSelectionProvider`）**
  - **跨页切换栏、无障碍交互与作用域区分**
    - `TC-05：全站持久 Swarm 切换栏、键盘与窄屏交互、作用域徽章及全域 Connections 高亮`：验证跨
      5 个 Tab 持久原生 `<select>` 切换、键盘导航、`当前 Swarm 作用域` 与
      `本机全局范围` 徽章区分，以及 `Connections`
      全域列表保留并高亮当前项（AC-01、AC-02、AC-03）。
  - **初始选择四态与视口隔离**
    - `TC-06：视口初始化四态呈现及视口隔离（不改 CLI 默认值、不跨视口同步、不干扰 Session）`：验证
      `resolved` / `unset` / `invalid` / `catalog-error`
      四态渲染、仅首次初始化读取默认值、多视口内存隔离及零配置写入/零 Session 干预（AC-07）。
  - **异步切换竞态隔离**
    - `TC-07：无 AbortSignal 依赖的单调轮次守卫（A → B、A → B → A 与后台轮询竞态隔离）`：验证在不依赖
      `AbortSignal` 取消能力的场景下，迟到的旧成功、旧报错、旧 `finally`
      与后台轮询均不覆盖最新切换轮次（AC-04）。
  - **不可用目标状态与定向重试**
    - `TC-08：目标离线、无权限、观测过期、未观测及不支持状态的显式保留与定向重试`：验证各类异常与不可用状态下保留选中目标、展示明确原因、支持定向重试或另选，绝不静默退回或空态冒充（AC-03、AC-05）。
  - **外部登记变动对账**
    - `TC-09：外部登记刷新后「仅改别名」「目标消失」「身份变化」三类情形的精确对账`：验证目录刷新严格按
      `identityKey`
      对账，仅改别名时平滑保持选中，目标消失或身份变化时显式提示重选（AC-06）。

## 部署测试（端到端／手工）

- **内置打包、全量校验与真实 GUI 双入口验收**
  - **独立隔离实例端到端验证**
    - `TC-10：内置 CAR 构建、pnpm link-cli、根 pnpm check 及独立隔离实例 Web UI 与 MCP Apps 真实 GUI 验证`：验证内置
      Console CAR 重建、CLI 链接、全量质量门禁及在独立 `--state-dir`
      测试实例中完成 Web UI 与 MCP
      Apps 真实界面切换验证，且不触碰既有用户 Sessions（AC-01..AC-09）。

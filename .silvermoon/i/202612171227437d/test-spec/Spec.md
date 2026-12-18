# 测试规格（索引）：OS 风格的 Session 资源压力与后台回收

> Idea：`202612171227437d`；alias：`session-resource-pressure-management`。

## 公共测试环境与前置条件

- 使用仓库 `.node-version` 与 `package.json` 声明的 `pnpm`
  版本执行测试；自动化用例由 Vitest 运行并纳入 `pnpm run check`（含
  `typecheck`、`lint`、`format-check`、`test-ci` 与四项 `>= 90%`
  全局覆盖率门禁）。
- `VITEST === "true"` 下 `SessionRegistry`
  默认不自动启动后台周期内存轮询，单元测试通过确定性时钟与注入式
  `ProcessMemorySampler`
  驱动；真实进程采样与端到端测试派生真实 Node 子进程并在隔离临时 `stateDir`
  中运行。
- 部署自测使用本地构建产物与隔离
  `--state-dir`，不污染用户默认状态目录，不修改外部 `ipab-apps` / `ipab-sdk`
  仓库。

## 实现测试（自动化）

- **协议扩展与跨平台进程树内存采样**
  - [TC-01：ABI v1 后台保留与资源压力协议帧校验](./cases/TC-01.md)
  - [TC-02：跨平台进程树内存采样、宿主内存口径与降级](./cases/TC-02.md)
  - [TC-03：确定性候选排序与未知内存降级（`rankReclaimCandidates`）](./cases/TC-03.md)
- **三态分级与 Viewport 活跃性判定**
  - [TC-04：三态分类、启动附着宽限期与 `dirty`/草稿及旧 App 非豁免](./cases/TC-04.md)
  - [TC-05：MCP Per-Session Viewport 空闲清扫、被动轮询不续活与统一前台判定](./cases/TC-05.md)
- **后台保留租约（Background Retention Lease）**
  - [TC-06：App IPC 自声明、条件化能力广告与 `singleton` 独立性](./cases/TC-06.md)
  - [TC-07：Operator 保留声明、覆盖权限与 `idleTimeoutMs` 协同](./cases/TC-07.md)
- **双路径资源压力触发与槽位管理**
  - [TC-08：Quota 槽位压力回收（全部 5 个占槽入口）与增强 `MAX_SESSIONS_REACHED`](./cases/TC-08.md)
  - [TC-09：Canonical Console 专用管理槽位与只读／控制满额可用性](./cases/TC-09.md)
  - [TC-10：Opt-in 内存压力监控器：滞回状态机、冷却期、单轮预算与极端压力边界](./cases/TC-10.md)
- **有界协商到受控强杀闭环与并发仲裁**
  - [TC-11：有界协商退出、升级强杀、`uncertain` 未验证退出与 `user_close` 严格隔离](./cases/TC-11.md)
  - [TC-12：无死锁两阶段并发、原子去重合并、`lifecycleEpoch` 抢占与父子嵌入边界](./cases/TC-12.md)
- **配置、可观测性与 MCP 工具目录回归**
  - [TC-13：`session.*` 实时配置、管理面可观测性与 MCP 工具数量回归](./cases/TC-13.md)

## 部署测试（端到端／手工）

- **本机隔离 Daemon 与真实 App 进程验证**
  - [D-01：Quota 满额自动回收、Console 专用管理槽位与真实内存采样验证](./cases/D-01.md)
  - [D-02：真实 IPC 后台保留租约、Operator 干预与拒绝协商升级强杀验证](./cases/D-02.md)

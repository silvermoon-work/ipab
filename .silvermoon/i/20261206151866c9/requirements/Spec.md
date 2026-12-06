# 需求规格：IPAB 客户端系统与存储控制面 App Bundle

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` / M3-c）。

## 问题背景

在 M1（`202612060348e87a` `hub-client-mvp`）与
`20261206092069e2`（`hub-owner-ui`）落地后，Hub 侧的 Owner 运维已经具备了
`ipab hub ui` 控制台，但普通零 Kubo 客户端侧仍缺少清晰的系统与存储控制面。

用户在日常使用中需要直观理解：本机已接入哪些 Swarm、各自发现的 Hub 地址与连通/鉴权状态如何、本地缓存与显式 Pin/保留（retention）由哪些 owner 持有及占用多少空间，以及近期写入是否发生了路径级乐观锁冲突（`PATH_CONFLICT`）或自动合并。

## 目标与预期结果

1. **提供客户端侧 System / Storage Console 系统工具 App Bundle**：
   - 消费 Daemon `/v1/{store,swarms,host,daemon}` 等既有回环 API，与 Hub 侧
     `ipab hub ui` 形成清晰分工（本工具面向客户端本机状态与存储观测，不替代 Hub
     Owner 管理后台）；
   - 优先支持 MCP Apps 展示，并保留独立浏览器 Web UI 访问能力。
2. **先让客户端系统与存储状态“可解释”**：
   - **Swarm 与 Hub 连接视图**：展示已登记 Swarm 列表（含内置 `local`
     Swarm）、当前发现的 Hub 地址、连通性与鉴权健康状态、最后同步/观测到的 HEAD 与近期诊断错误；
   - **本地存储与保留视图**：展示本地块缓存与显式保留（Pin / Run history /
     Daemon sync 等 owner 归属）及空间占用，明确区分“受保护保留”与“可回收缓存”；
   - **写入冲突与同步诊断视图**：展示近期失败诊断、路径级冲突（`expectedCid`
     不匹配）与自动合并结果，帮助用户和 Agent 快速排障。
3. **高风险操作严格受控**：
   - 首期以只读观测与低风险显式刷新（如 refresh 状态）为主；
   - 删除保留、手动触发 GC、解绑 Swarm 等高风险写操作须具备独立确认与结果核验，不作为默认一键按钮；
   - 当 Daemon 本身异常时，保留 `ipab doctor`
     与 Daemon 只读状态页作为最小免 App 诊断兜底。

## 范围与非目标

### 范围

- 核心仓内新增客户端侧 System / Storage Console App Bundle。
- 面向零 Kubo Hub 客户端与内置 `local`
  Swarm 的连接、缓存、保留归属、空间占用与诊断日志观测。
- 最小受控操作边界定义与安全护栏（不暴露私钥、Bearer token 等敏感凭据）。

### 非目标

- 不重复实现 Hub 侧成员审批、Authority 管理与 Hub 运维功能（已由
  `20261206092069e2` `ipab hub ui` 覆盖）。
- 不以旧“全员 Kubo + Pivot
  Peering”拓扑作为主视图（旧拓扑仅保留必要兼容诊断提示）。
- 不在未获明确确认的情况下自动执行 GC 或清理用户显式 Pin。

## 验收标准

1. **客户端拓扑与存储状态准确可见**：在零 Kubo 客户端环境中可准确展示已接入 Swarm、发现的 Hub 端点、连通状态、本地保留 owner 分类与存储占用，且与 CLI
   / Daemon API 一致。
2. **安全边界清晰**：界面与接口不泄露任何私钥、认证凭据或 Daemon
   token；高风险操作（如若提供）需明确二次确认并回显核验结果。
3. **独立构建与展示可用**：作为标准核心仓 App Bundle 可构建为 CAR 并通过
   `ipab exec` 运行，支持 Web UI 与（若已就绪）MCP Apps 展示。

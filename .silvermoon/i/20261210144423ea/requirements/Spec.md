# 需求规格：将自托管 Hub 服务端拆分为独立 App（`@ipab/hub`）

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` /
> GA 前置架构定型）。
> 前置 Idea：`2026121014442dc4`（`retire-variables-worker-and-legacy-p2p`，已完成并合入
> `main`）。

## 问题背景

目前自托管 Hub 服务端（`hub-server.ts`、`hub-store.ts`、`ipab hub init` /
`ipab hub serve`）与面向个人设备/Agent 的客户端宿主（`@ipab/cli`）打包在同一个
`apps/cli` 包中。

随着 IPAB 正式版（GA）及 Post-GA 演进路径明确，两者在部署形态、依赖画像与演进节奏上存在本质差异：

- **客户端 CLI（`@ipab/cli` / `ipab`）**：运行在每台个人设备/Agent 机器上，包含
  `local` Swarm、Daemon MCP Server、App Bundle 运行宿主（依赖
  `@modelcontextprotocol/sdk`、`esbuild`、`liquidjs`、`skills`、`@ipab/app-sdk`
  等）、Hub Client 以及 Owner 远程管理命令。
- **Hub 服务端（`@ipab/hub` /
  `ipab-hub`）**：运行在常在线服务器/NAS/云主机上，本身依赖极轻（仅需
  `@ipab/ipfs-store`、`@ipab/bundle`
  与基础 IPLD/CAR 库）。单节点部署时它直接作为
  Swarm 的唯一中心 Hub；未来多节点演进（`backbone-hub-failover`）时亦由多个
  `ipab-hub` 实例组成 P2P 互联同步网络，按主备角色承接热备与切主，对外保持统一的
  `Hub` 产品概念。此外，Post-GA 的
  `hub-fs-api`（服务端检索索引）与无头/容器化运维能力也将持续在服务端演进。

与其在 GA 后再做破坏性命令迁移，不如放缓 GA 冻结节奏，在正式版前就把 Hub 服务端拆为独立 App，一次性定型对外包边界与命令面。

## 目标与预期结果

1. **独立的 Hub 服务端 App 与交付包**：
   - 在核心仓新增独立服务端应用（如 `apps/hub`，发布包名
     `@ipab/hub`，独立可执行命令如 `ipab-hub`），承载 `init`、`serve`
     等 Hub 服务端生命周期命令与块存储/状态机实现；
   - `@ipab/hub` 仅声明服务端所需的最小依赖，不引入 MCP
     SDK、`esbuild`、`skills`、App 运行宿主等客户端依赖。
2. **清晰的 CLI 边界（客户端 + Owner 远程管理）**：
   - `@ipab/cli` 保留 `local` Swarm、Daemon MCP Server、App 运行宿主、Hub
     Client（`swarm join` / `swarm connect` / 缓存与读写），以及
     **Owner 远程管理命令**（`hub request` / `hub member` / `hub authority` /
     `hub ui`，因 Hub 服务端不存放 Owner 私钥，Owner 通常在个人设备上远程管理）；
   - `@ipab/cli` 不再内置 Hub 服务端进程逻辑（具体过渡提示或命令边界在
     `technical-spec` 定稿）。
3. **沉淀共享协议层**：
   - 将 Hub 线缆协议、签名鉴权与路径级 UnixFS mutation 核心逻辑（原
     `hub-protocol.ts`、`swarm-fs-core.ts`、`swarm-fs-path.ts`
     等）合理归属到共享模块/包，消除 `apps/hub` 与 `apps/cli`
     的代码重复或反向耦合。
4. **完整的交付、CI 与文档闭环**：
   - `@ipab/hub`
     纳入核心仓统一构建、严格类型检查、lint、format-check、测试与四项覆盖率门槛、`publint`、package
     smoke 及 Trusted Publishing 发布链路；
   - 补齐面向“单人 2–3 台设备（Agent
     Team）”的自托管 Hub 推荐 HTTPS 接入文档（如 Cloudflare Tunnel / Tailscale
     / 反向代理）。

## 范围与非目标

### 范围

- 新增独立 Hub 服务端 App（`apps/hub` / `@ipab/hub`）并迁移 `hub-server` /
  `hub-store` 及服务端测试。
- 抽离并复用 CLI 与 Hub 之间的共享协议/FS 核心逻辑。
- 更新 `apps/cli` 命令面、依赖清单与相关集成测试。
- 更新核心仓 CI、Release validation、package smoke、发布矩阵与用户/运维文档。

### 非目标

- 不改变自托管 Hub v1 既有的 `/v1/*` 协议核心契约与“一设备一密钥”成员模型。
- 不在本 Idea 中实现 Post-GA 的 `hub-fs-api` 或
  `backbone-hub-failover`（仅为它们提供干净的独立服务端宿主）。
- 不改动已拆分外部仓库（`silvermoon`、`ipab-slides`、`ipab-incubator`）的业务功能。

## 验收标准

1. **独立安装与运行**：`@ipab/hub` 可独立打包、通过 `publint`
   与安装 smoke，并在不安装 `@ipab/cli` 的环境中独立完成 `init` 与 `serve`。
2. **CLI 与 Hub 协同闭环**：`@ipab/cli` 客户端可正常接入独立运行的 `@ipab/hub`
   完成 `join` / Owner 远程审批 / `publish` / `get` / 并发路径合并与
   `PATH_CONFLICT` 报错。
3. **依赖隔离与仓库门禁**：`@ipab/hub` 依赖树不包含客户端宿主重依赖；根
   `pnpm check`、三环境 CI 与 Release validation 完整通过。

# 需求规格：退役 `variables-worker` 并清理 CLI 旧 P2P / Kubo / Scope Variable 路径

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` / GA 前置瘦身）。

## 问题背景

单中心自托管 Hub 与零 Kubo 客户端（Idea `202612060348e87a` /
`hub-client-mvp`）已经落地，IPAB 正式版（GA）的多设备协作模型也已明确收敛为：

- 面向同一个人的 2–3 台设备（Agent
  Team：一设备一密钥，每个设备代表一个 Agent）；
- 零 Kubo 客户端通过稳定 HTTPS URL 直连自托管 Hub，不再依赖外部 Scope /
  Variable 服务（`variables-worker`）；
- 本机内置单机 `local` Swarm 与自托管 Hub Swarm 成为唯二受支持的 Swarm 形态。

当前仓库仍保留了大量历史过渡期实现：

- `bundles/variables-worker`（以及相关部署辅助
  `bundles/cf-tools`）已不再是 GA 架构组成部分；
- `apps/cli` 内仍残留庞大的旧 `pointers.service` / Scope Variable 协议、Pivot
  P2P 组网、`ipab doctor`
  托管 Kubo 下载校验与拉起代码及对应测试文档，不仅增加理解与维护负担，也会直接拖累后续将 Hub 服务端拆包为独立
  `@ipab/hub` 的模块边界清晰度。

## 目标与预期结果

1. **退役 `variables-worker` 与 `cf-tools`**：一并移除
   `bundles/variables-worker` 与强绑定它的部署辅助包
   `bundles/cf-tools`，解除仓库工作区、CI、测试与文档对两者的依赖。
2. **彻底清理 CLI 旧 P2P / Kubo / Scope Variable 路径**：
   - 移除 `apps/cli` 中基于 `pointers.service` / `pointers.apiKey` 的旧 Scope /
     Variable 客户端与配置项；
   - 移除托管 Kubo 的安装、校验、启动与 Pivot
     libp2p 组网/复制/搜索路径（同步清理 `ipab doctor`
     中托管 Kubo 检查与修复逻辑）；
   - 移除仅供旧 Scope/Variable/Pivot 使用的废弃子命令或参数，或对必要历史入口给出清晰明确的错误提示（具体策略在
     `technical-spec` 定稿）。
3. **清理核心包与 Docker E2E 遗留边界**：
   - 评估并清理 `packages/bundle`（`./pointer/*` 导出中属旧 Scope/Variable
     协议的部分，同时保留仍被 Hub / CLI 复用的基础加密与安全文件能力）及
     `packages/ipfs-store` 中仅面向托管 Kubo 的遗留引用；
   - 移除 `test/` 下 7 个依赖 `variables-worker` / Kubo / Pivot 的旧 Docker
     组网用例（`swarm-onboarding-publish`、`pivot-bridge-overlap`、`pivot-search-incremental`、`member-role-and-exclude`、`publish-cas-conflict`、`daemon-sync-assets`、`bundle-app-roundtrip`），保留
     `packages/testlab` 通用测试框架与 `test/shell-smoke` 并解耦其对
     `variables-worker` / Kubo 的依赖。
4. **保持核心能力完整无损**：
   - 内置单机 `local` Swarm、自托管 Hub（`hub` / `swarm join` / `swarm connect`
     / 块缓存与读写）、Daemon MCP Server、App 运行宿主、System Console 与 Swarm
     Explorer（Hub 版）全部保持可用并通过门禁；
   - 为下一步拆出独立 Hub App（Idea `20261210144423ea` /
     `split-hub-app`）打下干净的模块与依赖基线。

## 范围与非目标

### 范围

- 一并退役并移除 `bundles/variables-worker` 与 `bundles/cf-tools`。
- 清理 `apps/cli` 中不再需要的 Scope / Variable / Pivot / managed
  Kubo 源码、配置项与自动化测试。
- 评估并清理 `packages/bundle`（区分旧 Scope/Variable 协议导出与 Hub/CLI
  复用的通用加密/文件工具）与 `packages/ipfs-store` 的旧 Kubo 遗留引用。
- 移除 `test/` 下 7 个旧 Kubo/Pivot Docker 用例，保留 `packages/testlab` 框架与
  `test/shell-smoke` 并解除其对 `variables-worker` / Kubo 的依赖。
- 更新
  `README.md`、`CONTRIBUTING.md`、`docs/onboarding.md`、`docs/swarm-networking.md`、`docs/pointers-service.md`、`docs/release-roadmap.md`、`docs/reference.md`、`docs/agent-project.md`、`wiki/*`、`skills/ipab/references/USAGE.md`
  等直接相关文档与 Skill，使内容与清理后的真实能力一致。

### 非目标

- 本 Idea **不负责**将 Hub 服务端拆分为独立 npm 包/App（由 `20261210144423ea` /
  `split-hub-app` 单独承接）。
- 不改动自托管 Hub v1 的 `/v1/*` HTTP 协议、成员模型（一设备一密钥）或 `local`
  Swarm 语义。
- 不在本 Idea 中重写或新增面向自托管 Hub 的 Docker E2E 场景（保留 `testlab`
  框架与 `shell-smoke` 即可）。
- 不在本 Idea 中引入新的 Post-GA 能力（如 `hub-fs-api`、`backbone-hub-failover`
  或离线写入同步队列）。

## 验收标准

1. **旧服务与旧代码清理完成**：仓库中不再包含 `bundles/variables-worker`、
   `bundles/cf-tools`、7 个旧 Kubo/Pivot Docker 用例及 CLI 内旧
   `pointers.service` / Scope Variable / Pivot / managed Kubo
   运行时路径；`packages/bundle`、`packages/ipfs-store`、`packages/testlab`
   及文档中无死代码或悬空引用。
2. **零 Kubo 客户端与 `local` / Hub 闭环完好**：`ipab doctor`、`local`
   Swarm 全套读写/运行/搜索/MCP
   Apps、自托管 Hub 接入与读写/冲突/控制面功能、`packages/testlab` +
   `test/shell-smoke` 全部通过自动化测试。
3. **仓库门禁全绿**：根 `pnpm check`（含
   `typecheck`、`lint`、`format-check`、`test`、四项覆盖率门槛及 `build` /
   `lint-package`）在清理后完整通过。

# 需求规格：IPAB 正式版发布总追踪（GA Release Roadmap）

## 问题背景

IPAB 核心能力已趋于稳定，正从早期 `0.1.0-rc.x`
验证阶段迈向首个正式版（GA）。正式版目标定位为：

> **面向 Human／Agent 协作的分布式 Artifact 运行与共享底座：核心提供机制，系统应用提供控制面，扩展提供领域能力。**

正式版发布涉及核心仓瘦身与独立生态拆仓、单中心自托管 Hub 与去 Kubo 客户端网络拓扑改造、`@ipab/open-sdk`
引入 MCP Apps、系统控制面 App
Bundles 补齐，以及跨设备端到端验收等多个子任务。本 Idea 作为总追踪入口，统一关联并追踪各 Milestone 对应的子 Idea、依赖关系与最终正式版发布准入条件。

## 目标与预期结果

1. **统一追踪所有 GA 前置 Milestone 与子 Idea**：明确每个 Milestone 的归属 Idea、完成状态与依赖顺序，避免碎片化遗漏。
2. **完成核心仓与外部生态的稳定解耦与同步升级**：核心 7 个 npm 交付包（`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/web-app-sdk`、`@ipab/bundle-viewer-sdk`、`@ipab/open-sdk`、`@ipab/cli`）发布正式版，三大独立仓库（`silvermoon-work/silvermoon`、`silvermoon-work/ipab-slides`、`silvermoon-work/ipab-incubator`）同步升级并验证通过。
3. **完成面向普通用户的零 Kubo 跨设备端到端正式版验收**：在真实跨设备环境中验证“接入自托管 Hub
   → 按需读取与本地 CID 校验 → MCP Apps /
   Web 协作编辑 → 路径级乐观锁并发发布 → 另一设备读取校验”及全部关键异常路径。

## 关联 Milestone 与子 Idea 索引

| Milestone   | 内容                                                                                     | 关联 Idea（ID / Alias）                                | 当前状态                           |
| ----------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------- |
| **M0**      | SDK 交付化、`-sdk` 命名统一与前置拆仓（`silvermoon` / `ipab-slides` / `ipab-incubator`） | 无单独 Idea（已于 `e87d5c5d` 合入 `main` 并发布 `rc`） | 已完成                             |
| **M1**      | 单中心自托管 Hub 与去 Kubo 客户端（MVP）                                                 | `202612060348e87a`（`hub-client-mvp`）                 | 已验收并合入 `main`                |
| **M2**      | `@ipab/open-sdk` 引入 MCP Apps 支持（最小闭环）                                          | `202612061518b5b5`（`open-sdk-mcp-apps`）              | 草案（待进入 `requirements` 确认） |
| **M3-a**    | 面向 Swarm Owner 的 Hub 运维 Web UI（`ipab hub ui`）                                     | `20261206092069e2`（`hub-owner-ui`）                   | 已验收并合入 `main`                |
| **M3-b**    | IPAB Runtime 与 Session 控制面 App Bundle                                                | `2026120615186771`（`runtime-session-console`）        | 草案（待进入 `requirements` 确认） |
| **M3-c**    | IPAB 客户端系统与存储控制面 App Bundle                                                   | `20261206151866c9`（`client-system-console`）          | 草案（待进入 `requirements` 确认） |
| **M3-d**    | Swarm Explorer 适配自托管 Hub 发现与只读浏览                                             | `202612061518bf1a`（`swarm-explorer-hub`）             | 草案（待进入 `requirements` 确认） |
| **M4**      | 正式版冻结、跨设备端到端验收、正式版 npm 发布与外部三仓升级                              | 由本总 Idea（`ga-release-roadmap`）统筹收敛            | 待前置 Milestone 完成              |
| **Post-GA** | 自托管 Hub 文件系统与检索 API 层（FS API）                                               | `2026120607228415`（`hub-fs-api`）                     | 草案（正式版之后）                 |
| **Post-GA** | 骨干网 P2P 同步灾备与中心 Hub 安全切换                                                   | `2026120604142a25`（`backbone-hub-failover`）          | 草案（正式版之后）                 |

路线图说明文档同步维护于 `docs/release-roadmap.md`。

## 范围与非目标

### 范围

- 统筹追踪 M0–M4 所有正式版前置子 Idea 的状态与准入依赖。
- 定义并执行 M4 正式版冻结、跨设备端到端验收（含异常路径）、7 个核心包正式版发布（`latest`
  通道）以及三个外部仓库的升级验收。

### 非目标

- 本总 Idea 不替代各子 Idea 自身的需求讨论、技术调研、实现与测试规格；各子项由其独立 Idea 闭环交付。
- 不将 Post-GA 的自托管 Hub 文件系统与检索 API 层（`2026120607228415` /
  `hub-fs-api`）及多骨干节点 P2P 同步灾备与中心切换（`2026120604142a25` /
  `backbone-hub-failover`）作为首个正式版的阻断条件。
- 不在正式版前把完整分布式操作系统的所有高风险管理操作一次性塞入控制面。

## 验收标准

1. **所有 GA 前置子 Idea 完成并合入
   `main`**：M1（`hub-client-mvp`，已完成）、M2（`open-sdk-mcp-apps`）与 M3（`hub-owner-ui`、`runtime-session-console`、`client-system-console`、`swarm-explorer-hub`）全部完成
   `deployment` 验收并合入 `silvermoon-work/ipab` 的 `main`。
2. **核心仓精确 SHA 验证通过**：正式版冻结提交通过 `ci.yaml` 三矩阵及
   `release-validation.yaml` 全量验证（含 90% 覆盖率门槛与 7 包安装 smoke）。
3. **零 Kubo 跨设备与异常路径验收通过**：完整跑通“零 Kubo 客户端 → 自托管 Hub
   → 按需读取与 CID 校验 → MCP Apps /
   Web 协作编辑 → 路径级乐观锁并发发布（自动合并 + 同路径冲突）→ 另一零 Kubo 设备校验”，并覆盖 Hub 离线、CID 校验失败、保存/Finish 失败、Session 取消、Host 不支持 MCP
   Apps 降级等异常路径。
4. **正式版交付与生态同步**：7 个核心包按依赖顺序完成授权 Trusted
   Publishing 发布，且 `silvermoon`、`ipab-slides`、`ipab-incubator`
   三个独立仓库升级至正式版核心包并全部跑绿 CI。

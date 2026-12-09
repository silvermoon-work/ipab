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

2026-12-09 事实校准：本总 Idea 的 `events.jsonl` 仍只有 `created` 与
`setAlias`，
当前仍是未提交／未接受的 `requirements` 草案；下表不代表阶段推进或 M4 已验收。

| Milestone   | 内容                                                                                     | 关联 Idea（ID / Alias）                                            | 当前状态                              |
| ----------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------- |
| **M0**      | SDK 交付化、`-sdk` 命名统一与前置拆仓（`silvermoon` / `ipab-slides` / `ipab-incubator`） | 无单独 Idea（已于 `e87d5c5d` 合入 `main` 并发布 `rc`）             | 已完成                                |
| **M1**      | 单中心自托管 Hub 与去 Kubo 客户端（MVP）                                                 | `202612060348e87a`（`hub-client-mvp`）                             | 已验收并合入 `main`                   |
| **M2**      | `@ipab/open-sdk` 引入 MCP Apps 支持（最小闭环）                                          | `202612061518b5b5`（`open-sdk-mcp-apps`）                          | 已获用户 `deployment` 接受            |
| **M3-a**    | 面向 Swarm Owner 的 Hub 运维 Web UI（`ipab hub ui`）                                     | `20261206092069e2`（`hub-owner-ui`）                               | 已验收并合入 `main`                   |
| **M3-b**    | IPAB Runtime 与 Session 控制面 App Bundle                                                | `2026120615186771`（`runtime-session-console`）                    | 已 `abandon`，并入 M3-c，不再独立阻断 |
| **M3-c**    | 统一 IPAB System Console（含 Runtime／Session 与系统／存储控制面）                       | `20261206151866c9`（`system-console`，原 `client-system-console`） | 已获用户 `deployment` 接受            |
| **M3-d**    | Swarm Explorer 适配自托管 Hub 发现与只读浏览                                             | `202612061518bf1a`（`swarm-explorer-hub`）                         | 已获用户 `deployment` 接受            |
| **M4**      | 正式版冻结、跨设备端到端验收、正式版 npm 发布与外部三仓升级                              | 由本总 Idea（`ga-release-roadmap`）统筹收敛                        | RC 已发布，尚未整体验收               |
| **Post-GA** | 自托管 Hub 文件系统与检索 API 层（FS API）                                               | `2026120607228415`（`hub-fs-api`）                                 | 草案（正式版之后）                    |
| **Post-GA** | 骨干网 P2P 同步灾备与中心 Hub 安全切换                                                   | `2026120604142a25`（`backbone-hub-failover`）                      | 草案（正式版之后）                    |

路线图说明文档同步维护于 `docs/release-roadmap.md`。

配套 `daemon-mcp-server`（`202612071003a689`）与 `explorer-focus-context`
（`202612080842b80a`）也已获用户 `deployment` 接受；以上以各子 Idea 当前
`events.jsonl`
及部署台账为源，入口见[路线图](../../../../docs/release-roadmap.md)。

当前核心仓准确 SHA `bba7bd962244e786a5fec7dd29ad44d815592882` 的
[CI](https://github.com/silvermoon-work/ipab/actions/runs/48152852612) 与
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/48152853935)
在默认 Node 26.14.0、22.20.0、24.11.1 三环境及聚合检查全部成功，包含四项
90% 覆盖率、E2E 与七包安装 smoke。
已按序发布 Store rc.9、Bundle／Builder rc.13、Open SDK rc.2、CLI rc.19
（均为 `0.1.0-rc.n`），另两个 SDK 复用 rc.0；仅 `rc`，`latest` 未动。
完整发布记录见 [README](../../../../README.md)。
上述事实不替代最新 RC 同一 SHA／App CID 的双零 Kubo 设备完整闭环与异常路径验收；
三外仓仍主要使用 CLI rc.16／Bundle rc.11／Store rc.7／Open SDK rc.0，
旧组合 CI 绿不算新组合验证。M4 详细证据边界见路线图。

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
   `main`**：M1（`hub-client-mvp`）、M2（`open-sdk-mcp-apps`）与 M3（`hub-owner-ui`、`system-console`、`swarm-explorer-hub`）完成
   `deployment` 验收并合入 `silvermoon-work/ipab` 的 `main`；
   `runtime-session-console` 已废弃并由统一 `system-console`
   承接，不再要求独立交付。
2. **核心仓精确 SHA 验证通过**：正式版冻结提交通过 `ci.yaml` 三矩阵及
   `release-validation.yaml` 全量验证（含 90% 覆盖率门槛与 7 包安装 smoke）。
3. **零 Kubo 跨设备与异常路径验收通过**：完整跑通“零 Kubo 客户端 → 自托管 Hub
   → 按需读取与 CID 校验 → MCP Apps /
   Web 协作编辑 → 路径级乐观锁并发发布（自动合并 + 同路径冲突）→ 另一零 Kubo 设备校验”，并覆盖 Hub 离线、CID 校验失败、保存/Finish 失败、Session 取消、Host 不支持 MCP
   Apps 降级等异常路径。
4. **正式版交付与生态同步**：7 个核心包按依赖顺序完成授权 Trusted
   Publishing 发布，且 `silvermoon`、`ipab-slides`、`ipab-incubator`
   三个独立仓库升级至正式版核心包并全部跑绿 CI。

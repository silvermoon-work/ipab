# 需求规格：IPAB 正式版发布总追踪（GA Release Roadmap）

## 问题背景

IPAB 核心能力已完成架构瘦身、自托管 Hub 拆包与 15 顶层命令重构，正从
`0.1.0-rc.x` 阶段迈向首个正式版（预期 `0.1.0` GA）。正式版目标定位为：

> **面向 Human／Agent 协作的分布式 Artifact 运行与共享底座：核心提供机制，系统应用提供控制面，扩展提供领域能力。**

正式版发布涉及核心仓瘦身与独立生态拆仓、单中心独立自托管 Hub（`@ipab/hub`）与去
Kubo 客户端网络拓扑改造、`@ipab/open-sdk` 引入 MCP Apps、系统控制面 App
Bundles 补齐、远程 Hub 离线只读与三方合并冲突提示、15 顶层 CLI 命令体系收敛，以及最终的零
Kubo 双设备跨机端到端验收。本 Idea 作为总追踪入口，统一关联并追踪各 Milestone
对应的子 Idea、依赖关系与最终正式版发布准入条件。

## 目标与预期结果

1. **统一追踪所有 GA 前置 Milestone 与子 Idea**：明确每个 Milestone
   及多设备前置收口子 Idea 的归属、完成状态与依赖顺序，避免碎片化遗漏。
2. **完成核心仓与外部生态的稳定解耦与同步升级**：核心 **10 个**
   npm 交付包（内核、协议与宿主：`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol`、`@ipab/hub`、`@ipab/cli`；App
   SDK：`@ipab/app-sdk`、`@ipab/mcp-apps-sdk`、`@ipab/open-sdk`、`@ipab/web-app-sdk`；原
   `@ipab/bundle-viewer-sdk` 已在 Phase 3 下线移除）按依赖顺序发布正式版（预期
   `0.1.0`，`latest`
   通道），三大独立仓库（`silvermoon-work/silvermoon`、`silvermoon-work/ipab-slides`、`silvermoon-work/ipab-incubator`）同步升级并验证通过。
3. **锁定 GA 正式版多设备与人机协作产品口径**：
   - **定位与品牌**：**InterPlanetary Artifact Bench**（面向人与 Agent
     共同创作的内容寻址工作台），以不可变 Bundle 为内容载体；
   - **身份模型**：维持“一设备一密钥”（Ed25519），不引入“人”的身份抽象；
   - **离线与 `local` 语义**：Hub
     离线时仅支持本机已验证缓存的只读回退，写入必须在线连 Hub；
   - **Open App 统一 `save`/`close` 生命周期**：唯一显式确认动词
     **`save`**（产出不可变
     Checkpoint 并推进 `confirmedCid`；有可写 Swarm
     URI 时直接 CAS 写回远端，冲突不推进
     `confirmedCid`）与唯一优雅退出 **`close`**（未确认草稿不泄漏为最终
     `outputCid`，支持 Detached 空闲回收与 Hot
     Exit 草稿保护）；本地运行产出仍挂载至
     `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`，支持直接
     `fs publish <name> <local-cid-or-ipab-uri>` 发布至远端 Hub；
   - **并发冲突体验**：保持路径级自动合并 + `PATH_CONFLICT`（退出码
     `3`），提供面向 AI
     的 L1 Three-Way Merge 三方 CID（`baseCid` / `oursCid` / `theirsCid`）及
     `--json` / MCP 结构化透传；
   - **独立 Hub 运维边界**：自托管 Hub 服务端以 `@ipab/hub`（`ipab-hub init` /
     `ipab-hub serve`）独立无头运行，`@ipab/cli`
     客户端与 Owner 远程管理命令统一归入 `ipab swarm`。
4. **完成面向普通用户的零 Kubo 双设备跨机端到端验收**：在统一 `rc.23`
   精确基线的真实双设备跨机环境中，验证“接入独立自托管 Hub
   → 按名称定位与按需拉块 + 本地 CID 自校验 → Remote Hub `binding` 自动解析 +
   MCP Apps / Web 协作编辑显式 `save`（CAS 写回与冲突保护）与优雅 `close`
   → 路径级并发发布（自动合并 + 同路径 `PATH_CONFLICT --json`
   含三方 CID）→ 另一零 Kubo
   冷缓存设备取回校验”及全部 6 项异常路径。
5. **完成对外宣传文案与 `README.md`
   定稿**：面向正式版（`0.1.0`）外部用户与开发者，完成核心仓
   `README.md`
   终稿与对外发布宣传文案（确保定位、核心卖点、安装与快速上手示例、10
   包生态版图准确一致）。

## 关联 Milestone 与子 Idea 索引

2026-12-14 事实校准：本总 Idea 的 `events.jsonl` 当前仅有 `created` 与
`setAlias`，处于 `requirements` 待提交／待接受状态；下表对齐
`origin/main`（`rc.23` 基线 `e23eb24d`）已发生事实，不代表 M4 已完成验收。

| Milestone   | 内容                                                                                          | 关联 Idea（ID / Alias）                                                                            | 当前状态                                |
| ----------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------- |
| **M0**      | SDK 交付化、`-sdk` 命名统一与前置拆仓（`silvermoon` / `ipab-slides` / `ipab-incubator`）      | 无单独 Idea（已于 `e87d5c5d` 合入 `main` 并发布 `rc`）                                             | 已完成                                  |
| **M1**      | 单中心自托管 Hub 与去 Kubo 客户端（MVP）                                                      | `202612060348e87a`（`hub-client-mvp`）                                                             | 已验收并合入 `main`                     |
| **M2**      | `@ipab/open-sdk` 引入 MCP Apps 支持与常驻 Daemon MCP Server                                   | `202612061518b5b5`（`open-sdk-mcp-apps`）、`202612071003a689`（`daemon-mcp-server`）               | 已获用户 `deployment` 接受并合入 `main` |
| **M3-a**    | 面向 Swarm Owner 的 Hub 运维 Web UI                                                           | `20261206092069e2`（`hub-owner-ui`）                                                               | 已验收并合入 `main`                     |
| **M3-b**    | IPAB Runtime 与 Session 控制面 App Bundle                                                     | `2026120615186771`（`runtime-session-console`）                                                    | 已 `abandon`，并入 M3-c，不再独立阻断   |
| **M3-c**    | 统一 IPAB System Console 及其交互迭代（US-01 / US-02 / US-04）                                | `20261206151866c9`（`system-console`）、`202612131022a7d7`、`2026121313196673`、`2026121401347cb2` | 已获用户 `deployment` 接受并合入 `main` |
| **M3-d**    | Swarm Explorer 适配自托管 Hub 与焦点上下文                                                    | `202612061518bf1a`（`swarm-explorer-hub`）、`202612080842b80a`（`explorer-focus-context`）         | 已获用户 `deployment` 接受并合入 `main` |
| **M4 前置** | 退役 `variables-worker` 与清理旧 P2P / managed Kubo 路径                                      | `2026121014442dc4`（`retire-variables-worker-and-legacy-p2p`）                                     | 已验收并合入 `main`                     |
| **M4 前置** | 拆分独立无头 Hub（`@ipab/hub`）与共享协议包（`@ipab/hub-protocol`），核心仓交付包定型为 10 个 | `20261210144423ea`（`split-hub-app`）                                                              | 已验收并合入 `main`                     |
| **M4 前置** | Daemon 远程 Hub Swarms 支持（含 `PATH_CONFLICT` 三方合并 CID 与已验证缓存离线只读回退）       | `20261211062292ca`（`daemon-remote-hub-swarms`）                                                   | 已验收并合入 `main`                     |
| **M4 前置** | CLI 15 顶层入口命令体系重构、文档与 Skill 对齐                                                | `2026121109584d8f`（`cli-command-redesign`）                                                       | 已验收并合入 `main`                     |
| **M4 前置** | MCP Apps 沙箱嵌入式子视图与 Daemon `/ui/r` 静态资源薄壳宿主                                   | `2026121202149c3f`（`mcp-apps-esm-viewer`）、`2026121208140707`（`mcp-shell-http-host`）           | 已获用户 `deployment` 接受并合入 `main` |
| **M4 前置** | Open SDK 统一 `save`/`close` 生命周期、Hot Exit 草稿与原生多模态 I/O                          | `2026121208466388`（`open-sdk-save-lifecycle-and-drafts`）、`20261213161724c8`（multimodal）       | 已获用户 `deployment` 接受并合入 `main` |
| **M4**      | 零 Kubo 双设备跨机终验、正式版（预期 `0.1.0`）冻结发布与外部三仓升级验收                      | 由本总 Idea（`ga-release-roadmap`）统筹收敛                                                        | `rc.23` 就位，待终验与 GA 冻结          |
| **Post-GA** | 自托管 Hub 文件系统与检索 API 层（FS API）                                                    | `2026120607228415`（`hub-fs-api`）                                                                 | 草案（正式版之后）                      |
| **Post-GA** | 骨干网 P2P 同步灾备与中心 Hub 安全切换                                                        | `2026120604142a25`（`backbone-hub-failover`）                                                      | 草案（正式版之后）                      |

路线图说明文档同步维护于 `docs/release-roadmap.md`。

当前核心仓 `rc.23` 精确基线 `e23eb24da818b568ed5db174905d77beaa2e7d29` 已通过
[CI](https://github.com/silvermoon-work/ipab/actions/runs/49227300066) 与
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/49227303801)
全部检查，对应 10 个核心 RC 包组合（仅 `rc` dist-tag，`latest` 未动）：

- `rc.23`
  批次：`@ipab/mcp-apps-sdk@0.1.0-rc.2`、`@ipab/open-sdk@0.1.0-rc.5`、`@ipab/cli@0.1.0-rc.23`
- 复用既有：`@ipab/ipfs-store@0.1.0-rc.9`、`@ipab/bundle@0.1.0-rc.13`、`@ipab/bundle-builder@0.1.0-rc.13`、`@ipab/hub-protocol@0.1.0-rc.1`、`@ipab/hub@0.1.0-rc.1`、`@ipab/app-sdk@0.1.0-rc.0`、`@ipab/web-app-sdk@0.1.0-rc.1`

上述自动化与 RC 发布事实不替代基于同一精确基线的零 Kubo 双设备跨机完整闭环与 6 项异常路径实测，也不替代外部三仓升级验证。

## 范围与非目标

### 范围

- 统筹追踪 M0–M4 及多设备前置子 Idea 的状态与准入依赖。
- 定义并执行 M4 零 Kubo 双设备跨机端到端验收（含 6 项异常路径）、正式版（预期
  `0.1.0`）冻结、10 个核心包逐包授权发布（`latest`
  通道）以及三个外部仓库的升级验收。

### 非目标

- 本总 Idea 不替代各子 Idea 自身的需求讨论、技术调研、实现与测试规格；各子项由其独立 Idea 闭环交付。
- 不将 Post-GA 的自托管 Hub 文件系统与检索 API 层（`2026120607228415` /
  `hub-fs-api`）及多骨干节点 P2P 同步灾备与中心切换（`2026120604142a25` /
  `backbone-hub-failover`）作为首个正式版的阻断条件。
- 不在首个正式版引入多人/多团队治理体系或“人”级身份抽象，不把完整分布式操作系统的所有高风险管理操作一次性塞入控制面。

## 验收标准

1. **所有 GA 前置子 Idea 完成并合入
   `main`**：M1–M3 及 M4 前置子 Idea（`retire-variables-worker-and-legacy-p2p`、`split-hub-app`、`daemon-remote-hub-swarms`、`cli-command-redesign`）均已完成验收并合入
   `silvermoon-work/ipab` 的 `main`；`runtime-session-console` 已废弃并由统一
   `system-console` 承接，不再要求独立交付。
2. **零 Kubo 双设备跨机主链路与 6 项异常路径验收通过**：在统一基线（`@ipab/hub@0.1.0-rc.1` +
   `@ipab/cli@0.1.0-rc.23`，精确 SHA
   `e23eb24d`，独立 Hub 主机 + 两台零 Kubo、独立身份、冷缓存设备）完整跑通主链路（接入 Hub
   → 按名称定位与按需拉块 + 本地 CID 校验 → Remote Hub `binding` 自动解析打开 +
   MCP Apps / Web 协作编辑显式 `save`（CAS 写回与冲突保护）与优雅 `close`
   → 路径级并发发布含不同路径自动合并与同路径 `PATH_CONFLICT --json` 含
   `baseCid`/`oursCid`/`theirsCid`
   → 设备 B 冷缓存取回并校验 CID/字节/格式）及全部 6 项异常路径（Hub 离线已验证缓存只读回退与写拒绝、CID 损坏拒收不缓存、同路径冲突无部分覆盖、`save`
   失败/冲突不推进 `confirmedCid` 且可重试、未保存草稿直接 `close`
   无终态提交、非 MCP Apps Host 纯文本/Web 降级），并保留可核查验收证据。
3. **对外宣传文案与 `README.md` 定稿**：完成核心仓 `README.md`
   正式版定稿及对外发布宣传文案，确保与 15 顶层命令体系、零 Kubo 自托管 Hub
   及 10 包生态版图一致。
4. **核心仓正式版冻结精确 SHA 验证通过**：正式版（预期 `0.1.0`）冻结提交合入
   `main` 前后均通过 `CI` 三矩阵及 `Release validation`
   三环境与聚合验证（含四项 90% 覆盖率门槛与 10 包安装 smoke）。
5. **正式版逐包授权交付与三外仓生态同步**：10 个核心包按依赖顺序完成显式授权的 Trusted
   Publishing 发布（`latest`），且 `silvermoon`、`ipab-slides`、`ipab-incubator`
   三个独立仓库升级至正式版核心包并全部跑绿 CI。

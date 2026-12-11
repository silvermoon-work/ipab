# IPAB 正式版路线图与仓库拆分

## 定位

**IPAB 是面向 Human／Agent 协作的分布式 Artifact 运行与共享底座：核心提供机制，系统应用提供控制面，扩展提供领域能力。**

延续
[Vision](../VISION.md)，Artifact 仍是协作与交接的中心，App 是理解、展示和操作 Artifact 的方法。

## 仓库版图（1 核心 + 3 外部仓）

正式版前已完成代码库减法拆分，外围仓库全部通过已发布的 `@ipab/*`
npm 包独立构建与验证，不再引用核心仓源码路径。

| 仓库                                                                                  | 定位                                                                                                    | 主要成员                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`silvermoon-work/ipab`](https://github.com/silvermoon-work/ipab)（核心仓）           | 内核协议、存储、CLI/Daemon、独立自托管 Hub、App 标准 SDK、系统控制面工具 App 与核心自测闭环（Test Lab） | **核心与 CLI / Hub**：`packages/ipfs-store`、`packages/bundle`、`packages/bundle-builder`、`packages/hub-protocol`、`apps/hub`、`apps/cli`<br>**App SDK**：`packages/app-sdk`（Layer 0）、`packages/mcp-apps-sdk`（Layer 1）、`packages/open-sdk`（Layer 2 纯单轨）、`packages/web-app-sdk`（独立本地 Web App）<br>**引导与脚手架**：`skills/ipab`、`templates/{node,web-app}`、`examples/{agent-skill,note-type}`<br>**系统控制面与样例**：`bundles/system-console`、`bundles/swarm-explorer`、`bundles/template-viewer`、`bundles/open-note`<br>**自测闭环**：`packages/testlab`、`test/shell-smoke`、`bundles/testcase-{template,viewer}` |
| [`silvermoon-work/silvermoon`](https://github.com/silvermoon-work/silvermoon)         | 通用 Check 协议/SDK/Viewer 与 Silvermoon 工作流                                                         | `packages/check-spec`、`packages/check-sdk`、`bundles/check-viewer`、`templates/check`、`examples/check-spec`、`silvermoon/*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| [`silvermoon-work/ipab-slides`](https://github.com/silvermoon-work/ipab-slides)       | 开放 HTML Slides 协议、模板与协作应用                                                                   | `packages/slides-spec`、`bundles/slides-templates`、`bundles/slides-app`、`bundles/slide-template-viewer`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| [`silvermoon-work/ipab-incubator`](https://github.com/silvermoon-work/ipab-incubator) | 领域 App Bundles 孵化器（成熟后毕业单开仓库）                                                           | `bundles/bug-app`、`bundles/weekly-draft-editor`、`bundles/markdown-reader`、`bundles/office-opener`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### 核心仓 npm 交付包（共 10 个）

- 内核、协议与宿主：`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol`、`@ipab/hub`、`@ipab/cli`
- App 标准 SDK：`@ipab/app-sdk`（Layer 0）、`@ipab/mcp-apps-sdk`（Layer
  1）、`@ipab/open-sdk`（Layer 2 纯单轨）、`@ipab/web-app-sdk`（独立本地 Web
  App）
- 注：原 `@ipab/bundle-viewer-sdk` 与 `templates/bundle-viewer` 已在 App
  SDK 分层 Phase 3 下线移除，只读查看 Content Bundle 统一走 `@ipab/open-sdk`。

## 里程碑规划

总追踪 Idea：`202612061518501a`（`ga-release-roadmap`）。

2026-12-09 状态校准：本总 Idea 的事件仍只有 `created` 与 `setAlias`，
`requirements` 尚未提交／接受；以下更新仅对齐已发生事实，不推进阶段。
核心仓当前 RC 发布与准确 SHA 的 CI 证据见
[README](../README.md#rc19-与-ga-准备现状2026-12-09)；
M4 尚未整体验收，不能由子 Idea 的接受或自动化检查通过推导为 GA 已完成。

### M0：SDK 交付化与前置拆仓（已完成）

- 将 `@ipab/web-app` → `@ipab/web-app-sdk`、`@ipab/bundle-viewer` →
  `@ipab/bundle-viewer-sdk` 统一为 `-sdk` 后缀，并与 `@ipab/open-sdk`
  一并纳入核心 npm 交付清单；
- 完成 `silvermoon`、`ipab-slides`、`ipab-incubator`
  三个独立仓库拆分与迁移，移除 CLI 对 `templates/check` 的内置 seed 耦合；
- 在精确主分支提交 `e87d5c5d991d97c2166f6911022b21cd28fd6218`
  通过日常 CI 与三环境 Release validation 后，按依赖顺序完成 4 包 Trusted
  Publishing（`@ipab/web-app-sdk@0.1.0-rc.0`、`@ipab/bundle-viewer-sdk@0.1.0-rc.0`、`@ipab/open-sdk@0.1.0-rc.0`、`@ipab/cli@0.1.0-rc.16`），三个新仓均已生成独立
  `pnpm-lock.yaml` 并跑绿三矩阵 CI。

### M1：网络拓扑内核改造（已完成）

- **单中心自托管 Hub 与去 Kubo 客户端 MVP**（Idea `202612060348e87a` /
  `hub-client-mvp`，**已完成并合入 `main`**）：
  - 落地自托管 Hub v1 服务端（`hub init` / `hub serve`）、零 Kubo Hub
    客户端、按需拉块与本地 CID 自验证、路径级乐观锁（`--expect` /
    `PATH_CONFLICT`）与互不重叠路径自动合并，并完成本地与跨机 `tuanzi`
    隔离实测；
- 视 Hub 地址发现最终收敛情况，评估 `bundles/variables-worker` 与
  `bundles/cf-tools` 的后续归属。

### M2：MCP Apps 最小闭环（Idea `202612061518b5b5` / `open-sdk-mcp-apps`，已完成并合入 `main`）

- 在 `@ipab/open-sdk` 同包内新增面向 MCP
  Apps 优先的独立子路径（`@ipab/open-sdk/mcp-apps`、`@ipab/open-sdk/mcp-apps/view`，保留既有根导出向后兼容），支持
  `ui://` 资源声明与读取、`_meta.ui` 双键与
  `visibility`、上下文共振（`ui/update-model-context`）、受控轮询与
  `ui/resource-teardown` 生命周期解耦，以及纯文本/`structuredContent`
  无损回退与独立 Web UI 保留；
- 最初的动态前缀桥接已由 **常驻 Daemon MCP Server**（Idea `202612071003a689` /
  `daemon-mcp-server`）取代，且已获用户 `deployment` 接受：
  `ipab mcp` 现为认证回环 Daemon `/mcp` 的极薄 stdio 代理，使用静态七域工具、
  `session_open` / `session_exec` / `session_call` / `session_close` 等 Session
  入口与统一 `ui://ipab/session-host`
  容器；断开宿主仅脱管，不隐式保存或关闭 App。
  当前行为见 [Open App 文档](open-app.md#mcp-apps-and-ipab-mcp-stdio-bridge)与
  [Daemon 部署台账](../.silvermoon/i/202612071003a689/deployment/Ledger.md)；
- 完成 `bundles/open-note`（读写 + Markdown 分块共振 + 原子 `expectedRevision`
  冲突检测 + 会话结束只读快照优雅收尾）与
  `bundles/testcase-viewer`（只读 Format + MCP
  Apps + 双模式 Web 兼容）改造，并在真实 VS Code Copilot
  Chat 宿主中完成端到端验收。

### M3：补齐系统控制面 App Bundles（已完成用户部署验收）

按“先让系统可解释，再让系统可操作”的原则，在核心仓补齐系统控制面（优先支持 MCP
Apps，保留 Web 回退）：

1. **Hub Owner 运维控制台**（Idea `20261206092069e2` /
   `hub-owner-ui`，**已完成并合入 `main`**）：面向 Swarm Owner 的回环 Web
   UI（`ipab hub ui`，覆盖 Overview / Members / Requests / Authority）。
2. **Runtime / Session Console**（Idea `2026120615186771` /
   `runtime-session-console`）已 `abandon`，原因是并入统一 System Console，
   **不是尚未完成的独立 GA 前置项**。
3. **统一 IPAB System Console**（Idea `20261206151866c9` / `system-console`，原
   `client-system-console`，**已获用户部署接受**）：
   合并运行／Session 与客户端系统／存储控制面，覆盖运行历史与日志、
   Hub 连接、本地缓存及保留归属、路径冲突诊断和显式受控关闭。
   入口为 `ipab exec system-console` 或 MCP `session_exec`；
   [部署台账](../.silvermoon/i/20261206151866c9/deployment/Ledger.md)记录各项真实自测与验收基线。
4. **Swarm Explorer 适配自托管 Hub**（Idea `202612061518bf1a` /
   `swarm-explorer-hub`，**已获用户部署接受**）：适配自托管 Hub 发现与块层只读浏览（后续可按需接入 Post-GA 的
   `hub-fs-api`），区分“当前查看的不可变快照”与“最近观测的远端
   HEAD”，明确区分 FS binding 与 Artifact 版本链、本机保留状态。
   [部署台账](../.silvermoon/i/202612061518bf1a/deployment/Ledger.md)记录真实回环 Hub、
   Daemon 与内置 CAR 验证；后续焦点上下文
   `202612080842b80a`（`explorer-focus-context`）也已获用户部署接受，
   见其[部署台账](../.silvermoon/i/202612080842b80a/deployment/Ledger.md)。

上述状态以各 Idea 的 `events.jsonl` 中匹配当前部署目录的
`accept`（`authority: "user"`）为准；台账中的原验收指引不是当前仍待接受的结论。

> 兜底原则：Daemon 或系统应用本身异常时，仍须保留最小免 App 的诊断入口（`ipab doctor`
> / Daemon 本地只读状态页）。

### M4：正式版冻结与零 Kubo 跨设备验收（由 `202612061518501a` / `ga-release-roadmap` 统筹）

**当前状态：放缓 GA 冻结，先完成两项架构瘦身与拆包前置 Idea，再进入最终跨设备验收。**

2026-12-10 多设备架构专题讨论结论（GA 正式版定型边界）：

- **核心多设备画像**：聚焦同一个人的 2–3 台设备（面向 Agent
  Team，每台设备代表一个 Agent），暂不展开多人/多团队治理；
- **身份模型**：维持“一设备一密钥”（Ed25519），不引入“人”的身份抽象；
- **离线与 `local`
  语义**：离线仅支持只读本机已缓存/已 Pin 内容，写入必须在线连 Hub；`exec`/`open`
  产物始终输出到本机 `ipab://local/runs/<runId>/output`，通过显式 `publish`
  共享至 Hub Swarm；
- **并发冲突体验**：保持路径级自动合并 +
  `PATH_CONFLICT`，补全面向 AI 的 Three-Way Merge 三方 CID（`baseCid` /
  `oursCid` / `theirsCid`）及 MCP 结构化透传；
- **新增 GA 前置 Idea（按顺序推进）**：
  1. `2026121014442dc4`（`retire-variables-worker-and-legacy-p2p`）：退役
     `bundles/variables-worker` 并彻底清理 CLI 旧 `pointers.service` / Scope
     Variable / Pivot / managed Kubo 路径；
  2. `20261210144423ea`（`split-hub-app`，**已完成拆包与交付链路接入**）：将自托管 Hub 服务端拆分为独立无头 App（`@ipab/hub`，`ipab-hub init`
     / `ipab-hub serve`）与共享协议包（`@ipab/hub-protocol`），`@ipab/cli`
     客户端与 Owner 远程管理命令统一归入
     `ipab swarm`（`member|request|authority`），核心仓 npm 交付包调整为 10 个。

核心仓 `bba7bd962244e786a5fec7dd29ad44d815592882`
已通过 [CI](https://github.com/silvermoon-work/ipab/actions/runs/48152852612) 与
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/48152853935)
三环境及聚合检查（含四项 90% 覆盖率、E2E、七包安装 smoke），并已发布
CLI rc.19 配套 RC；这不是最新组合的完整跨设备验收证据。

- 核心验收闭环：
  **零 Kubo 设备接入自托管 Hub
  → 发现 Hub 并按名称定位版本 → 按需拉取并本地校验 CID → 通过 MCP
  Apps 或 Web 协作编辑 → 路径级乐观锁并发发布（含无冲突自动合并与同路径冲突处理）→ 另一零 Kubo 设备获取并校验。**
- 同步覆盖异常路径：Hub 离线/不可达、CID 校验失败、同路径并发冲突、保存/Finish
  失败、Session 取消、Host 不支持 MCP Apps 降级。
- 三个外部仓库同步升级至正式版核心包并完成跨仓集成验证。

已有证据与剩余边界：

- [`hub-mvp.test.ts`](../apps/cli/test/hub-mvp.test.ts)
  的 TC08 覆盖按需块拉取／校验及损坏 fetch 注入，
  TC09／TC10 覆盖不同路径合并／同路径原子冲突，TC11b／TC11c 覆盖真实 CLI
  join／publish／get；这些均为**单机真实回环 Hub**，不是两台设备实测。
- [`open-note/test/app.test.ts`](../bundles/open-note/test/app.test.ts)
  覆盖真实 CAR、
  IPC、HTTP、MCP 的编辑／Checkpoint／Finish，但没有 Hub 发布；
  [`daemon-session-lifecycle.test.ts`](../apps/cli/test/daemon-session-lifecycle.test.ts)
  的 Finish → `publishTarget` 使用 `FakeDownstreamApp`／`FakeSessionRunHost` 与
  `local`，不能计为真实 Hub 跨设备闭环。
- [M1 部署台账](../.silvermoon/i/202612060348e87a/deployment/Ledger.md)中的
  `tuanzi` 跨机证据仅为旧 rc.16 的 join／approve／status／publish／get。
  [M2 真实 VS Code 验收](../.silvermoon/i/202612061518b5b5/deployment/Ledger.md)与
  M3 控制面验收各自有效，但不能拼接成 rc.19 完整跨机结果。
- 尚需在**同一 rc.19 准确 SHA／App CID**
  下，两台零 Kubo、独立身份、冷缓存设备完成：
  真实编辑产物 Finish → 并发 publish → 设备 B 取回并核对 CID／字节／格式；
  同时保留真实离线／损坏／保存失败／取消／非 MCP Apps Host 降级的整链结果。
- 三外仓当前 `main` 仍主要依赖 CLI rc.16、Bundle rc.11、Store rc.7、Open SDK
  rc.0；旧依赖 CI 绿不等于本轮新组合验证。正式版版本与发布授权、跨设备整体验收、
  三外仓升级验收仍需分别完成，不能以 Silvermoon Check 代替真实测试。
  - 下一轮 RC 组合预演需同步 catalog／lockfile：Store rc.7 → rc.9、
    Bundle／Builder rc.11 → rc.13、CLI rc.16 → rc.19，Slides／Incubator 的
    Open SDK rc.0 → rc.2；另两个 SDK 保持 rc.0。
    `minimumReleaseAgeExclude` 的旧精确条目不能盲目扩为新版本豁免。
  - 暂未发现既有 SDK 调用签名级破坏，但新宿主的标准 Session／Console 保存关闭集成仍需核验：
    Slides 的 `slides-app/src/mcp.ts` 仅有 `checkpoint_deck`／`finish_deck`，
    而核心 `daemon-session-registry.ts` 的 Save 查找准确的 `finish` 名称；
    Bug Desk 仅有 Web 接口，没有 MCP Finish，不能称为完整 Console 集成；
    Weekly 已有 `checkpoint`／`finish`／`cancel`，仍须真实复验。
    这些是新宿主集成缺口，不等于旧功能失效；保留原 Web Finish 边界，
    不要求所有 App 迁移 MCP Apps，也不将可选 Console 集成新增为 GA 硬门槛。

### Post-GA（正式版之后）

- **自托管 Hub 文件系统与检索 API 层**（Idea `2026120607228415` /
  `hub-fs-api`，**草案**）：在 Hub 上补充单 RTT 路径级 `ls` / `stat` 与服务端
  `search` 能力，服务纯浏览器 UI 与轻客户端；
- 多骨干节点 P2P 同步、异地灾备与 Hub 切主（Idea `2026120604142a25` /
  `backbone-hub-failover`，**草案**，复用 M1 预留的 UnixFS / CID
  块语义与元信息发现机制）；
- 更丰富的控制面受控写操作与分布式运行时能力。

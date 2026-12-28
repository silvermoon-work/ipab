# IPAB 正式版路线图与仓库拆分

## 定位

**IPAB 是面向 Human／Agent 协作的分布式 Artifact 运行与共享底座：核心提供机制，系统应用提供控制面，扩展提供领域能力。**

延续
[Vision](../VISION.md)，Artifact 仍是协作与交接的中心，App 是理解、展示和操作 Artifact 的方法。

## 仓库版图（1 内核仓 + 3 上层平台仓 + 3 外部领域仓）

已完成三层减法拆分，上层平台仓与外围领域仓全部通过已发布的 `@ipab/*`
npm 包独立构建与验证，不再引用内核仓源码路径。

| 仓库                                                                                  | 定位                                                   | 主要成员                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`silvermoon-work/ipab`](https://github.com/silvermoon-work/ipab)（L1 宿主核心仓）    | L1 Host Daemon 及其访问层（旧 Hub 与 TS Store 已退役） | **L1 核心（长期留仓）**：`packages/host`（`@ipab/host`）、`packages/host-client`（`@ipab/host-client`）、`apps/cli`（`@ipab/cli`）、`skills/ipab`、`scenarios/`<br>**0.3.0 暂留非核心包**：`packages/bundle`、`packages/bundle-builder`（待抽离至 `ipab-bundle`）、`packages/app-protocol`（Kernel ABI 1.0.0 子进程口纯协议原语包，0.3.0 后计划迁入 `ipab-kernel`）<br>**非 npm 待抽离暂存区**：[`extract/`](../extract/README.md)（`templates/*` → `ipab-sdk`，`examples/*` → `ipab-bundle`，`experiments/mcp-apps-probe` → `ipab-testlab`） |
| [`silvermoon-work/ipab-sdk`](https://github.com/silvermoon-work/ipab-sdk)             | Layer 0 ABI、上层 SDK 与开发者组件（6 个 npm 包）      | `@ipab/app-sdk`（Layer 0）、`@ipab/mcp-apps-sdk`（Layer 1）、`@ipab/open-sdk`（Layer 2 纯单轨）、`@ipab/viewer-sdk`（只读 Viewer SDK）、`@ipab/web-app-sdk`（独立本地 Web App）、`@ipab/bundle-preview-ui`                                                                                                                                                                                                                                                                                                                                    |
| [`silvermoon-work/ipab-apps`](https://github.com/silvermoon-work/ipab-apps)           | 官方应用（GitHub Releases 独立交付 CAR）               | `system-console`（`app.console.car`，用户按需导入并配置 `console.cid`）、`template-viewer`、`open-note` 等（原 `hub-ui` 与 `builtin://swarm-explorer` 已退役）                                                                                                                                                                                                                                                                                                                                                                                |
| [`silvermoon-work/ipab-testlab`](https://github.com/silvermoon-work/ipab-testlab)     | 离线 Docker Testlab 与跨设备自测闭环                   | 离线 Docker Testlab、壳层 smoke 与测试用例 Bundle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| [`silvermoon-work/silvermoon`](https://github.com/silvermoon-work/silvermoon)         | 通用 Check 协议/SDK/Viewer 与 Silvermoon 工作流        | `packages/check-spec`、`packages/check-sdk`、`bundles/check-viewer`、`templates/check`、`examples/check-spec`、`silvermoon/*`                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [`silvermoon-work/ipab-slides`](https://github.com/silvermoon-work/ipab-slides)       | 开放 HTML Slides 协议、模板与协作应用                  | `packages/slides-spec`、`bundles/slides-templates`、`bundles/slides-app`、`bundles/slide-template-viewer`                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`silvermoon-work/ipab-incubator`](https://github.com/silvermoon-work/ipab-incubator) | 领域 App Bundles 孵化器（成熟后毕业单开仓库）          | `bundles/bug-app`、`bundles/weekly-draft-editor`、`bundles/markdown-reader`、`bundles/office-opener`                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### 核心仓 npm 交付包（0.3.0 共 6 个公开 npm 包）

长期协议与仓库分工遵循**“协议跟随能力提供方”**原则：L0 子进程传输 ABI 由
`ipab-kernel` 定义并演进；上层宿主与 App 协议（当前 Host API 及未来 Host
提供的 Open / MCP 等上层协议能力）归属本仓（`silvermoon-work/ipab`）；
`silvermoon-work/ipab-sdk`
只消费契约、承接开发者脚手架模板（`extract/templates/*`）
与 SDK 封装，不拥有协议定义。

- **L1 宿主与访问层核心包（长期留仓）**：`@ipab/host`、`@ipab/host-client`、`@ipab/cli`
- **0.3.0 暂留待抽离内容包**：`@ipab/bundle`、`@ipab/bundle-builder`（0.3.0
  期间保留原位不扰动发布门禁，0.3.0 后抽离至独立仓
  `silvermoon-work/ipab-bundle`）
- **0.3.0 暂留待迁移协议包**：`@ipab/app-protocol`（零运行期依赖的 Kernel ABI
  1.0.0 §5.1–§5.2 子进程 stdin/stdout 纯协议原语包；0.3.0 期间保留原位，0.3.0 后
  计划迁入 `ipab-kernel` 与 `@ipab/kernel-client` 成对维护，**不迁往
  `ipab-sdk`**）
- **非 npm 待抽离资产暂存区**：[`extract/`](../extract/README.md) 集中归置原根级
  `templates/*`（→ `ipab-sdk`）、`examples/*`（→ `ipab-bundle`）与
  `experiments/mcp-apps-probe`（→ `ipab-testlab`），非 workspace 成员且不随主仓
  npm 发布。
- 旧版 `@ipab/hub`、`@ipab/hub-protocol` 与 `@ipab/ipfs-store`
  已退出核心仓源码与
  npm 交付（详见 [旧自托管 Hub 退役与迁移说明](self-hosted-hub.md)）。需注意：
  主仓退出**不代表**下游生态仓（`ipab-sdk`、`ipab-apps`、`ipab-incubator`、
  `ipab-slides`）已完成旧版本脱离，也**不代表**任何存量自托管 Hub 服务已下线；
  可选 Host Gateway 与独立 Sync App 尚未在此实现。
- Layer 0 `@ipab/app-sdk`、上层 App
  SDK（`@ipab/mcp-apps-sdk`、`@ipab/open-sdk`、`@ipab/web-app-sdk`）、只读
  Viewer SDK（`@ipab/viewer-sdk`）和 `@ipab/bundle-preview-ui` 由独立仓
  `silvermoon-work/ipab-sdk` 交付；原 `@ipab/bundle-viewer-sdk` 与
  `templates/bundle-viewer` 已在 Phase 3 下线移除。

CLI／Daemon 生产只依赖零运行期依赖的 `@ipab/app-protocol`；SDK 实现仍在
SDK 仓并兼容重导出协议。新协议初始候选尚未发布，SDK registry 验证必须
等待首次授权发布，不能以临时 tarball 联调替代。新协议 Publisher 配置、
App SDK Publisher 归属与后续逐包发布要求见
[发布交接](../CONTRIBUTING.md#layer-0-abi-跨仓边界与发布交接)；迁移本身不是发版。

> **发布分支策略（2026-12-17 起生效）**：核心仓所有 npm 发布均仅从专用
> `release/*` 分支（如 `release/0.1.1`、`release/0.2.0`）执行，绝不直接从
> `main` 发布；`release/*` 分支不合并回 `main`，修复按需选择性 `cherry-pick`
> 回 `main`。详见
> [发布分支门禁](../CONTRIBUTING.md#发布分支门禁scriptslibpublish-gatemjs)
> 与 [项目指导](agent-project.md)。下文 M0–M4 里程碑保留历史记录。

## 里程碑规划

总追踪 Idea：`202612061518501a`（`ga-release-roadmap`）。

2026-12-14 状态校准：所有 M0–M3 及 M4 前置架构收口、MCP Apps 宿主与 Open SDK
统一 `save`/`close` 生命周期 Idea 均已验收并合入
`origin/main`，`rc.23` 精确基线 `e23eb24d` 已通过 CI 与 Release validation；
本总 Idea 的 `events.jsonl` 仍处于 `requirements` 待提交／待接受状态，M4 `rc.23`
零 Kubo 双设备跨机终验与最终 `0.1.0` GA 冻结尚未完成，不能由子 Idea
的接受或自动化检查通过推导为 GA 已完成。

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
   HEAD”，明确区分 FS binding 与本机保留状态（0.1.0 历史阶段曾展示 Artifact
   版本链；0.2.0 起内核统一为直接路径绑定）。
   [部署台账](../.silvermoon/i/202612061518bf1a/deployment/Ledger.md)记录真实回环 Hub、
   Daemon 与内置 CAR 验证；后续焦点上下文
   `202612080842b80a`（`explorer-focus-context`）也已获用户部署接受，
   见其[部署台账](../.silvermoon/i/202612080842b80a/deployment/Ledger.md)。

上述状态以各 Idea 的 `events.jsonl` 中匹配当前部署目录的
`accept`（`authority: "user"`）为准；台账中的原验收指引不是当前仍待接受的结论。

> 兜底原则：Daemon 或系统应用本身异常时，仍须保留最小免 App 的诊断入口（`ipab doctor`
> / Daemon 本地只读状态页）。

### M4：正式版冻结与零 Kubo 跨设备验收（由 `202612061518501a` / `ga-release-roadmap` 统筹）

**当前状态（2026-12-14）：所有前置架构瘦身、拆包、CLI 重构、MCP
Apps 宿主升级、Open SDK 统一 `save`/`close` 生命周期与多模态 I/O
Idea 均已验收合入 `origin/main`（`rc.23` 基线 `e23eb24d`），正式进入 M4 `rc.23`
零 Kubo 双设备跨机终验与 `0.1.0` GA 冻结阶段。**

GA 正式版定型边界：

- **定位与品牌**：**InterPlanetary Artifact
  Bench**（面向人与 Agent 共同创作的内容寻址工作台），以不可变 Bundle 为内容载体；
- **多设备与身份模型**：维持“一设备一密钥”（Ed25519），不引入“人”的身份抽象；离线仅支持只读本机已验证缓存/已 Pin 内容，写入必须在线连 Hub；
- **Open App 统一 `save`/`close` 生命周期**：取消旧
  `checkpoint`/`finish`/`cancel` 分裂动词，统一为显式
  **`save`**（产出不可变 Checkpoint 并推进 `confirmedCid`；有可写 Swarm
  URI 时直接 CAS 写回远端，冲突不推进 `confirmedCid`）与唯一优雅退出
  **`close`**（未确认草稿不泄漏为最终 `outputCid`，支持 Detached 空闲回收与 Hot
  Exit 草稿保护）；本地运行产出仍挂载至
  `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`，支持直接
  `fs set <path> <local-cid>` / `fs set <path> --source ipab://local/...`（0.1.0
  时期曾为 `fs publish`）共享至远端 Hub；
- **并发冲突体验**：保持路径级自动合并 + `PATH_CONFLICT`（退出码
  `3`），提供面向 AI 的 Three-Way Merge 三方 CID（`baseCid` / `oursCid` /
  `theirsCid`）及 `--json` / MCP 结构化透传；
- **已完成的 M4 前置 Idea（均已验收并合入 `main`）**：
  1. `2026121014442dc4`（`retire-variables-worker-and-legacy-p2p`）：退役
     `bundles/variables-worker` 并彻底清理 CLI 旧 `pointers.service` / Scope
     Variable / Pivot / managed Kubo 路径；
  2. `20261210144423ea`（`split-hub-app`）：将自托管 Hub 服务端拆分为独立无头 App（`@ipab/hub`，`ipab-hub init`
     / `ipab-hub serve`）与共享协议包（`@ipab/hub-protocol`），`@ipab/cli`
     客户端与 Owner 远程管理命令统一归入
     `ipab swarm`，核心仓 npm 交付包定型为 10 个；
  3. `20261211062292ca`（`daemon-remote-hub-swarms`）：落地 Daemon 远程 Hub
     Swarms 能力，含 `PATH_CONFLICT` 三方合并 CID 与已验证缓存离线只读回退；
  4. `2026121109584d8f`（`cli-command-redesign`）：完成 15 顶层入口 OS 命令体系、文档与随包 Skill 对齐；
  5. `2026121202149c3f`（`mcp-apps-esm-viewer`）与
     `2026121208140707`（`mcp-shell-http-host`）：落地沙箱嵌入式子视图与 Daemon
     `/ui/r` 只读静态资源宿主 + 双模式薄壳；
  6. `2026121208466388`（`open-sdk-save-lifecycle-and-drafts`）：统一 Open SDK
     Viewer/Editor 子路径、唯一确认动词 `save`、优雅退出 `close` 与 Detached Hot
     Exit 草稿回收；
  7. `20261213161724c8`（原生多模态 Query/Operator I/O）与 System
     Console 交互迭代（`202612131022a7d7` US-02、`2026121313196673`
     US-01、`2026121401347cb2` US-04）。

核心仓 `rc.23` 精确基线 `e23eb24da818b568ed5db174905d77beaa2e7d29` 已通过
[CI](https://github.com/silvermoon-work/ipab/actions/runs/49227300066) 与
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/49227303801)
全部检查（含四项 90% 覆盖率与 10 包安装 smoke），对应 10 个核心 RC 包组合（仅
`rc` dist-tag，`latest` 未动）：

- `rc.23`
  批次：`@ipab/mcp-apps-sdk@0.1.0-rc.2`、`@ipab/open-sdk@0.1.0-rc.5`、`@ipab/cli@0.1.0-rc.23`
- 复用既有：`@ipab/ipfs-store@0.1.0-rc.9`、`@ipab/bundle@0.1.0-rc.13`、`@ipab/bundle-builder@0.1.0-rc.13`、`@ipab/hub-protocol@0.1.0-rc.1`、`@ipab/hub@0.1.0-rc.1`、`@ipab/app-sdk@0.1.0-rc.0`、`@ipab/web-app-sdk@0.1.0-rc.1`

上述自动化与 RC 发布证据不替代最新组合的完整跨设备实测验收。

- 核心验收闭环：
  **零 Kubo 设备接入独立自托管 Hub（`@ipab/hub@0.1.0-rc.1`）
  → 发现 Hub 并按名称定位版本 → 按需拉取并本地校验 CID → 远端 Swarm `binding`
  自动解析打开 + MCP Apps / Web 协作编辑显式 `save`（CAS 写回或本地 Checkpoint +
  `fs set`；0.1.0 验收基线曾使用 `fs publish`）与优雅 `close`
  → 路径级乐观锁并发写入（含无冲突自动合并与同路径
  `PATH_CONFLICT --json` 含
  `baseCid`/`oursCid`/`theirsCid`）→ 另一零 Kubo 冷缓存设备取回并校验 CID／字节／格式。**
- 同步覆盖 6 项异常路径：Hub 离线/不可达（已验证缓存只读回退与写拒绝）、CID
  校验失败（拒收且不缓存）、同路径并发冲突（原子拒绝无部分覆盖）、`save`
  冲突/失败（不推进 `confirmedCid`、保留编辑状态可重试）、未保存草稿直接
  `close`（不泄漏为
  `outputCid` 且不污染远端）、Host 不支持 MCP Apps 降级（纯文本/Web 无损降级）。
- 三个外部仓库（`silvermoon`、`ipab-slides`、`ipab-incubator`）完成向最新
  RC 的升级验证，并在正式版（预期
  `0.1.0`）发布后同步升级至正式版核心包并跑绿 CI。
- 完成核心仓 `README.md` 正式版定稿与对外发布宣传文案定稿，确保命令示例、自托管
  Hub 叙事与 10 包生态版图准确一致。

已有证据与剩余边界：

- `2026-12-14` 已在 **`rc.23` 精确基线（`@ipab/hub@0.1.0-rc.1` +
  `@ipab/cli@0.1.0-rc.23` @ `e23eb24d`）**
  下完成 `office-ubuntu`（独立 Hub + 设备 B）与 Windows（设备 A /
  Owner）零 Kubo 隔离跨机终验：**5/5 主链路 +
  6/6 异常路径全部 PASS、零缺陷**，完整命令、CID 与 SHA256 证据已归档至
  [部署台账](../.silvermoon/i/202612061518501a/deployment/Ledger.md)；
- 剩余 M4 准入项：`README.md` 与对外宣传文案最终确认、三外仓（`silvermoon` /
  `ipab-slides` / `ipab-incubator`）升级验证，以及 `0.1.0`
  正式版冻结与 10 包逐包授权 `latest` 发布。

### Post-GA（历史规划记录）

> 以下 `hub-fs-api` 与 `backbone-hub-failover` 草案面向已退役的旧 `@ipab/hub`
> 架构，随三包退出主仓交付停止推进；新架构下 Gateway 定位为 Host 可选入口，
> 跨设备同步规划为独立 Sync App（二者均未实现）。

- **自托管 Hub 文件系统与检索 API 层**（Idea `2026120607228415` /
  `hub-fs-api`，**草案**）：在 Hub 上补充单 RTT 路径级 `ls` / `stat` 与服务端
  `search` 能力，服务纯浏览器 UI 与轻客户端；
- 多骨干节点 P2P 同步、异地灾备与 Hub 切主（Idea `2026120604142a25` /
  `backbone-hub-failover`，**草案**，复用 M1 预留的 UnixFS / CID
  块语义与元信息发现机制）；
- 更丰富的控制面受控写操作与分布式运行时能力。

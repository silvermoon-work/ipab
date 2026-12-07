# IPAB 正式版路线图与仓库拆分

## 定位

**IPAB 是面向 Human／Agent 协作的分布式 Artifact 运行与共享底座：核心提供机制，系统应用提供控制面，扩展提供领域能力。**

延续
[Vision](../VISION.md)，Artifact 仍是协作与交接的中心，App 是理解、展示和操作 Artifact 的方法。

## 仓库版图（1 核心 + 3 外部仓）

正式版前已完成代码库减法拆分，外围仓库全部通过已发布的 `@ipab/*`
npm 包独立构建与验证，不再引用核心仓源码路径。

| 仓库                                                                                  | 定位                                                                                    | 主要成员                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`silvermoon-work/ipab`](https://github.com/silvermoon-work/ipab)（核心仓）           | 内核协议、存储、CLI/Daemon、App 标准 SDK、系统控制面工具 App 与核心自测闭环（Test Lab） | **核心与 CLI**：`packages/ipfs-store`、`packages/bundle`、`packages/bundle-builder`、`apps/cli`（含后续自托管 Hub）<br>**App SDK**：`packages/web-app-sdk`、`packages/bundle-viewer-sdk`、`packages/open-sdk`<br>**引导与脚手架**：`skills/ipab`、`templates/{node,web-app,bundle-viewer}`、`examples/{agent-skill,note-type}`<br>**系统控制面与样例**：`bundles/swarm-explorer`、`bundles/template-viewer`、`bundles/open-note`，以及待补的 Runtime/System Console<br>**自测与暂留服务**：`packages/testlab`、`test/*`、`bundles/testcase-{template,viewer}`、`bundles/variables-worker`、`bundles/cf-tools` |
| [`silvermoon-work/silvermoon`](https://github.com/silvermoon-work/silvermoon)         | 通用 Check 协议/SDK/Viewer 与 Silvermoon 工作流                                         | `packages/check-spec`、`packages/check-sdk`、`bundles/check-viewer`、`templates/check`、`examples/check-spec`、`silvermoon/*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| [`silvermoon-work/ipab-slides`](https://github.com/silvermoon-work/ipab-slides)       | 开放 HTML Slides 协议、模板与协作应用                                                   | `packages/slides-spec`、`bundles/slides-templates`、`bundles/slides-app`、`bundles/slide-template-viewer`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| [`silvermoon-work/ipab-incubator`](https://github.com/silvermoon-work/ipab-incubator) | 领域 App Bundles 孵化器（成熟后毕业单开仓库）                                           | `bundles/bug-app`、`bundles/weekly-draft-editor`、`bundles/markdown-reader`、`bundles/office-opener`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### 核心仓 npm 交付包（共 7 个）

- 内核与宿主：`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/cli`
- App 标准 SDK：`@ipab/web-app-sdk`、`@ipab/bundle-viewer-sdk`、`@ipab/open-sdk`

## 里程碑规划

总追踪 Idea：`202612061518501a`（`ga-release-roadmap`）。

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
- 在 `@ipab/cli` 中落地 `ipab mcp` 固定 stdio 桥接命令（`ipab_open` /
  `ipab_list_sessions` / `ipab_close_session`、多会话前缀与双向 `ui://`
  改写、`#ipab-mcp-app-config` `toolMap` 注入与 `list_changed`
  通知）；后续常驻 Daemon 级统一 MCP 演进在独立方向推进；
- 完成 `bundles/open-note`（读写 + Markdown 分块共振 + 原子 `expectedRevision`
  冲突检测 + 会话结束只读快照优雅收尾）与
  `bundles/testcase-viewer`（只读 Format + MCP
  Apps + 双模式 Web 兼容）改造，并在真实 VS Code Copilot
  Chat 宿主中完成端到端验收。

### M3：补齐系统控制面 App Bundles（Hub Owner UI 已完成，其余已建 Idea 草案）

按“先让系统可解释，再让系统可操作”的原则，在核心仓补齐系统控制面（优先支持 MCP
Apps，保留 Web 回退）：

1. **Hub Owner 运维控制台**（Idea `20261206092069e2` /
   `hub-owner-ui`，**已完成并合入 `main`**）：面向 Swarm Owner 的回环 Web
   UI（`ipab hub ui`，覆盖 Overview / Members / Requests / Authority）。
2. **Runtime / Session Console**（Idea `2026120615186771` /
   `runtime-session-console`，**草案**）：观察运行中的 App、输入/输出
   CID、Session revision、Checkpoint、日志，以及 Finish / Cancel 状态。
3. **客户端 System / Storage Console**（Idea `20261206151866c9` /
   `client-system-console`，**草案**）：面向零 Kubo 客户端观测 Hub
   发现与连接、本地缓存与保留归属、空间占用与路径级冲突／自动合并结果；先只读排障，高风险写操作单独确认与核验。
4. **Swarm Explorer 适配自托管 Hub**（Idea `202612061518bf1a` /
   `swarm-explorer-hub`，**草案**）：适配自托管 Hub 发现与块层只读浏览（后续可按需接入 Post-GA 的
   `hub-fs-api`），区分“当前查看的不可变快照”与“最近观测的远端
   HEAD”，明确区分 FS binding 与 Artifact 版本链、本机保留状态。

> 兜底原则：Daemon 或系统应用本身异常时，仍须保留最小免 App 的诊断入口（`ipab doctor`
> / Daemon 本地只读状态页）。

### M4：正式版冻结与零 Kubo 跨设备验收（由 `202612061518501a` / `ga-release-roadmap` 统筹）

- 核心验收闭环：
  **零 Kubo 设备接入自托管 Hub
  → 发现 Hub 并按名称定位版本 → 按需拉取并本地校验 CID → 通过 MCP
  Apps 或 Web 协作编辑 → 路径级乐观锁并发发布（含无冲突自动合并与同路径冲突处理）→ 另一零 Kubo 设备获取并校验。**
- 同步覆盖异常路径：Hub 离线/不可达、CID 校验失败、同路径并发冲突、保存/Finish
  失败、Session 取消、Host 不支持 MCP Apps 降级。
- 三个外部仓库同步升级至正式版核心包并完成跨仓集成验证。

### Post-GA（正式版之后）

- **自托管 Hub 文件系统与检索 API 层**（Idea `2026120607228415` /
  `hub-fs-api`，**草案**）：在 Hub 上补充单 RTT 路径级 `ls` / `stat` 与服务端
  `search` 能力，服务纯浏览器 UI 与轻客户端；
- 多骨干节点 P2P 同步、异地灾备与 Hub 切主（Idea `2026120604142a25` /
  `backbone-hub-failover`，**草案**，复用 M1 预留的 UnixFS / CID
  块语义与元信息发现机制）；
- 更丰富的控制面受控写操作与分布式运行时能力。

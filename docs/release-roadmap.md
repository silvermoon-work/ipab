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

### M1：网络拓扑内核改造（`202612060348e87a` MVP，进行中）

- 落地**单中心自托管 Hub + 去 Kubo 客户端**基础读写闭环：
  - 普通客户端通过 HTTPS 对接自托管 Hub，不再要求安装或运行本机 Kubo daemon；
  - 读侧提供 Trustless 块/CAR 获取，客户端在本地验证 CID 哈希并保持按需局部读取；
  - 写侧由 Hub 执行鉴权、**路径级乐观锁（`expectedCid`）**、互不重叠路径无冲突自动合并、同路径精确冲突反馈与 HEAD 原子推进；
  - Hub 地址通过可更新的 Swarm 元信息发现，底层保持标准 UnixFS /
    CID 块存储语义，为后续骨干网灾备预留无返工接口。
- 视 Hub 地址发现方案，评估 `bundles/variables-worker` 与 `bundles/cf-tools`
  的后续归属。

### M2：MCP Apps 最小闭环（待立项）

- 在 `@ipab/open-sdk` 中引入 **MCP Apps** 支持（`ui://`
  资源声明与读取、Host 能力协商、与 Web 共享同一套 Session Actions）；
- 明确边界：
  - 一并设计 IPAB 运行 App 后的临时 MCP URL 发现与 Agent Host 接入路径；
  - Host 关闭 UI 不等于 IPAB Session Finish，也不自动发布成果；
  - 保留 Web 独立访问与不支持 MCP Apps 时的纯文本工具回退；
  - 明确 UI iframe 隔离不改变 Node App 信任边界（IPAB 仍非应用执行沙箱）。
- 先用 1 个只读系统查看器与 `bundles/open-note`
  验证端到端 Human／Agent 协作编辑闭环。

### M3：补齐系统控制面 App Bundles（待立项）

按“先让系统可解释，再让系统可操作”的原则，在核心仓补齐三组系统工具（优先支持 MCP
Apps，保留 Web 回退）：

1. **内容与 Swarm
   Explorer**：区分“当前查看的不可变快照”与“最近观测的远端 HEAD”，明确区分 FS
   binding 与 Artifact 版本链、本机保留状态与远端可用性。
2. **Runtime / Session Console**：观察运行中的 App、输入/输出 CID、Session
   revision、Checkpoint、日志，以及 Finish /
   Cancel 状态（不强依赖网络拓扑，可先落地）。
3. **System / Storage
   Console**：按新拓扑拆分为**客户端观测视图**（Hub 发现与连接、本地缓存与保留、路径级冲突与自动合并结果）与**Hub 运维视图**（托管 Swarm、HEAD 推进审计、持久 Pin 与空间占用、索引健康度）；先只读排障，高风险写操作单独确认与核验。

> 兜底原则：Daemon 或系统应用本身异常时，仍须保留最小免 App 的诊断入口（`ipab doctor`
> / Daemon 本地只读状态页）。

### M4：正式版冻结与零 Kubo 跨设备验收

- 核心验收闭环：
  **零 Kubo 设备接入自托管 Hub
  → 发现 Hub 并按名称定位版本 → 按需拉取并本地校验 CID → 通过 MCP
  Apps 或 Web 协作编辑 → 路径级乐观锁并发发布（含无冲突自动合并与同路径冲突处理）→ 另一零 Kubo 设备获取并校验。**
- 同步覆盖异常路径：Hub 离线/不可达、CID 校验失败、同路径并发冲突、保存/Finish 失败、Session 取消、Host 不支持 MCP
  Apps 降级。
- 三个外部仓库同步升级至正式版核心包并完成跨仓集成验证。

### Post-GA（正式版之后）

- 多骨干节点 P2P 同步、异地灾备与 Hub 切主（复用 M1 预留的 UnixFS /
  CID 块语义与元信息发现机制）；
- 更丰富的控制面受控写操作与分布式运行时能力。

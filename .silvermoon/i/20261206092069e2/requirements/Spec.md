# 需求规格：面向 Swarm Owner 的 Hub 运维 Web UI

## 问题背景

在「单中心自托管 Hub 与去 Kubo 客户端（MVP）」（Idea
`202612060348e87a`）落地后，Swarm 已收敛为标准 12 端点 `/v1/*` HTTP/HTTPS 协议与
`headCid -> { current: snapshotCid, history[] }`
的统一 IPFS 状态模型，远程自托管 Hub 无需持有 Owner 私钥即可安全运行。

然而，Swarm Owner 目前只能通过纯命令行逐条执行
`ipab hub request list/review`、`ipab hub member list/add/remove`、`ipab hub authority update`
来完成治理与排障：

- 审批待加入成员时，需要在终端手动复制
  `requestId`、核对公钥与备注，缺少直观的队列压力感知与一键审批／驳回体验；
- 审计成员列表与成员自签名 Profile、调整 `read` / `read+write`
  权限或移除成员时，纯文本／JSON 输出不利于快速核对且容易误操作；
- 查看 `seq` /
  `headCid`、有界历史窗口、块存储与 GC 状态、防 DoS 配置与限制参数，以及生成可分享的
  `ipab swarm join` 邀请命令时，缺少统一的可观测入口；
- 执行高危的 Hub 密钥授权与受损 Hub 密钥吊销（升级
  `authorityEpoch`）时，命令行缺少清晰的前后变更对比与防误锁（self-lockout）护栏。

因此，需要为 **Swarm Owner** 提供一套轻量、安全、开箱即用的本地回环 Hub 运维 Web
UI。

## 产品定位与目标用户

- **严格目标用户**：仅面向 **Swarm Owner**（及拥有对应 Swarm
  Owner 身份密钥的运维者）。
- **与普通成员 UI 的职责边界**：普通成员使用各自本机的 IPAB Daemon Web
  UI 及 CLI 完成内容消费与发布；本 Web UI
  **不是**普通成员的日常文件工作台，也**不是**对外公开的 Web 门户，而是严格聚焦于
  **Owner 治理操作与 Hub 运行态可观测**。

## 目标与预期结果

1. **Hub 与 Swarm 总览及可观测性**：
   - 展示 Swarm 基础身份（`swarmId`、`name`、`owner`）、当前宿主 `hubPublicKey`
     及其对 `(swarmId, seq, headCid, signedAt)` 的实时背书验签结果；
   - 展示当前 `seq`、`headCid`、最新 `snapshotCid`
     及其内部各状态树指针与有界历史窗口（`history[]`）摘要；
   - 展示协议上限（`limits`）、防 DoS 配置与待审队列水位压力；在同机本地模式下同时展示块存储占用与 GC 摘要；
   - 提供一键复制的 `ipab swarm join` / `ipab swarm connect`
     邀请命令片段生成器。
2. **待审批加入请求队列管理**：
   - 拉取并实时展示 `GET /v1/membership/requests`
     返回的待审申请（申请人名称、备注、公钥、提交与过期时间、队列容量占用）；
   - 支持选择权限（`read+write` 或 `read`）后一键 **Approve**，或一键
     **Reject**（调用 `POST /v1/membership/requests/review`）。
3. **成员与权限治理**：
   - 展示 `GET /v1/membership/members` 返回的已批准成员列表及其自签名
     `MemberProfile`（展示名、简介）；
   - 支持按 Ed25519 公钥直接添加成员、在线切换 `read` / `read+write`
     权限，以及带明确二次确认的移除成员（调用
     `POST /v1/membership/members/mutate`）；保护 Owner 自身行不可被误删或降权。
4. **Hub 授权密钥管理（`HubAuthority`）**：
   - 查看当前 `authorityEpoch`、`authorizedHubKeys` 列表及当前在线宿主密钥标识；
   - 支持授权新增 Hub 公钥，以及带高危二次确认与防误锁保护的吊销受损 Hub 公钥（由 Owner 本机签发
     `authorityEpoch + 1` 的新 `HubAuthority` 并提交
     `POST /v1/authority/update`）。
5. **零私钥外泄的 Owner 安全鉴权体验**：
   - 严格守住核心安全不变量：**远程 Hub 服务器无需持有 Owner 私钥**；
   - 默认通过 Owner 本机 `ipab hub ui` 启动仅监听 `127.0.0.1`
     的回环 BFF（Backend-for-Frontend）服务，由本机进程读取 Owner 本地
     `identity.json` 完成 `/v1/*` 请求签名与 `HubAuthority`
     对象签名，再代理请求至远程 Hub HTTPS URL（同时兼容同机本地 Hub 回环访问）；
   - Owner 私钥永不发送给浏览器、永不落入前端内存／存储、永不经网络传输。

## 范围与非目标

### 范围

- CLI 入口 `ipab hub ui [--open]` 及本机回环 BFF 代理与静态页面服务（内置于核心
  `apps/cli`）。
- 上述 4 大核心功能视图（总览与可观测、待审加入队列、成员管理、Hub 授权密钥管理）及其加载态、空态、错误态、并发冲突反馈与高危确认交互。
- 面向有状态写操作的本地回环安全防护（`127.0.0.1` 绑定、DNS-Rebinding
  `Host`/`Origin`/`Sec-Fetch-Site`
  校验、CSRF 令牌校验、严格 CSP 与防 XSS 渲染）。
- 100% 对齐 `hub-client-mvp`（`202612060348e87a`）已确立的 12 端点 Hub v1 协议与
  `headCid -> { current, history[] }` IPFS 状态模型，零协议破坏。

### 非目标

- **不做普通成员文件浏览器、内容编辑器或全文检索门户**：面向浏览器与轻客户端的文件系统浏览／检索属于独立 Idea
  `hub-fs-api`（`2026120607228415`），本 Web
  UI 不消费也不暴露文件树读写编辑界面。
- **不做面向公网暴露的多租户 Web 后台**：不引入账号密码、OAuth、Cookie 跨站登录或公网管理端；`ipab hub serve`
  对外接口不挂载可写管理页面。
- **严格内聚于核心
  `apps/cli`，不依赖其他前端 SDK 包**：领域扩展（Check/Silvermoon、Slides、Incubator 等）已拆分至独立仓库，前端交付完全内聚在核心
  `apps/cli`，不依赖 `@ipab/web-app-sdk`、`@ipab/bundle-viewer-sdk`
  或外部前端构建链。
- **不在本 Idea 实现多骨干节点自动故障切主**：留待
  `backbone-hub-failover`（`2026120604142a25`）跟进，本设计仅预留无破坏扩展钩子。

## 验收标准

1. **零私钥外泄与安全边界成立**：通过 `ipab hub ui` 管理远程 HTTPS
   Hub 时，远程 Hub 节点上不存在 Owner 私钥；浏览器网络面板、DOM、存储与本地脚本均不包含任何私钥字节；非回环
   `Host`、跨站 `Origin` 或缺失／错误 CSRF Token 的写请求一律返回 `403`。
2. **核心 4 视图闭环可用**：Owner 在浏览器中打开 `ipab hub ui --open`
   后，能够完整执行：查看总览与真实校验通过的
   `seq`/`headCid`/历史窗口并复制加入命令、批准（可选 `read` 或
   `read+write`）与驳回待审加入请求、添加／改权／二次确认移除成员、授权新 Hub 公钥与高危确认吊销旧 Hub 公钥。
3. **协议严格对齐且无破坏**：所有远端读写操作 100% 经由 Hub v1 既有 `/v1/*`
   接口完成，不要求远端 Hub 升级新增私有管理接口即可完成全部核心治理操作；对同机本地不可达字段（如远端磁盘块统计）明确标注作用域，不捏造数据。
4. **并发冲突与异常态可恢复**：面对
   `404 REQUEST_NOT_FOUND`、`409 INVALID_AUTHORITY_EPOCH`、`403 FORBIDDEN`（本机非 Owner）、网络断联或 Hub 不可达等场景，UI 提供明确可理解的中文／技术诊断提示与安全重试／自动刷新路径，不发生静默失败或页面假死。
5. **交付轻量且与既有风格一致**：沿用 `apps/cli/src/daemon-ui.ts`
   的零外部构建、自适应暗／亮主题与安全纯 DOM 渲染策略，严格内聚于核心
   `apps/cli`，不改动或依赖 `@ipab/web-app-sdk`、`@ipab/bundle-viewer-sdk`
   等外部 SDK 包。

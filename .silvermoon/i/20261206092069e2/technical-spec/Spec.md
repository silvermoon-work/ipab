# 核心设计：面向 Swarm Owner 的 Hub 运维 Web UI

本文档聚焦回答 `research-scope`
中标记为「用户关注」的 4 个核心设计问题；其余前端零构建交付、回环安全深度加固、无障碍／快捷键与后续演进钩子见同目录
[Supplemental.md](./Supplemental.md)。

---

## 用户关注的问题（调研结果）

### 问题 1：Owner 零私钥外泄架构与鉴权模型

#### 设计结论：Owner 本机回环 BFF 代理（私钥不出本机进程，远程 Hub 永不持有 Owner 私钥）

在
`hub-client-mvp`（`202612060348e87a`）确立的 1 层委托安全模型中，**远程自托管 Hub 仅持有自己的
`hub-identity.json`，绝不要求远程 Hub 存放 Owner 私钥**。为保证 Web
UI 同样严格遵守这一安全不变量，且绝不把私钥导入浏览器（避免 XSS、扩展窃取或浏览器存储泄漏），系统采用
**本机回环 BFF（Backend-for-Frontend）架构**：

```text
+-----------------------------------------------------------------------+
|  Owner 本机 (macOS / Windows / Linux)                                 |
|                                                                       |
|  [Browser]                                                            |
|   http://127.0.0.1:<ephemeral-port>/                                  |
|   - 零私钥、零 Ed25519 签名、零跨域直连远端 Hub                        |
|   - 仅通过同源 /api/* 与本机 BFF 通信（写操作携带 X-IPAB-CSRF-Token） |
|        |                                                              |
|        | HTTP (127.0.0.1 only, Host/Origin/Sec-Fetch-Site/CSRF 校验)  |
|        v                                                              |
|  [ipab hub ui 本地回环 BFF 进程]                                      |
|   - 读取本机受保护的 identity.json（Owner Ed25519 私钥仅驻留进程内存） |
|   - 每次请求现签 Authorization: IPAB-Ed25519 请求头                   |
|   - authority 更新时在本机现签 HubAuthority DAG-CBOR 对象             |
|   - 维护本地内容寻址块缓存 + 校验 Hub 实时 headSignature 信任链        |
+----------------------------+------------------------------------------+
                             |
         +-------------------+-------------------+
         | 模式 A：远端代理（默认推荐）           | 模式 B：同机本地 Hub
         | HTTPS (Cloudflare Tunnel / Tailscale)  | HTTP 127.0.0.1:<hubPort>
         v                                        v  (+ 只读本地 hubDir 观测)
+------------------------------------+  +------------------------------------+
| 远端自托管 Hub (如 tuanzi)          |  | 本机运行的 Hub (ipab hub serve)    |
| https://hub.example.com/v1/*       |  | http://127.0.0.1:8787/v1/*         |
| - 仅持有 Hub 自身密钥，无 Owner 私钥|  | - 所有写操作仍经 /v1/* 走单写锁    |
+------------------------------------+  +------------------------------------+
```

#### 两种运行模式与职责边界

1. **模式 A：远端 Hub 代理模式（Remote Owner Proxy，默认推荐）**
   - Owner 在自己电脑上执行 `ipab hub ui <hub-url> --owner <pubkey>` 或
     `ipab hub ui --swarm <alias>`。
   - 本机 BFF 从本地 `identity.json` 加载 Owner 密钥（复用
     `apps/cli/src/identity.ts` 的 `readIdentityFile`
     与受保护文件检查），仅在内存中使用私钥签发 `Authorization: IPAB-Ed25519`
     请求头与 `HubAuthority` 对象签名。
   - 浏览器只与 `http://127.0.0.1:<port>/api/*`
     通信，完全消除远程 Hub 配置 CORS 的需要，也不向公网暴露任何 Web UI 路由。
2. **模式 B：同机本地 Hub 模式（Same-Host Local Mode）**
   - 当 Owner 在 Hub 所在机器本机通过
     `ipab hub ui --hub-dir <dir> [--hub-url http://127.0.0.1:8787]` 启动时：
     - **全部写操作**（审批、成员变更、授权更新）依然通过本地 `identity.json`
       签名发往 Hub 的 `/v1/*` HTTP 接口，确保严格经过 `HubEngine.withWriteLock`
       串行队列、幂等记录与状态落盘，不产生双进程直接写 `hub-state.json`
       的并发破坏；
     - **增强只读观测**：BFF 可额外只读扫描 `--hub-dir` 下的 `hub-state.json` 与
       `blocks/blocks/` 目录，补充展示准确块数、磁盘占用字节与 `maxHistory`
       持久化配置（`allowJoinRequests`/`trustProxy`/`joinCode` 等仅在
       `ipab hub serve` 进程内生效的运行参数不落盘、不捏造；绝不读取或暴露
       `hub-identity.json` 私钥或明文 `joinCode`）。
   - **安全禁令**：`ipab hub serve`
     面向公网／Tunnel 的 HTTP 监听端口**绝不挂载** Owner Web
     UI，防止用户经由 Cloudflare Tunnel 或反向代理把管理后台意外暴露到公网。

#### 端到端信任链校验与身份护栏

1. **Hub 实时背书验签（每次刷新自动校验）**：
   - BFF 拉取 `GET /v1/info` 后，通过 `POST /v1/blocks/get`
     获取并本地校验（`verifyBlock`）`headCid -> snapshotCid -> authorityCid`；
   - 使用信任锚点 `expectedOwner` 公钥调用
     `verifyHubAuthority(authority, info.swarmId, expectedOwner)`；
   - 确认
     `info.hubPublicKey === expectedOwner || authority.authorizedHubKeys.includes(info.hubPublicKey)`，并校验
     `headSignature` 签名有效且 `signedAt` 在合理时间窗内；
   - 若校验失败（例如 DNS 被劫持或指向已被吊销的旧 Hub），顶部状态条立即切换为高危
     `err` 警告并**阻断全部写操作**。
2. **Owner 身份匹配护栏（防误用非 Owner 密钥）**：
   - 启动或刷新时比对 `localIdentity.publicKey === expectedOwner`（及
     `info.owner`）。
   - 若不匹配（或启动时传入 `--read-only`）：BFF 将会话标记为
     `writable: false`，所有写接口
     `/api/requests/review`、`/api/members/mutate`、`/api/authority/update`
     在服务端直接返回 `403`（非 Owner 身份返回 `403 OWNER_REQUIRED`，显式
     `--read-only` 启动返回
     `403 READ_ONLY_MODE`）；前端隐藏／禁用写按钮并在顶部按原因给出明确提示（非 Owner 时提示“当前本机身份非 Swarm
     Owner，仅允许只读观测”，`--read-only`
     时提示“当前以只读模式启动，写操作已禁用”）。

---

### 问题 2：信息架构、视图线框与核心交互流程

#### 整体视觉框架与信息架构

视觉语言严格承袭 `apps/cli/src/daemon-ui.ts`（双栏 App
Shell、自适应系统亮／暗色 CSS 变量、圆角卡片 `.section-card`、语义徽章
`.badge`、`--mono` 等宽展示 CID 与公钥、`<= 860px`
自动单栏折叠），仅将导航与主内容聚焦为 Owner 的 4 个专用工作区：

```text
+-----------------------------------------------------------------------------+
| [IPAB Hub Owner]  team-workspace  [Verified · hub 9f2a…] [Remote Proxy]     |
|                                  Updated 17:20:05  [Pause (5s)] [Refresh]   |
+------------------------+----------------------------------------------------+
| NAVIGATION             |  <View Header + Primary Action / Status Badges>    |
| [●] Overview           |  +----------------------------------------------+  |
| [●] Join Requests  [3] |  | KPI Stat Grid / Action Banner (error/warn)   |  |
| [●] Members       [12] |  +----------------------------------------------+  |
| [●] Hub Authority [e2] |  | Section Card 1 (Identity / Queue / Table)    |  |
|                        |  +----------------------------------------------+  |
| ---------------------- |  | Section Card 2 (Invite / History / Limits)   |  |
| Hub: hub.example.com   |  +----------------------------------------------+  |
| Owner: 3c8e…a91b [Copy]|                                                    |
| Mode: Remote Proxy     |                                                    |
+------------------------+----------------------------------------------------+
```

#### 视图 1：Overview（Hub 与 Swarm 总览及可观测性）

聚焦「健康态一眼可见 + 一键分享邀请 + 版本历史透明」：

1. **顶部 KPI 卡片组（`.grid`）**：
   - `Sequence (seq)`：当前递增版本号与 `snapshot.updatedAt`；
   - `Pending Requests`：`当前待审数 / 队列上限`（默认上限 64；达到 75% 变
     `warn`，90% 变 `err`；点击直接跳转 Join Requests 视图）；
   - `Members`：总成员数（含 `RW` / `RO` 分布；点击跳转 Members 视图）；
   - `History Window`：当前窗口内快照数（`1 + head.history.length`）与配置上限（远端模式显示
     `observed N / default 30`，本地模式显示精确 `N / maxHistory`）；
   - `Authority`：`Epoch <authorityEpoch>` +
     `<N> authorized key(s)`（点击跳转 Hub Authority 视图）；
   - `Storage & GC`：同机本地模式显示
     `块数 · 磁盘占用`（及可触发／观测的本地只读摘要）；远端模式诚实显示
     `Local-only` 并提示在 Hub 宿主机查看或运行 GC，绝不展示伪造估算值。
2. **Swarm 身份与实时背书校验卡片**：
   - 两列 `.meta` 网格展示：`swarmId`、`name`、`owner`
     公钥、`hubPublicKey`、`headSignature` 校验状态与 `signedAt`；
   - 当前版本指针区：`headCid`、`snapshotCid`、`fsRootCid`、`membershipCid`、`profilesCid`、`authorityCid`（每项配等宽缩略显示 + 悬浮完整值 + 一键复制按钮）。
3. **邀请接入命令生成器（Invite Snippet）**：
   - 一键复制两条标准客户端命令：
     - 申请加入：`ipab swarm join <hub-url> --owner <owner-pubkey> [--name <your-name>] [--code <join-code>] [--alias <alias>]`
     - 预授权直连：`ipab swarm connect <hub-url> --owner <owner-pubkey> [--alias <alias>]`
   - 提供纯前端临时输入框让 Owner 可选填入本次口头／私聊分发的 `joinCode` 或推荐
     `--alias`，实时拼装命令（**绝不持久化到磁盘、URL 或日志**）。
4. **有界历史窗口卡片（Bounded History Window）**：
   - 基于 `headCid -> [current, ...history]`
     展示最近版本表：`seq`、`snapshotCid`、`updatedAt`、`fsRootCid`（标注较上一版本是否变化：FS 变更 / 成员变更 /
     Profile 变更 / 授权变更，由相邻快照 4 个 CID 对比直接派生，零额外接口成本！）。
5. **协议上限与防 DoS 队列压力卡片**：
   - 精确展示 `GET /v1/info` 返回的 4 项
     `limits`（`maxBlockBytes`、`maxBatchCids`、`maxBatchBytes`、`maxMutationOps`）；
   - 展示待审队列压力条（`pending / maxPendingRequests`）及防 DoS 规则说明（每 IP
     10 分钟 5 次、单请求 ≤ 4 KiB、7 天 TTL、同公钥幂等覆盖；按 Hub
     v1 默认策略基线展示并明确标注为默认基线，未落盘的 `ipab hub serve`
     运行参数不捏造）。

#### 视图 2：Join Requests（待审加入请求队列）

聚焦「零摩擦高频审批」：

- **顶部栏**：搜索过滤框（按 `name` / `note` / `publicKey`
  过滤）+ 队列水位徽章（`N / 64`）。
- **列表项／表格列**：
  - `Applicant`：申请人填写的 `name`（纯文本防 XSS）与 `note`（例如设备说明）；
  - `Public Key`：截断等宽公钥 + 一键复制按钮 + 完整悬浮提示；
  - `Submitted / Expires`：提交时间与剩余有效期（不足 24h 显示 `warn` 徽章）；
  - `Grant Permission`：行内下拉／分段选择器，默认 `Read + Write`，可切换为
    `Read only`；
  - `Actions`：
    - **Approve（主按钮）**：一键调用
      `POST /api/requests/review`（`decision: "approve"`），行级进入 loading 态防重复提交，成功后弹出 toast 显示推进后的
      `seq` 并自动移出队列、更新 Members 计数；
    - **Reject（次级危险按钮）**：弹出轻量确认（或行内二次确认条
      `Confirm Reject / Cancel`）后调用 `decision: "reject"`，驳回不推进 `seq`。
- **空态**：无待审请求时显示清晰提示，并附带快捷链接跳转至 Overview 复制
  `ipab swarm join` 命令。

#### 视图 3：Members（成员管理）

聚焦「成员与自签名 Profile 审计 + 权限调整 + 安全移除」：

- **顶部操作区**：
  - 搜索框（按 Profile `name`、`description` 或 `publicKey`
    搜索）+ 权限筛选（`All` / `Read + Write` / `Read only`）；
  - **+ Add Member**
    按钮：展开行内表单，输入目标 Ed25519 公钥（前端校验合法编码格式，防止粘贴空白或非法串）、选择权限（`read+write`
    / `read`），点击提交调用
    `POST /api/members/mutate`（`op: "set"`）。若该公钥同时存在于待审队列，提示“添加后将自动清理其待审请求”（与
    `HubEngine.mutateMember` 行为严格一致）。
- **成员表格**：
  - **Owner 行固定置顶**：带有 `Owner` + `Read + Write`
    徽章，展示 Owner 的自签名 Profile（如有），操作列显示
    `Immutable`（无移除／降权按钮，对齐服务端禁止通过 `members/mutate`
    修改 Owner 的硬约束）；
  - **普通成员行**：
    - `Profile`：显示 `profile.name` 与 `profile.description`（若尚未调用
      `ipab swarm profile` 则显示 muted `No self-signed profile`）；
    - `Public Key`：等宽截断 + 一键复制；
    - `Permissions`：行内权限切换器（`Read + Write` ↔
      `Read only`），切换即时触发 `op: "set"` 并在该行展示保存状态；
    - `Actions`：**Remove** 按钮。
- **Remove 高危二次确认弹窗**：
  - 展示成员 Profile 名称（若有）与完整 Ed25519 公钥；
  - 明确说明后果：**移除后该成员的所有读写请求将立即被 Hub 拒绝（`403 MEMBER_EXCLUDED`），但不影响其他在线成员，且历史版本块保持不变**；
  - 需显式点击 `Confirm Remove` 才提交 `op: "remove"`。

#### 视图 4：Hub Authority（Hub 授权密钥管理）

聚焦「低频高危运维 + 明确 diff 预览 + 防自锁保护」：

- **安全说明提示条**：说明 `HubAuthority`
  仅在新增承载 Hub 节点或吊销受损 Hub 密钥时才需要递增
  `authorityEpoch`；日常文件与成员操作绝不触碰 `authorityEpoch`。
- **当前授权状态卡片**：
  - `authorityEpoch`（大号强调）、`updatedAt`、`authorityCid`、Owner 签名验证状态；
  - `authorizedHubKeys` 列表：每条展示完整／可复制公钥，并对匹配
    `GET /v1/info.hubPublicKey` 的条目高亮标注 **`Active Hub`** 徽章。
- **操作 A：Authorize New Hub Key（授权新 Hub 密钥）**
  - 输入新 Hub 的 Ed25519 公钥（校验格式且禁止重复添加已有 Key）；
  - 展示变更预览：`authorityEpoch: N → N + 1`，`authorizedHubKeys: + <newKey>`；
  - 确认后由本机 BFF 使用 Owner 私钥签发新的 `HubAuthority` 并提交
    `POST /v1/authority/update`。
- **操作 B：Revoke Hub Key（吊销受损 Hub 密钥，分级防误锁保护）**
  - **普通备用 Key 吊销**：弹出确认对话框，展示目标公钥与
    `authorityEpoch: N → N + 1` 变更预览；
  - **吊销当前活跃 Hub
    Key（`key === info.hubPublicKey`）**：弹出高危红色确认框，警告“吊销后当前 Hub 将立即失去背书资格，所有客户端信任校验将失败，直至 DNS/Tunnel 切换至其他已授权 Hub”，要求用户手动输入该公钥后 8 位确认；
  - **防清空最后一把 Key（Self-Lockout 保护）**：若当前
    `authorizedHubKeys.length === 1`，禁止直接单步吊销至空集合；引导 Owner 使用同一表单提供的
    **「原子轮换（Replace Key）」** 模式——在同一次 `authorityEpoch + 1`
    签名中先加入新 Hub 公钥并同时移除旧 Hub 公钥，杜绝 Swarm 陷入无合法 Hub 可用的死锁状态。

#### 统一加载态、空态、错误态与并发冲突处理

| 场景                 | 触发条件                                           | UI 行为与恢复路径                                                                                                               |
| -------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| **首次加载**         | BFF 正在拉取 `/v1/info` + DAG 块                   | 骨架占位卡片，顶部徽章显示 `Connecting…`                                                                                        |
| **轮询刷新**         | 默认每 5 秒轮询 `GET /api/snapshot`                | 保留当前滚动位置、搜索框焦点／光标及未提交表单内容；**弹窗打开或表单编辑期间自动暂缓 DOM 覆盖**，关闭后立即同步                 |
| **行级写操作中**     | 点击 Approve / Reject / Switch Perm / Remove       | 仅禁用该行操作控件并显示 `Saving…`，防止重复点击导致并发冲突                                                                    |
| **待审已被处理**     | `404 REQUEST_NOT_FOUND`                            | 顶部 info 提示“该申请已被其他会话审批或已过期”，自动刷新队列                                                                    |
| **授权版本冲突**     | `409 INVALID_AUTHORITY_EPOCH`                      | 提示线上 `authorityEpoch` 已推进（展示服务端返回的 `expectedAuthorityEpoch`），自动拉取最新 `HubAuthority` 后请用户重新确认提交 |
| **本机非 Owner**     | `localPublicKey !== info.owner` 或 `403 FORBIDDEN` | 切换只读降级模式，常驻警告横幅列出当前本机公钥与期望 Owner 公钥，指引切换 `--state-dir` 或身份文件                              |
| **Hub 信任校验失败** | `headSignature` 无效或 `hubPublicKey` 未获授权     | 顶部常驻高危红色横幅展示具体验签失败原因，阻断全部写操作                                                                        |
| **网络／Hub 不可达** | 连接超时、TLS 错误或 `503 HUB_UNAVAILABLE`         | 保留最后一次成功快照供排查，顶部展示错误横幅并提供 `Retry now` 按钮                                                             |

---

### 问题 3：与 Hub v1 12 端点协议及 IPFS DAG 状态模型的精确映射

#### 核心原则：零协议破坏，完全基于现有 12 端点 + 不可变块缓存工作

Owner Web UI 的本机 BFF 对外提供面向页面的同源 JSON API（`/api/*`），对上游 Hub
**100% 仅调用 `hub-client-mvp` 已定义的标准 `/v1/*`
端点**，不要求远端 Hub 新增任何非标准管理端点。

#### BFF 路由与上游 Hub v1 协议映射表

| UI 视图 / 动作                 | 本机 BFF 路由                | 上游 Hub v1 调用                                                                                                                                           | DAG 块解析与本地缓存                                                                                                                              | 常见错误码映射                                                             |
| ------------------------------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 总览聚合拉取（轮询／手动刷新） | `GET /api/snapshot`          | 1. `GET /v1/info`<br>2. `POST /v1/blocks/get`（仅拉本地未缓存 CID）<br>3. `GET /v1/membership/requests`（Owner 可写时）<br>4. `GET /v1/membership/members` | 解码 `headCid` → `current` + `history[]`（≤ 30 块）→ `authorityCid`；校验 `HubAuthority` 与 `headSignature`；对比相邻快照 4 个根 CID 推导变更类型 | `401`（时钟偏差/签名错误）、`403`（非成员或非 Owner）、`503`（Hub 不可达） |
| 批准／驳回加入申请             | `POST /api/requests/review`  | `POST /v1/membership/requests/review`                                                                                                                      | 批准返回 `{ seq, headCid }` 后增量拉取新 `headCid` / `snapshotCid`                                                                                | `404 REQUEST_NOT_FOUND`、`403 FORBIDDEN`                                   |
| 添加成员 / 切换权限 / 移除成员 | `POST /api/members/mutate`   | `POST /v1/membership/members/mutate`                                                                                                                       | 返回 `{ seq, headCid }` 后增量拉取新头并刷新成员表                                                                                                | `400 INVALID_REQUEST`（如误改 Owner）、`403 FORBIDDEN`                     |
| 授权／吊销／原子轮换 Hub Key   | `POST /api/authority/update` | 1. 读最新 `authorityEpoch`<br>2. BFF 本地用 Owner 私钥签发新 `HubAuthority`<br>3. `POST /v1/authority/update`                                              | 校验返回 `{ seq, headCid }` 并重新执行 `headSignature` 信任链校验                                                                                 | `409 INVALID_AUTHORITY_EPOCH`、`400 INVALID_REQUEST`                       |
| 校验邀请命令 / 导出诊断 JSON   | 纯前端／`GET /api/snapshot`  | 无额外远端请求                                                                                                                                             | 复用当前已验证快照（脱敏处理，不含私钥与 token）                                                                                                  | —                                                                          |

#### 12 端点全量归属核对（确保边界清晰）

- **Owner UI 主动调用的 7 个端点**：
  1. `GET /v1/info`（完整 9 字段：`swarmId`、`name`、`owner`、`seq`、`headCid`、`hubPublicKey`、`signedAt`、`headSignature`、`limits`）
  2. `POST /v1/blocks/get`（按需批量 CARv1 拉取
     `headCid`、`snapshotCid`、`history[]` 与 `authorityCid`，经 `verifyBlock`
     校验后常驻内存 LRU 缓存——同一版本窗口内重复轮询零额外块流量）
  3. `GET /v1/membership/requests`（待审队列）
  4. `POST /v1/membership/requests/review`（审批／驳回）
  5. `GET /v1/membership/members`（已批准成员与最新 Profile 摘要）
  6. `POST /v1/membership/members/mutate`（添加／改权／移除）
  7. `POST /v1/authority/update`（更新 Owner 签名的 `HubAuthority`）
- **Owner UI 刻意不调用的 5 个端点**：
  - `POST /v1/membership/requests/create`（非成员申请入口，由申请人在自己设备调用
    `ipab swarm join`）
  - `POST /v1/profile/update`（成员自助改 Profile，保持由 `ipab swarm profile`
    处理）
  - `POST /v1/blocks/has`、`POST /v1/blocks/put`、`POST /v1/fs/mutate`（文件系统发布／写路径操作，严格不属于 Owner 治理面板职责）

#### 远端纯协议数据 vs 同机本地可观测数据区分

| 观测维度                                                                                            | 模式 A（远端 HTTPS Hub）                            | 模式 B（同机 `--hub-dir`）                                                                       |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Swarm 身份、`seq`、`headCid`、实时 `headSignature` 验签                                             | 完整支持（`GET /v1/info` + `blocks/get`）           | 完整支持                                                                                         |
| 有界历史窗口（`history[]` 快照列表与变更分类）                                                      | 完整支持（单次 CAR 批量拉取并缓存）                 | 完整支持                                                                                         |
| 协议上限 `limits`（4 项硬上限）                                                                     | 完整支持（`GET /v1/info`）                          | 完整支持                                                                                         |
| 待审队列长度与每条申请详情 / TTL 倒计时                                                             | 完整支持（`GET /v1/membership/requests`）           | 完整支持                                                                                         |
| 队列容量上限、防 DoS 策略（每 IP 限流、`allowJoinRequests` / `trustProxy` / `joinCode` 等运行参数） | 展示 Hub v1 默认基线值并明确标注 `Default baseline` | 展示 Hub v1 默认基线值（`hub-state.json` 仅持久化待审条目与 `maxHistory`，不伪造未落盘运行参数） |
| 块存储统计（总块数、磁盘字节、`maxHistory` 精确值）                                                 | 标注 `Unavailable over remote Hub v1`（不捏造）     | 直接只读统计 `<hubDir>/blocks/blocks` 与 `hub-state.json`                                        |

---

### 问题 4：CLI 入口与目标解析体验（`ipab hub ui`）

#### 命令签名与参数设计

```sh
ipab hub ui [<hub-url>] [options]
```

| 参数                            | 说明                                                                                               | 默认值                                              |
| ------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `<hub-url>` / `--hub-url <url>` | 可选目标 Hub URL（支持位置参数或 `--hub-url` 选项，HTTPS，本机调试允许 `http://127.0.0.1:<port>`） | 自动解析                                            |
| `--swarm <alias>`               | 从本机已注册 Swarm 别名中解析目标 Hub URL 与信任锚点 `owner`                                       | 未指定                                              |
| `--owner <pubkey>`              | 显式指定 Swarm Owner 信任锚点公钥（与 `<hub-url>` 搭配）                                           | 若省略且连接成功则要求匹配本机 `identity.publicKey` |
| `--hub-dir <dir>`               | 启用同机本地增强观测模式，指向本机 Hub 数据目录（自动读取 `swarmId` / `owner` 与只读存储摘要）     | 未启用                                              |
| `--port <port>`                 | 本机回环 Web UI 监听端口（`0..65535`，强制绑定 `127.0.0.1`）                                       | `0`（由 OS 分配空闲端口）                           |
| `--open`                        | 启动就绪后自动调用系统浏览器打开回环 URL（复用 `openLoopbackUrl`）                                 | `false`（安全优先，显式开启）                       |
| `--read-only`                   | 强制以只读观测模式启动，即使本机持有 Owner 私钥也禁止任何写操作                                    | `false`                                             |
| `--state-dir <dir>`             | 沿用全局选项，指定读取 `identity.json` 与 Swarm 配置的本地状态目录                                 | 默认 IPAB state dir                                 |

#### 目标解析优先级

1. 显式传入 `<hub-url>`：按 `normalizeHubUrl`
   校验（强制 HTTPS 或回环 HTTP）；若未传 `--owner`，默认以当前本地
   `identity.publicKey` 作为信任锚点并在首次拉取 `/v1/info` 时强校验匹配；
2. 传入 `--swarm <alias>`：从本机 Swarm 注册表读取该 Hub Swarm 的 URL 与受信任
   `owner` 公钥；
3. 传入 `--hub-dir <dir>`：只读解析 `<hubDir>/hub-state.json` 获取 `owner` 与
   `swarmId`，若未显式给出 `<hub-url>` 则提示传入本机运行中的
   `--hub-url http://127.0.0.1:<port>`（或检测同机默认端口）；
4. 均未指定时：若本机当前默认 Swarm 为 Hub 模式且其
   `owner === localIdentity.publicKey`，自动选中；否则返回清晰错误并打印示例命令。

#### 启动输出与生命周期

- **前台运行**：`ipab hub ui` 作为独立前台命令运行（不依赖后台
  `ipab daemon`，不修改后台 daemon 状态），启动后在 stdout 打印结构化摘要：
  ```text
  IPAB Hub Owner UI listening on http://127.0.0.1:54321/
  Target Hub: https://hub.example.com (swarm 9f8a1b2c3d4e5f60 · team-workspace)
  Owner Identity: <pubkey-prefix>… (writable)
  Press Ctrl+C to stop.
  ```
- **安全退出**：监听 `SIGINT` /
  `SIGTERM`，关闭回环 HTTP 服务器并清空内存中的临时 `uiSessionToken`
  与缓存后退出；支持 `--json` 在启动就绪时输出一行机器可读的
  `{ url, hubUrl, swarmId, mode, writable }`
  元信息（便于脚本与自动化集成测试）。

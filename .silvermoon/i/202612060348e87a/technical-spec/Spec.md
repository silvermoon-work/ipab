# 核心设计：Swarm 单中心自托管 Hub 与去 Kubo 客户端（MVP）

本文档聚焦回答 `research-scope` 中标记为「用户关注」的 3 个核心问题；其余补充工程调研见同目录 [Supplemental.md](./Supplemental.md)。

---

## 用户关注的问题（调研结果）

### 问题 1：中心化 Hub 服务的发现机制

#### 设计结论：稳定 HTTPS URL + DNS/Tunnel 一级切换（MVP 零外部 Variables 依赖）

在 MVP 阶段，**自托管 Hub 本身即作为该 Swarm 的完整 Single Source of Truth**（统一托管 Swarm 元信息、成员列表、`HEAD` 指针与 UnixFS 块存储），**不依赖外部 Variables 服务**：

1. **直接通过稳定 HTTPS URL 接入**：
   - 运维者在 `tuanzi`（或同类常在线设备）启动 Hub，并通过 Cloudflare Tunnel / Tailscale / 反向代理绑定一个稳定域名（例如 `https://hub.example.com`；仅本机调试允许 `http://127.0.0.1:<port>`）；
   - 客户端接入 Swarm 时，在本地配置中记录该 Swarm 的 **Hub URL** 与 **信任锚点（`swarmId` + `owner` Ed25519 公钥）**；
   - 后续迁移或更换承载机器时，运维者**直接通过 DNS 解析或 Cloudflare Tunnel 路由切换后端主机**，客户端无需修改配置、无需变更 Swarm 身份即可无缝切换。
2. **DNS 切换下的身份校验（防连错或劫持）**：
   - 客户端连接 Hub 后调用 `GET /v1/info`，获取 `head.authorityCid`、当前 `hubPublicKey` 以及**当前 Hub 对 `(swarmId, head.seq, head.headCid, signedAt)` 的实时背书签名 `headSignature`**（并通过 `POST /v1/blocks/get` 拉取并缓存 `authorityCid` 对应的 Owner 签名 `HubAuthority` 块）；
   - 客户端用本地信任锚点 `owner` 公钥校验 `HubAuthority` 签名，确认 `hubPublicKey` 等于 `owner` 或属于 `authorizedHubKeys` 集合，再校验 `headSignature` 有效；
   - **好处**：通过 DNS 切换到另一台已授权且已同步的骨干机器时，**无需改动 `headCid`、也无需拷贝旧机器私钥**，新 Hub 直接用自己的密钥在 `/v1/info` 中为同一个 `headCid` 背书即可，即使旧 Hub 已被吊销也不受影响。
3. **与 Variable Service 二级发现的演进边界**：
   - Variable Service 本质上是面向“不想自行维护域名”或“需要自动故障切主”场景的**二级动态发现层（类似动态域名）**，**不作为本 MVP 的必选依赖**；
   - 后续在 `backbone-hub-failover`（Idea `2026120604142a25`）中，如需动态指针发现，只需在客户端解析入口前增加一层“通过 Variable Service 解析最新 Hub URL”的可选解析器即可，Hub HTTP 协议本身零破坏变更。

---

### 问题 2：中心化 Hub 的 HTTP/HTTPS 接口定义方式

#### 设计原则

- **单端口、统一 `/v1/*` 标准 HTTP/HTTPS**：所有控制面与数据面接口统一挂载在 `/v1/*` 前缀下，天然兼容 Cloudflare Tunnel、Tailscale Serve/Funnel 与常见反向代理，不依赖非标端口或 libp2p。
- **零外部 Variables 依赖**：Swarm 元信息、`HEAD` 指针与内容块均由 Hub 单点托管并持久化；客户端不再需要直连外部 Variables 服务。
- **极简对称的批量块层（CARv1）+ 路径级 Mutation**：
  - 块层收敛为对称的 3 个批量端点：`blocks/has`（缺失块探测）、`blocks/get`（批量拉取 CARv1）、`blocks/put`（批量上传 CARv1），单块读写天然作为单元素批次处理，消除单块／批量双套代码路径；
  - 客户端读块后强制逐块执行 `verifyBlock(cid, bytes)` 校验 SHA-256 并本地解析 UnixFS 目录树；
  - 写侧通过 `POST /v1/fs/mutate` 复用 `apps/cli/src/swarm-fs-core.ts` 既有的 `applyUnixfsMutations` 在 Hub 端串行合并并推进 `HEAD`。
  - 面向纯浏览器 Web UI 的聚合 FS 读／检索接口（`fs/ls`、`fs/stat`、`fs/search` 等）拆分至独立后续 Idea（`hub-fs-api`）跟进。

#### 统一状态根模型：版本包络 + 有界历史窗口 + 活状态同库分治（均入 IPFS）

为同时满足**单 CID 同步／切主**、**保留最近可回滚历史**、**自动剪枝防磁盘无限膨胀**以及**不污染用户文件系统**，Swarm 的所有持久权威状态统一存入同一 IPFS 块存储（DAG-CBOR / UnixFS），采用两层结构：

```text
headCid (DAG-CBOR, 纯不可变版本包络 —— 不含 hubPublicKey 或 Hub 签名)
├── current  ──▶ snapshotCid (DAG-CBOR, 当前快照，内部不含任何历史 Link)
│                ├── seq
│                ├── fsRootCid      ──▶ v7 UnixFS 用户文件系统树（ls / read / publish / rm 操作区）
│                ├── authorityCid   ──▶ Owner 签名的 HubAuthority（authorizedHubKeys + authorityEpoch）
│                ├── membershipCid  ──▶ 当前已批准成员表（DAG-CBOR: publicKey -> permissions，由授权 Hub 维护）
│                └── profilesCid    ──▶ ProfilesMap（DAG-CBOR: publicKey -> profileCid）
│                                       └── profileCid ──▶ 成员自签名的 MemberProfile（name / description）
└── history  ──▶ [snapshotCid(seq-1), ..., snapshotCid(seq-K)]（原生 IPLD Link 有界列表，默认最近 30 个版本）
```

- **不可变数据与当前宿主身份解耦**：`headCid` 与 `snapshotCid` 内部**不嵌入 `hubPublicKey` 或 Hub 签名**，完全独立于承载它的具体 Hub 机器；当前提供服务的 Hub 在 `GET /v1/info` 中返回自身 `hubPublicKey` 以及对当前 `(swarmId, seq, headCid, signedAt)` 的实时背书签名（`headSignature`）。切换 Hub（甚至旧 Hub 已退役／被吊销）时，无需重写或生成新的 `headCid`。
- **文件系统纯净**：`fsRootCid` 与 `authorityCid` / `membershipCid` / `profilesCid` 平行挂载在 `snapshotCid` 下，用户日常 `ls` / `read` / `publish` 完全看不到内部治理、Profile 或历史对象。
- **有界历史窗口 + 自动剪枝**：单个 `snapshotCid` 内部不包含指向旧版本的链式 Link；每次状态推进时，新的 `headCid` 令 `current = newSnapshotCid`，`history = [oldCurrent, ...oldHistory].slice(0, maxHistory - 1)`（默认窗口总计 30 个版本，支持 Hub 配置）。被滑出窗口的更旧快照自动脱离 `headCid` 闭包，GC 可安全回收其独占的旧数据块；窗口内未修改的文件与目录自动块级共享去重，几乎不占额外空间。
- **单 CID 可复制／可切主**：未来 `backbone-hub-failover` 中，骨干节点只需同步最新 `headCid`，即可一次性获得严格一致的**当前快照（文件系统 + Hub 授权 + 成员名单 + Profile）及最近有界历史窗口**（轻同步时也可仅拉取 `headCid.current`），切中心后新 Hub 直接在 `/v1/info` 中用自身密钥背书该 `headCid`，零数据重写、零数据库迁移。
- **未审批申请不污染 DAG**：只有尚未通过审批的临时申请队列（`POST /v1/membership/requests/create`）停留在 Hub 本地有界队列（带 TTL 与防刷限流），审批通过后再由 Hub 写入 `membershipCid` 与 `profilesCid`。

#### 端点一览（MVP 共 12 个端点：3 个纯读 `GET` + 9 个统一动作 `POST`）

全接口采用统一 RPC 风格（所有写／操作类均走 `POST` 并在 JSON/CAR 请求体中传参，避免在 URL 路径中编码公钥或混用 `PUT`/`DELETE`）：

| 类别 | 方法与路径 | 用途与核心参数 | 鉴权 |
| ---- | ---------- | -------------- | ---- |
| 发现与元信息 | `GET /v1/info` | 返回 Swarm 身份、当前 `head`（`seq`/`headCid`/`snapshotCid`/`fsRootCid`/`authorityCid`/`membershipCid`/`profilesCid`/`historyCount`）、`hubPublicKey` 与实时背书签名 `headSignature` | 成员签名（`read`） |
| 节点授权更新 | `POST /v1/authority/update` | **仅在新增或吊销 Hub/Pivot 节点授权时使用**：Owner 提交递增 `authorityEpoch` 并由 Owner 私钥签名的 `HubAuthority` | Owner 签名 |
| 申请（Request 级） | `POST /v1/membership/requests/create` | 非成员提交自签名加入申请（受 IP 限流、队列上限、TTL 与可选邀请码保护）；仅存 Hub 临时队列，不写入 IPFS | 申请人自签名（非成员可调） |
| 申请（Request 级） | `GET /v1/membership/requests` | Owner 查看当前待审批的加入申请列表 | Owner 签名 |
| 申请（Request 级） | `POST /v1/membership/requests/review` | Owner 统一处理加入申请：`{ requestId, decision: "approve" \| "reject", permissions?, reason? }`；批准时直接写入 `membershipCid` 并推进 `headCid`，驳回时清除该申请，均无需递增 `epoch` | Owner 签名 |
| 成员（Member 级） | `GET /v1/membership/members` | 查看当前已批准成员列表及其最新 Profile 摘要（同时附 `membershipCid` / `profilesCid` 供按需块级核验） | 成员签名（`read`） |
| 成员（Member 级） | `POST /v1/membership/members/mutate` | Owner 统一管理成员：`{ op: "set", publicKey, permissions }`（直接添加／改权）或 `{ op: "remove", publicKey }`（立即移除，不影响其他在线成员） | Owner 签名 |
| 个人 Profile | `POST /v1/profile/update` | 已批准成员提交自签名的 `MemberProfile`（修改自己的 `name` / `description`）；Hub 验签后写入 IPFS、更新 `profilesCid` 并推进 `headCid`，**不动 `fsRootCid`** | 成员签名（仅改本人） |
| 缺失块探测 | `POST /v1/blocks/has` | 批量查询 Hub 是否已持有指定 CID 列表，用于上传前去重 | 成员签名（`write`） |
| 批量块读取 | `POST /v1/blocks/get` | 按客户端指定的缺失 CID 列表批量拉取块（同时支持读取 `headCid`、`fsRoot`、`authorityCid`、`membershipCid` 与 `profilesCid`），流式返回 CARv1 | 成员签名（`read`） |
| 批量块上传 | `POST /v1/blocks/put` | 以 CARv1（`application/vnd.ipld.car; version=1`）幂等批量上传缺失块，Hub 逐块校验 SHA-256 并落盘 | 成员签名（`write`） |
| 路径级写入提交 | `POST /v1/fs/mutate` | 提交带成员签名的单路径／多路径原子变更（与 `members/mutate` 动词一致，无 `epoch` 负担），由 Hub 校验 `expectedCid`、自动合并 `fsRootCid` 并原子推进 `headCid`（同时滑动裁剪 `history`） | 成员签名（`write`） |

> 注：除 `POST /v1/membership/requests/create` 仅要求申请人自签名以证明持有对应私钥外，其余所有端点均通过统一请求头携带已批准成员或 Owner 的 Ed25519 短时签名（详见 [Supplemental.md](./Supplemental.md) 补充问题 4）。

#### 信任委托模型、日常去 `epoch` 的成员管理与防 DoS 机制

1. **1 层密码学委托：`Owner → Hub 授权密钥`（彻底消灭日常 `epoch`）**：
   - Owner 持有 Swarm 根密钥（`owner` 公钥为不可变信任锚点），仅需在初始化或增删 Hub/Pivot 节点时签发一份轻量的 **`HubAuthority`（DAG-CBOR，存为 `authorityCid`）**：
     ```json
     {
       "v": 1,
       "swarmId": "<swarm-id>",
       "owner": "<owner-ed25519-public-key>",
       "authorityEpoch": 1,
       "authorizedHubKeys": ["<hub-ed25519-public-key>"],
       "updatedAt": "2026-12-06T07:45:00.000Z",
       "signature": "<owner-ed25519-signature-over-canonical-authority>"
     }
     ```
   - `authorityEpoch` **仅用于吊销或轮换受损／退役的 Hub 节点**（通过 `POST /v1/authority/update` 提交 `authorityEpoch + 1`）；日常 99% 的文件读写、成员审批、移除成员、修改 Profile **完全不需要、也不感知 `epoch`**。
   - 受 Owner 授权的 Hub 节点持有自己的 Hub Ed25519 密钥对，每次更新文件系统、成员表或 Profile 后将纯数据块写入 IPFS 并推进 `headCid`；对外响应 `GET /v1/info` 时，由当前提供服务的 Hub 用自身密钥对 `(swarmId, head.seq, head.headCid, signedAt)` 实时签发背书签名 `headSignature`。
2. **Owner 极简审批与成员管理（统一动作语义，Hub 仍无需存放 Owner 私钥）**：
   - **成员提交申请（`POST /v1/membership/requests/create`）**：新成员提交自签名的申请体 `{ v: 1, swarmId, publicKey, name, note?, joinCode?, timestamp, nonce, signature }`，Hub 验签证明申请人持有 `publicKey` 对应私钥后返回 `202 Accepted` `{ requestId, status: "pending", expiresAt }`；同一 `publicKey` 重复申请幂等覆盖，已是成员返回 `409 ALREADY_MEMBER`。
   - **Owner 统一审批与管理**：Owner 在自己常用设备上（或本机）只需用 Owner 私钥对 HTTP 请求头签名证明“我是 Owner”：
     - **Request 级审核（批准／驳回统一接口）**：`POST /v1/membership/requests/review`，传入 `{ requestId, decision: "approve" | "reject", permissions?, reason? }`；批准时 Hub 直接将该成员写入 `membershipCid`、清理待审申请并推进 `headCid`，驳回时清除该申请；
     - **Member 级变更（添加／改权／移除统一接口）**：`POST /v1/membership/members/mutate`，传入 `{ op: "set", publicKey, permissions }` 或 `{ op: "remove", publicKey }`；移除成员立即生效，且不中断其他任何在线成员。
3. **成员 Profile 解耦（自签名入 IPFS）**：
   - 成员通过审批后，随时可通过 `POST /v1/profile/update`（CLI 复用 `ipab swarm profile --name <新名字>`）提交自签名 `MemberProfile`（`{ v: 1, swarmId, publicKey, seq, name, description?, updatedAt, signature }`，`seq` 严格递增）；Hub 验签后更新 `profilesCid` 并推进 `headCid`，**无需重新申请、无需 Owner 介入、不动 `fsRootCid`**。
4. **API 验签与信任边界**：
   - **客户端与未来骨干节点验真（2 跳链）**：校验 `authorityCid` 由不可变 `owner` 公钥签名（且 `authorityEpoch` 未回滚）→ 确认 `/v1/info` 返回的 `hubPublicKey` 等于 `owner` 或在 `authorizedHubKeys` 中 → 校验 `/v1/info` 中的 `headSignature` 对当前 `(swarmId, seq, headCid, signedAt)` 有效。
   - **逐请求鉴权（所有受保护端点）**：校验 HTTP `Authorization: IPAB-Ed25519` 请求头（`±120s` 时间窗、nonce 防重放、请求方法／路径／`swarmId`／请求体摘要的 Ed25519 签名）→ 对照当前 `membershipCid`（`owner` 天然具备全部管理与读写权限）判定接口权限；未在列表或权限不足立即返回 `403 MEMBER_EXCLUDED` / `FORBIDDEN`。
   - **信任前提（显式边界）**：本委托模型信任受 Owner 授权的自托管 Hub（如 `tuanzi`）不会在未经 Owner 请求的情况下擅自篡改成员表；若怀疑某台 Hub 节点泄露，Owner 只需签发更高 `authorityEpoch` 的 `HubAuthority` 将该节点公钥移出 `authorizedHubKeys` 即可吊销其全部签发权。
5. **针对 `POST /v1/membership/requests/create` 的防 DoS 与防刷机制**（唯一对非成员开放的入口）：
   - **按 IP 限流**：对同一来源 IP 实施滑动窗口／令牌桶限流（默认每 IP 每 10 分钟最多 5 次，超限返回 `429 RATE_LIMITED` 并附 `Retry-After`）；默认取真实 socket 远端 IP，**仅在显式配置 `--trust-proxy`（如 Cloudflare Tunnel）时才读取受信任代理头（`CF-Connecting-IP` / `X-Forwarded-For`）**，防止客户端伪造 IP 头绕过限流；
   - **待审队列容量硬上限 + TTL 过期**：全局待审申请数设硬上限（默认 `maxPendingRequests: 64`）与自动过期时间（默认 7 天），满额时拒绝新申请（`429 REQUEST_QUEUE_FULL`），避免内存或磁盘被刷爆；
   - **请求体与字段硬上限 + 同公钥幂等覆盖**：单请求体 ≤ `4 KiB`（`name` ≤ 64 字符、`note` ≤ 256 字符），同一 `publicKey` 重复提交覆盖原槽位、不占新配额；
   - **可选邀请码（`joinCode`）与开关**：Hub 支持配置可轮换的 `joinCode`（不匹配直接返回 `403 INVALID_JOIN_CODE`），也支持 Owner 随时关闭在线申请开关（仅允许线下 `hub member add`）。

#### 核心接口数据结构

1. **`GET /v1/info`**
   ```json
   {
     "v": 1,
     "swarmId": "<swarm-id>",
     "name": "team-workspace",
     "owner": "<owner-ed25519-public-key>",
     "authorityEpoch": 1,
     "hubPublicKey": "<current-hub-ed25519-public-key>",
     "signedAt": "2026-12-06T08:35:00.000Z",
     "headSignature": "<current-hub-signature-over-swarmId-seq-headCid-signedAt>",
     "head": {
       "seq": 42,
       "headCid": "<current-version-envelope-dag-cbor-cid>",
       "snapshotCid": "<current-snapshot-dag-cbor-cid>",
       "fsRootCid": "<current-v7-unixfs-root-cid>",
       "authorityCid": "<current-owner-signed-hub-authority-cid>",
       "membershipCid": "<current-membership-dag-cbor-cid>",
       "profilesCid": "<current-profiles-map-cid>",
       "historyCount": 29,
       "maxHistory": 30,
       "updatedAt": "2026-12-06T04:05:00.000Z",
       "writer": "<last-writer-public-key>"
     },
     "limits": {
       "maxBlockBytes": 2097152,
       "maxBlocksHasBatch": 512,
       "maxBlocksGetBatch": 128,
       "maxBlocksGetResponseBytes": 16777216,
       "maxBlocksPutBatch": 128,
       "maxBlocksPutRequestBytes": 16777216,
       "maxMutationOps": 64
     },
     "capabilities": ["blocks-car-v1", "fs-mutate-v1", "hub-authority-v1"]
   }
   ```

2. **`POST /v1/blocks/has`**（缺失块探测）
   - Request：`{ "cids": ["bafy...", "bafk..."] }`（单批上限 `maxBlocksHasBatch: 512`）
   - Response：`200 OK` `{ "present": ["bafy..."], "missing": ["bafk..."] }`

3. **`POST /v1/blocks/get`**（批量按需拉块，CARv1 流式响应）
   - Request：`{ "cids": ["bafy...", "bafk..."] }`（单批上限 `maxBlocksGetBatch: 128`；客户端先过滤本地缓存已有的 CID，仅请求缺失子块；单块读取即 1 个 CID 的批次）
   - Response：`200 OK`，`Content-Type: application/vnd.ipld.car; version=1`，流式返回 Hub 持有的请求块；单次响应字节上限 `maxBlocksGetResponseBytes`（默认 `16 MiB`，远低于 Cloudflare Tunnel 100 MiB 限制），达到上限时在完整块边界停止写出，客户端对比已收到 CID 与请求列表即可继续分批拉取或识别缺失块。
   - 客户端逐块解析 CAR 后必须执行 `verifyBlock(cid, bytes)`，校验通过后写入本地缓存。

4. **`POST /v1/blocks/put`**（批量上传缺失块，CARv1 请求体）
   - Headers：`Content-Type: application/vnd.ipld.car; version=1`
   - Body：CARv1 字节流（单批总字节 ≤ `maxBlocksPutRequestBytes`，默认 `16 MiB`；块数 ≤ `maxBlocksPutBatch: 128`；单块 ≤ `maxBlockBytes: 2 MiB`）。大文件或大目录由客户端自动切分为多个 ≤ `16 MiB` 的 CAR 批次并发上传。
   - 行为：Hub 流式解包并逐块校验 SHA-256 与声明的 CID 一致后幂等落盘；若任意块哈希不匹配返回 `400 BLOCK_HASH_MISMATCH`，超限返回 `413 PAYLOAD_TOO_LARGE` / `BLOCK_TOO_LARGE`。
   - Response：`200 OK` `{ "stored": ["bafk..."], "alreadyPresent": ["bafy..."] }`

5. **`POST /v1/fs/mutate`**（核心写入与无冲突自动合并）
   - Request（不再需要 `epoch` 字段）：
     ```json
     {
       "v": 1,
       "swarmId": "<swarm-id>",
       "member": "<member-ed25519-public-key>",
       "idempotencyKey": "<uuid>",
       "timestamp": "2026-12-06T04:05:00.000Z",
       "nonce": "<random-hex>",
       "ops": [
         {
           "op": "set",
           "path": "docs/architecture",
           "expectedCid": "bafy...old-or-null",
           "targetCid": "bafy...new"
         },
         {
           "op": "delete",
           "path": "docs/obsolete",
           "expectedCid": "bafy...old"
         }
       ],
       "signature": "<ed25519-signature-over-canonical-payload>"
     }
     ```
   - Hub 处理流程（单 Swarm 进程内串行事务队列执行）：
     1. 校验请求结构、时间戳窗口、nonce 防重放、`swarmId`、成员当前在 `membershipCid` 批准列表内且具备 `write` 权限、以及成员对规范化请求体的 Ed25519 签名；若 `idempotencyKey` 已成功提交则幂等返回原结果；
     2. 校验 `ops` 中每个 `path` 符合既有 `normalizeSwarmFsPath` / `assertWritableSwarmFsPath` 规则；
     3. 校验所有 `set` 操作引用的 `targetCid` 及其完整 DAG 闭包已在 Hub 本地完整存在；若缺失，返回 `422 MISSING_BLOCKS`（附带缺失 CID 列表，客户端补传后重试）；
     4. 读取当前最新 `HEAD` 对应的 v7 UnixFS Root，逐条校验 `resolveSnapshotName(currentRoot, op.path) === op.expectedCid`（`null` 表示要求目标路径当前不存在）；
     5. 若任意一条不匹配，整批原子拒绝，返回 `409 Conflict`：
        ```json
        {
          "error": {
            "code": "PATH_CONFLICT",
            "message": "One or more target paths changed since expectedCid.",
            "details": {
              "seq": 42,
              "rootCid": "<latest-root-cid>",
              "conflicts": [
                {
                  "path": "docs/architecture",
                  "expectedCid": "bafy...old",
                  "actualCid": "bafy...other"
                }
              ]
            }
          }
        }
        ```
     6. 若全部匹配，直接调用既有 `applyUnixfsMutations` 生成新的 `fsRootCid`，在保持当前 `membershipCid` 与 `profilesCid` 不变的前提下构建新 `snapshotCid`，生成新 `headCid`（`current = newSnapshotCid`，`history` 滑动裁剪至最多 `maxHistory - 1` 条）写入 IPFS 块存储，并原子推进 Hub 本地 `HEAD`；
     7. 成功后返回 `200 OK`：
        ```json
        {
          "seq": 43,
          "previousSeq": 42,
          "headCid": "<new-head-cid>",
          "snapshotCid": "<new-snapshot-cid>",
          "fsRootCid": "<new-fs-root-cid>",
          "previousFsRootCid": "<prev-fs-root-cid>",
          "idempotencyKey": "<uuid>",
          "appliedOps": 2
        }
        ```

#### 统一错误格式与版本演进规范

- **统一错误体**：所有 `4xx`/`5xx` 均返回 `{ "error": { "code": "<STABLE_CODE>", "message": "<human-readable>", "details"?: { ... } } }`。
- **核心错误码**：`UNAUTHORIZED`（401）、`FORBIDDEN` / `MEMBER_EXCLUDED`（403）、`BLOCK_NOT_FOUND`（404）、`PATH_CONFLICT`（409）、`BLOCK_TOO_LARGE`（413）、`MISSING_BLOCKS`（422）、`RATE_LIMITED`（429）、`HUB_UNAVAILABLE`（503）。
- **版本演进**：URL 前缀 `/v1/` 控制大版本不兼容变更；请求／响应体带 `v: 1`；增量能力通过 `/v1/info` 的 `capabilities` 数组协商。

---

### 问题 3：对现有 Client 的用户可见影响

以下仅列出**用户层真实可见的变化**（日常 `read` / `cat` / `ls` / `publish` / `rm` / `status` 等命令用法不变、仅底层实现切换的部分不在此赘述）：

1. **普通用户的 Swarm 加入与管理大幅简化**
   - **在线一键申请接入**：普通用户执行 `ipab swarm join <hub-url> --owner <owner-pubkey> [--name <name>] [--code <join-code>] [--alias <name>]` 直接向 Hub 提交自签名加入申请（或由 Owner 预先放行后执行 `ipab swarm connect`），Owner 在线审批通过后即可直接读写，无需线下拷贝公钥或传递申请文件；
   - **移除大量前置概念与手工步骤**：不再需要 `swarm request` 导出申请文件、不再需要审批信封解密、不再需要维护个人 P2P multiaddr 地址列表，也不再需要理解 `PeerID`、`Pivot` 角色、`Variables` 服务或 `Tailscale` 组网；成员后续改展示名直接复用 `ipab swarm profile --name <新名字>`（通过 `POST /v1/profile/update` 更新到 IPFS 独立 `profilesCid`，无需重新申请）；
   - **日常 Swarm 管理只剩三件事**：加入／接入与移除连接（`swarm join` / `swarm connect` / `swarm remove`）、查看与切换别名（`swarm list` / `--swarm <alias>`）、日常读写发布。
2. **首次安装与运行环境更轻量**
   - 普通客户端不再下载或启动 Kubo，不监听入站端口，Windows 下不再弹出防火墙放行提示。
3. **新增命令**
   - **客户端接入**：`ipab swarm join <hub-url> --owner <owner-pubkey> [...]`、`ipab swarm connect <hub-url> --owner <owner-pubkey> [--alias <name>]`；
   - **Owner／Hub 运维**：`ipab hub init`、`ipab hub serve`、`ipab hub request list/approve/reject`、`ipab hub member add/remove/list`（均支持在 Hub 本机或由 Owner 从自己电脑远程调用；Owner 只需证明身份即可一键审批或增删成员，Hub 无需存放 Owner 私钥）。
4. **冲突与错误提示**
   - 并发写入不同路径不再报全局 `HEAD CAS` 冲突失败；仅修改同一路径时报错，并直接列出具体冲突路径及线上最新 CID；
   - 网络或权限异常时不再出现 `0 peers` / `Bitswap timeout` / `No authorized Pivot` 等 P2P 报错，改为直接提示当前 Hub URL 不可达、成员未授权或 HTTP 状态错误。
5. **MVP 功能边界提示**
   - Hub 模式下服务端全文搜索（`search`）暂不在本 MVP 提供，留待独立 Idea `hub-fs-api`（`2026120607228415`）补齐。



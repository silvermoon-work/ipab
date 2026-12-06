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
   - 客户端连接 Hub 后调用 `GET /v1/info`，响应携带 `swarmId`、`owner`、`epoch`、`hubPublicKey`、`authorizedHubKeys`（由 `owner` 签名的授权 Hub 公钥列表）以及当前 Hub 对响应的签名；
   - 客户端验证 `owner` 与本地信任锚点一致，且 `hubPublicKey` 等于 `owner` 或在 `owner` 签名的 `authorizedHubKeys` 集合中；
   - **好处**：通过 DNS 切换到另一台已授权的骨干机器时，新机器无需拷贝旧机器私钥，客户端即可自动认可新 Hub 身份，同时拒绝未授权服务器的冒充。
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
  - 写侧通过 `POST /v1/mutations` 复用 `apps/cli/src/swarm-fs-core.ts` 既有的 `applyUnixfsMutations` 在 Hub 端串行合并并推进 `HEAD`。
  - 面向纯浏览器 Web UI 的聚合 FS 读／检索接口（`fs/ls`、`fs/stat`、`fs/search` 等）拆分至独立后续 Idea（`hub-fs-api`）跟进。

#### 端点一览（MVP 共 9 个端点）

| 类别 | 方法与路径 | 用途 | 鉴权 |
| ---- | ---------- | ---- | ---- |
| 发现与元信息 | `GET /v1/info` | 返回 Swarm 身份、`owner` 签名授权、当前 `head`（`seq`/`rootCid`）、能力与大小限制 | 成员签名（`read`） |
| 提交加入申请 | `POST /v1/membership/requests` | 非成员提交自签名的加入申请（受 IP 限流、队列上限、TTL 与可选邀请码保护） | 申请人自签名（非成员可调） |
| 查看待审申请 | `GET /v1/membership/requests` | Owner 查看当前待审批的成员加入申请列表 | Owner 签名 |
| 驳回加入申请 | `DELETE /v1/membership/requests/{requestId}` | Owner 驳回并清除一条待审申请 | Owner 签名 |
| 成员名单更新 | `PUT /v1/membership` | Owner 提交经私钥签名的最新 Membership Manifest（审批通过、增删成员、改权限或授权 Hub），Hub 验签并校验 `epoch` 递增后原子生效，同时自动清理已通过成员的待审申请 | Owner 签名 |
| 缺失块探测 | `POST /v1/blocks/has` | 批量查询 Hub 是否已持有指定 CID 列表，用于上传前去重 | 成员签名（`write`） |
| 批量块读取 | `POST /v1/blocks/get` | 按客户端指定的缺失 CID 列表批量拉取块，流式返回 CARv1（`application/vnd.ipld.car; version=1`） | 成员签名（`read`） |
| 批量块上传 | `POST /v1/blocks/put` | 以 CARv1（`application/vnd.ipld.car; version=1`）幂等批量上传缺失块，Hub 逐块校验 SHA-256 并落盘 | 成员签名（`write`） |
| 路径级写入提交 | `POST /v1/mutations` | 提交带成员签名的单路径／多路径原子变更，由 Hub 校验 `expectedCid`、自动合并并原子推进本地 `HEAD` | 成员签名（`write`） |

> 注：除 `POST /v1/membership/requests` 仅要求申请人自签名以证明持有对应私钥外，其余所有端点均通过统一请求头携带已批准成员或 Owner 的 Ed25519 短时签名（详见 [Supplemental.md](./Supplemental.md) 补充问题 4），保护私有 Swarm 内容不被公网匿名访问。

#### Owner 成员身份管理、申请审批与防 DoS 机制

1. **Owner 签名的 Membership Manifest（唯一成员权威源）**：
   - 成员列表与授权 Hub 列表不采用 Hub 本地裸配置，而是由 **Owner 私钥签名的规范化（JCS）Membership Manifest** 承载：
     ```json
     {
       "v": 1,
       "swarmId": "<swarm-id>",
       "owner": "<owner-ed25519-public-key>",
       "epoch": 2,
       "authorizedHubKeys": ["<hub-ed25519-public-key>"],
       "members": [
         {
           "publicKey": "<member-ed25519-public-key>",
           "name": "alice",
           "permissions": ["read", "write"]
         }
       ],
       "updatedAt": "2026-12-06T07:45:00.000Z",
       "signature": "<owner-ed25519-signature-over-canonical-manifest>"
     }
     ```
   - 每次审批通过、直接新增成员、移除成员、调整权限或变更 `authorizedHubKeys` 时，Owner 将 `epoch` 递增 `+1` 并使用 Owner Ed25519 私钥对去除 `signature` 后的规范化 JSON 重新签名。
2. **完整的在线申请 → Owner 审批闭环**：
   - **成员提交申请（`POST /v1/membership/requests`）**：新成员提交自签名的申请体 `{ v: 1, swarmId, publicKey, name, note?, joinCode?, timestamp, nonce, signature }`，Hub 验签证明申请人持有 `publicKey` 对应私钥后返回 `202 Accepted` `{ requestId, status: "pending", expiresAt }`；同一 `publicKey` 重复申请幂等覆盖原待审条目，已是成员则返回 `409 ALREADY_MEMBER`。
   - **Owner 查看与审批**：Owner（可在 Hub 本机，也可在自己电脑上远端操作，**Hub 无需存放 Owner 私钥**）通过 `GET /v1/membership/requests` 拉取待审列表：
     - **批准**：将目标 `publicKey` 加入本地新 Manifest、递增 `epoch`、用 Owner 私钥签名并调用 `PUT /v1/membership` 推送生效；Hub 自动清理对应待审记录；
     - **驳回**：调用 `DELETE /v1/membership/requests/{requestId}` 清除该申请；
     - **直接添加／移除**：同样支持不经申请直接 `ipab hub member add/remove` 签发新 Manifest。
3. **API 如何验证 Owner 对成员身份的签发**：
   - **Manifest 准入与防回滚验证（Hub 启动加载 & `PUT /v1/membership`）**：
     1. 核对 `manifest.swarmId` 与 `manifest.owner` 与 Hub 绑定的不可变 Swarm 信任锚点一致；
     2. 使用 `manifest.owner` 公钥校验 `manifest.signature` 对规范化（JCS）Manifest 的 Ed25519 签名；
     3. 校验 `manifest.epoch` 严格大于当前生效 `epoch`（`PUT /v1/membership` 要求 `newEpoch === currentEpoch + 1`），防止旧 Manifest 重放导致已移除成员复活；
     4. 校验通过后原子替换 Hub 当前生效的 Manifest。
   - **逐请求成员鉴权（所有业务端点）**：
     1. 验证 HTTP `Authorization: IPAB-Ed25519` 请求头（`±120s` 时间窗、nonce 防重放、请求方法／路径／`swarmId`／请求体摘要的 Ed25519 签名）；
     2. 在**已通过 Owner 验签的当前 Manifest** 中查找请求者公钥 `key`（`key === manifest.owner` 天然具备完整读写与管理权限；普通成员须存在于 `manifest.members` 且具备对应接口所需的 `read` 或 `write` 权限）；
     3. 不在当前 Manifest 中或权限不足时立即返回 `403 MEMBER_EXCLUDED` / `FORBIDDEN`；
     4. `POST /v1/mutations` 额外校验请求体内的 `epoch === manifest.epoch`、`member === key` 以及成员对 Mutation payload 的独立签名，确保写操作与当前成员世代强绑定。
   - **客户端反向验证 Hub 身份**：`GET /v1/info` 附带当前 Manifest 的 Owner 签名授权信息，客户端用本地信任锚点 `owner` 公钥验签，确认当前响应的 `hubPublicKey` 属于 `owner` 或 `authorizedHubKeys`。
4. **针对 `POST /v1/membership/requests` 的防 DoS 与防刷机制**（唯一对非成员开放的入口）：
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
     "epoch": 1,
     "hubPublicKey": "<current-hub-ed25519-public-key>",
     "authorizedHubKeys": ["<owner-or-authorized-hub-pubkeys>"],
     "authoritySignature": "<owner-signature-over-swarmId-epoch-authorizedHubKeys>",
     "head": {
       "seq": 42,
       "rootCid": "<current-v7-root-cid>",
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
     "capabilities": ["blocks-car-v1", "mutations-v1"]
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

5. **`POST /v1/mutations`**（核心写入与无冲突自动合并）
   - Request：
     ```json
     {
       "v": 1,
       "swarmId": "<swarm-id>",
       "epoch": 1,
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
     1. 校验请求结构、时间戳窗口、nonce 防重放、`swarmId` / `epoch`、成员当前在批准列表内、以及成员对规范化请求体的 Ed25519 签名；若 `idempotencyKey` 已成功提交则幂等返回原结果；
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
     6. 若全部匹配，直接调用既有 `applyUnixfsMutations` 生成 `newRootCid`，持久保存新根树并原子推进 Hub 本地 `HEAD`（`seq + 1`、`rootCid`、记录已签名的 Mutation 审计日志，并更新搜索索引）；
     7. 成功后返回 `200 OK`：
        ```json
        {
          "seq": 43,
          "previousSeq": 42,
          "rootCid": "<new-root-cid>",
          "previousRootCid": "<prev-root-cid>",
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
   - **移除大量前置概念与手工步骤**：不再需要 `swarm request` 导出申请文件、不再需要审批信封解密、不再需要维护个人 Profile 地址列表（`swarm profile`），也不再需要理解 `PeerID`、`Pivot` 角色、`Variables` 服务或 `Tailscale` 组网；
   - **日常 Swarm 管理只剩三件事**：加入／接入与移除连接（`swarm join` / `swarm connect` / `swarm remove`）、查看与切换别名（`swarm list` / `--swarm <alias>`）、日常读写发布。
2. **首次安装与运行环境更轻量**
   - 普通客户端不再下载或启动 Kubo，不监听入站端口，Windows 下不再弹出防火墙放行提示。
3. **新增命令**
   - **客户端接入**：`ipab swarm join <hub-url> --owner <owner-pubkey> [...]`、`ipab swarm connect <hub-url> --owner <owner-pubkey> [--alias <name>]`；
   - **Owner／Hub 运维**：`ipab hub init`、`ipab hub serve`、`ipab hub request list/approve/reject`、`ipab hub member add/remove/list`（均支持在 Hub 本机或由 Owner 从自己电脑通过 `PUT /v1/membership` 远程管理，Hub 无需存放 Owner 私钥）。
4. **冲突与错误提示**
   - 并发写入不同路径不再报全局 `HEAD CAS` 冲突失败；仅修改同一路径时报错，并直接列出具体冲突路径及线上最新 CID；
   - 网络或权限异常时不再出现 `0 peers` / `Bitswap timeout` / `No authorized Pivot` 等 P2P 报错，改为直接提示当前 Hub URL 不可达、成员未授权或 HTTP 状态错误。
5. **MVP 功能边界提示**
   - Hub 模式下服务端全文搜索（`search`）暂不在本 MVP 提供，留待独立 Idea `hub-fs-api`（`2026120607228415`）补齐。



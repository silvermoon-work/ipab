# 核心设计：Swarm 单中心自托管 Hub 与去 Kubo 客户端（MVP）

本文档聚焦回答 `research-scope`
中标记为「用户关注」的 3 个核心问题；其余补充工程调研见同目录
[Supplemental.md](./Supplemental.md)。

---

## 用户关注的问题（调研结果）

### 问题 1：中心化 Hub 服务的发现机制

#### 设计结论：稳定 HTTPS URL + DNS/Tunnel 一级切换（MVP 零外部 Variables 依赖）

在 MVP 阶段，**自托管 Hub 本身即作为该 Swarm 的完整 Single Source of
Truth**（统一托管 Swarm 元信息、成员列表、Profile、`HEAD`
指针与 UnixFS 块存储），**不依赖外部 Variables 服务**：

1. **直接通过稳定 HTTPS URL 接入**：
   - 运维者在 `tuanzi`（或同类常在线设备）启动 Hub，并通过 Cloudflare Tunnel /
     Tailscale / 反向代理绑定一个稳定域名（例如
     `https://hub.example.com`；仅本机调试允许 `http://127.0.0.1:<port>`）；
   - 客户端接入 Swarm 时，在本地配置中记录该 Swarm 的 **Hub URL** 与
     **信任锚点（`swarmId` + `owner` Ed25519 公钥）**；
   - 后续迁移或更换承载机器时，运维者**直接通过 DNS 解析或 Cloudflare
     Tunnel 路由切换后端主机**，客户端无需修改配置、无需变更 Swarm 身份即可无缝切换。
2. **DNS 切换下的身份校验（防连错或劫持）**：
   - 客户端连接 Hub 后调用 `GET /v1/info`，获取 `seq`、`headCid`、当前宿主公钥
     `hubPublicKey` 以及**当前 Hub 对 `(swarmId, seq, headCid, signedAt)`
     的实时背书签名 `headSignature`**；
   - 客户端通过 `POST /v1/blocks/get` 拉取 `headCid` → `snapshotCid` →
     `authorityCid`（本地缓存，仅在 `authorityCid` 变化时重拉），用本地信任锚点
     `owner` 公钥校验 `HubAuthority` 签名，确认 `hubPublicKey` 等于 `owner`
     或属于 `authorizedHubKeys` 集合，再校验 `headSignature` 有效；
   - **好处**：通过 DNS 切换到另一台已授权且已同步的骨干机器时，**无需改动
     `headCid`、也无需拷贝旧机器私钥**，新 Hub 直接用自己的密钥在 `/v1/info`
     中为同一个 `headCid` 背书即可，即使旧 Hub 已被吊销也不受影响。
3. **与 Variable Service 二级发现的演进边界**：
   - Variable
     Service 本质上是面向“不想自行维护域名”或“需要自动故障切主”场景的**二级动态发现层（类似动态域名）**，**不作为本 MVP 的必选依赖**；
   - 后续在 `backbone-hub-failover`（Idea
     `2026120604142a25`）中，如需动态指针发现，只需在客户端解析入口前增加一层“通过 Variable
     Service 解析最新 Hub URL”的可选解析器即可，Hub HTTP 协议本身零破坏变更。

---

### 问题 2：中心化 Hub 的 HTTP/HTTPS 接口定义方式

#### 设计原则

- **单端口、统一 `/v1/*` 标准 HTTP/HTTPS**：所有控制面与数据面接口统一挂载在
  `/v1/*` 前缀下，采用统一 RPC 风格（3 个纯读 `GET` + 9 个动作
  `POST`，参数统一放 JSON/CAR 请求体，避免在 URL 路径中编码公钥或混用
  `PUT`/`DELETE`），天然兼容 Cloudflare Tunnel、Tailscale
  Serve/Funnel 与常见反向代理。
- **MVP 极简载荷与统一请求头鉴权**：所有 HTTP 请求均由统一
  `Authorization: IPAB-Ed25519` 请求头完成身份认证与请求体完整性签名（覆盖
  `METHOD + PATH_AND_QUERY + swarmId + ts + nonce + bodySha256`），HTTP 请求体不再重复嵌套签名或冗余元字段；仅需要存入 IPFS 并跨节点独立验真的持久化对象（`HubAuthority`、`MemberProfile`）保留对象级签名。
- **对称批量块层（CARv1）+ 路径级 Mutation**：块层收敛为对称的
  `blocks/has`、`blocks/get`、`blocks/put`（单块即 1-CID 批次）；文件系统写侧通过
  `POST /v1/fs/mutate` 复用 `apps/cli/src/swarm-fs-core.ts` 既有的
  `applyUnixfsMutations` 在 Hub 端串行合并并推进 `HEAD`。面向纯浏览器 Web
  UI 的聚合 FS 读／检索接口（`fs/ls`、`fs/stat`、`fs/search`
  等）拆分至独立后续 Idea `hub-fs-api`（`2026120607228415`）。

#### 统一状态根模型：版本包络 + 有界历史窗口 + 活状态同库分治（均入 IPFS）

Swarm 的所有持久权威状态统一存入同一 IPFS 块存储（DAG-CBOR /
UnixFS），采用两层结构：

```text
headCid (DAG-CBOR v1, 纯不可变版本包络 —— 不含 hubPublicKey 或 Hub 签名)
├── current  ──▶ snapshotCid (DAG-CBOR v1, 当前快照，内部不含任何历史 Link)
│                ├── seq
│                ├── fsRootCid      ──▶ v7 UnixFS 用户文件系统树（ls / read / publish / rm 操作区）
│                ├── authorityCid   ──▶ Owner 签名的 HubAuthority（authorizedHubKeys + authorityEpoch）
│                ├── membershipCid  ──▶ 当前已批准成员表（DAG-CBOR: publicKey -> permissions，由授权 Hub 维护）
│                └── profilesCid    ──▶ ProfilesMap（DAG-CBOR: publicKey -> profileCid）
│                                       └── profileCid ──▶ 成员自签名的 MemberProfile（name / description / seq / sig）
└── history  ──▶ [snapshotCid(seq-1), ..., snapshotCid(seq-K)]（原生 IPLD Link 有界列表，默认最近 30 个版本）
```

- **不可变数据与当前宿主身份解耦**：`headCid` 与 `snapshotCid` 内部**不嵌入
  `hubPublicKey` 或 Hub 签名**，当前 Hub 仅在 `GET /v1/info` 中实时签发
  `headSignature`；切 Hub 零数据重写。
- **文件系统纯净**：`fsRootCid` 与 `authorityCid` / `membershipCid` /
  `profilesCid` 平行挂载，用户日常 `ls` / `read` / `publish`
  完全看不到内部治理、Profile 或历史对象。
- **有界历史窗口 + 自动剪枝**：单个 `snapshotCid`
  不含历史链式 Link；每次推进时新 `headCid` 令
  `current = newSnapshotCid`，`history = [oldCurrent, ...oldHistory].slice(0, maxHistory - 1)`（默认窗口共 30 个版本，可配置）。滑出窗口的旧快照自动脱离闭包，GC 可回收其独占块；窗口内未改动的块自动去重共享。
- **未审批申请不污染 DAG**：尚未审批的加入申请仅存 Hub 本地有界队列（带 IP 限流、64 条上限与 7 天 TTL），审批通过后再写入
  `membershipCid`。

#### 信任委托模型、成员管理与防 DoS 机制

1. **1 层密码学委托：`Owner → Hub 授权密钥`（彻底消灭日常 `epoch`）**：
   - Owner 持有不可变根公钥 `owner`，仅在初始化或新增／吊销 Hub 节点时签发
     `HubAuthority`（DAG-CBOR，存为 `authorityCid`）：
     `{ v: 1, swarmId, owner, authorityEpoch, authorizedHubKeys: string[], updatedAt, signature }`。
   - `authorityEpoch`
     **仅用于吊销或轮换 Hub 节点**；日常 99% 的文件读写、成员审批、移除成员、修改 Profile
     **完全不需要 `epoch`**。
   - **显式信任边界**：本委托模型信任受 Owner 授权的自托管 Hub（如
     `tuanzi`）不会在未经 Owner 请求时擅自篡改成员表；若怀疑某台 Hub 泄露，Owner 签发
     `authorityEpoch + 1` 的新 `HubAuthority` 移出该公钥即可彻底吊销其签发权。
2. **Owner 成员管理（Request 级 + Member 级）与成员 Profile 解耦**：
   - 非成员通过 `POST /v1/membership/requests/create` 提交加入申请；Owner 通过
     `GET /v1/membership/requests` 查看，并用
     `POST /v1/membership/requests/review` 统一批准或驳回；
   - Owner 也可直接通过 `GET /v1/membership/members` 查看成员列表、用
     `POST /v1/membership/members/mutate`
     统一添加／改权／移除成员（移除后立即拒绝读写，且不影响其他在线成员）；
   - 成员通过审批后，随时可通过 `POST /v1/profile/update`（CLI 复用
     `ipab swarm profile --name <新名字>`）自助更新自签名 `MemberProfile`（`seq`
     严格递增），写入 IPFS `profilesCid`，**无需重新申请、无需 Owner 介入、不动
     `fsRootCid`**。
3. **针对 `POST /v1/membership/requests/create`
   的四层防 DoS 保护**（唯一对非成员开放的入口）：
   - **按 IP 限流**：默认每 IP 每 10 分钟最多 5 次（超限 `429 RATE_LIMITED` +
     `Retry-After`）；默认取真实 socket IP，**仅显式开启
     `--trust-proxy`（如 Cloudflare Tunnel）时才采信 `CF-Connecting-IP` /
     `X-Forwarded-For`**；
   - **全局队列硬上限 +
     TTL 过期**：默认最多保留 64 条待审申请、7 天自动过期，满额返回
     `429 REQUEST_QUEUE_FULL`；
   - **请求体硬上限 + 同公钥幂等覆盖**：单请求 ≤ `4 KiB`（`name` ≤
     64 字符、`note` ≤ 256 字符），同一 `publicKey`
     重复提交覆盖原槽位、不占新配额；
   - **可选邀请码（`joinCode`）与开关**：支持配置可轮换 `joinCode`（不匹配返回
     `403 INVALID_JOIN_CODE`），也支持 Owner 随时关闭在线申请入口。

#### 端点一览（MVP 共 12 个端点：3 个纯读 `GET` + 9 个统一动作 `POST`）

| 域         | 方法与路径                            | 用途                                                                          | 鉴权                       |
| ---------- | ------------------------------------- | ----------------------------------------------------------------------------- | -------------------------- |
| 元信息     | `GET /v1/info`                        | Swarm 身份、当前 `seq`/`headCid`、宿主实时背书签名 `headSignature` 与批次限制 | 成员（`read`）             |
| 节点授权   | `POST /v1/authority/update`           | Owner 更新 `HubAuthority`（仅增删／吊销 Hub 节点时升 `authorityEpoch`）       | Owner                      |
| Request 级 | `POST /v1/membership/requests/create` | 非成员提交加入申请（受防 DoS 保护，仅存本地队列）                             | 申请人自签名（非成员可调） |
| Request 级 | `GET /v1/membership/requests`         | Owner 查看待审批加入申请列表                                                  | Owner                      |
| Request 级 | `POST /v1/membership/requests/review` | Owner 统一批准或驳回一条加入申请                                              | Owner                      |
| Member 级  | `GET /v1/membership/members`          | 查看已批准成员列表及最新 Profile 摘要                                         | 成员（`read`）             |
| Member 级  | `POST /v1/membership/members/mutate`  | Owner 统一添加／改权或移除成员                                                | Owner                      |
| Profile    | `POST /v1/profile/update`             | 成员更新自己的自签名 `MemberProfile`                                          | 成员（仅改本人）           |
| 块层       | `POST /v1/blocks/has`                 | 批量探测 Hub 已持有的 CID（上传前去重）                                       | 成员（`write`）            |
| 块层       | `POST /v1/blocks/get`                 | 批量按需拉取缺失块（CARv1 流式响应）                                          | 成员（`read`）             |
| 块层       | `POST /v1/blocks/put`                 | 批量幂等上传缺失块（CARv1 请求体）                                            | 成员（`write`）            |
| 文件系统   | `POST /v1/fs/mutate`                  | 路径级乐观锁与无冲突自动合并                                                  | 成员（`write`）            |

#### 全量接口最简请求／响应契约

> 统一约定：
>
> - 未特别说明时请求与响应均为 `application/json`；
> - 所有端点均由 `Authorization: IPAB-Ed25519`
>   请求头完成身份与请求体签名鉴权，请求体不重复携带鉴权元字段；
> - 凡是在 `headCid -> snapshotCid`
>   DAG 中已存在且可自校验的内部指针（`snapshotCid`、`fsRootCid`、`authorityCid`、`membershipCid`、`profilesCid`、`history`），**不在 HTTP
>   JSON 响应中重复平铺展开**；
> - **所有推进 Swarm 状态的 5 个 `POST`
>   接口统一返回相同的最简 2 字段回执：`{ "seq", "headCid" }`**。

1. **`GET /v1/info`**
   - Response `200`：
     ```json
     {
       "swarmId": "<swarm-id>",
       "name": "team-workspace",
       "owner": "<owner-ed25519-public-key>",
       "seq": 42,
       "headCid": "<head-dag-cbor-cid>",
       "hubPublicKey": "<current-hub-ed25519-public-key>",
       "signedAt": "2026-12-06T08:35:00.000Z",
       "headSignature": "<current-hub-sig-over-swarmId-seq-headCid-signedAt>",
       "limits": {
         "maxBlockBytes": 2097152,
         "maxBatchCids": 128,
         "maxBatchBytes": 16777216,
         "maxMutationOps": 64
       }
     }
     ```
   - 说明：`hubPublicKey` / `signedAt` / `headSignature` 仅表达**当前宿主 Hub 对
     `headCid`
     的实时背书**；`fsRootCid`、`authorityCid`、`membershipCid`、`profilesCid`
     与 `history` 均在 `headCid -> snapshotCid`
     块中按需拉取并自校验，不在此处重复返回。

2. **`POST /v1/authority/update`**（Owner）
   - Request：Owner 签名的
     `HubAuthority`（`{ v: 1, swarmId, owner, authorityEpoch, authorizedHubKeys, updatedAt, signature }`，要求
     `authorityEpoch === current + 1`）
   - Response `200`：`{ "seq": 43, "headCid": "..." }`

3. **`POST /v1/membership/requests/create`**（非成员自签名头，Body ≤ 4 KiB）
   - Request：`{ "name": "Alice", "note"?: "MacBook Pro", "joinCode"?: "..." }`
   - Response
     `202`：`{ "requestId": "<id>", "expiresAt": "2026-12-13T08:35:00.000Z" }`
   - 说明：申请人公钥取自已验签的 `Authorization` 请求头；已是成员返回
     `409 ALREADY_MEMBER`。

4. **`GET /v1/membership/requests`**（Owner）
   - Response `200`：
     ```json
     {
       "requests": [
         {
           "requestId": "<id>",
           "publicKey": "<applicant-pubkey>",
           "name": "Alice",
           "note": "MacBook Pro",
           "createdAt": "2026-12-06T08:35:00.000Z",
           "expiresAt": "2026-12-13T08:35:00.000Z"
         }
       ]
     }
     ```

5. **`POST /v1/membership/requests/review`**（Owner）
   - Request：`{ "requestId": "<id>", "decision": "approve" | "reject", "permissions"?: ["read", "write"] }`（`approve`
     时 `permissions` 默认 `["read", "write"]`）
   - Response `200`：
     - 批准：`{ "seq": 43, "headCid": "..." }`
     - 驳回：`{ "ok": true }`

6. **`GET /v1/membership/members`**（成员 `read`）
   - Response `200`：
     ```json
     {
       "members": [
         {
           "publicKey": "<member-pubkey>",
           "permissions": ["read", "write"],
           "profile": { "name": "Alice", "description": "Design" }
         }
       ]
     }
     ```
   - 说明：便捷聚合视图；需要强密码学核验时，客户端可由 `headCid -> snapshotCid`
     读取原始 `membershipCid` 与 `profilesCid` 块。

7. **`POST /v1/membership/members/mutate`**（Owner）
   - Request：`{ "op": "set", "publicKey": "<pubkey>", "permissions": ["read", "write"] }`
     或 `{ "op": "remove", "publicKey": "<pubkey>" }`
   - Response `200`：`{ "seq": 44, "headCid": "..." }`

8. **`POST /v1/profile/update`**（成员，仅改本人）
   - Request：成员自签名的
     `MemberProfile`（`{ v: 1, swarmId, publicKey, seq, name, description?, updatedAt, signature }`，要求
     `publicKey === 请求头 key` 且 `seq > currentSeq`）
   - Response `200`：`{ "seq": 45, "headCid": "..." }`

9. **`POST /v1/blocks/has`**（成员 `write`）
   - Request：`{ "cids": ["bafy...", "bafk..."] }`（≤ `limits.maxBatchCids`）
   - Response `200`：`{ "present": ["bafy..."], "missing": ["bafk..."] }`

10. **`POST /v1/blocks/get`**（成员 `read`）
    - Request：`{ "cids": ["bafy...", "bafk..."] }`（≤
      `limits.maxBatchCids`；客户端先剔除本地缓存已有的 CID）
    - Response
      `200`：`Content-Type: application/vnd.ipld.car; version=1`，流式写出 Hub 持有的请求块，总字节上限
      `limits.maxBatchBytes`（默认
      `16 MiB`），达上限时在完整块边界停止；客户端逐块执行
      `verifyBlock(cid, bytes)`
      校验后写入本地缓存，并对比请求列表决定是否继续分批拉取或报缺块。

11. **`POST /v1/blocks/put`**（成员 `write`）
    - Request：`Content-Type: application/vnd.ipld.car; version=1`，总字节 ≤
      `limits.maxBatchBytes`（`16 MiB`）、块数 ≤
      `limits.maxBatchCids`（`128`）、单块 ≤
      `limits.maxBlockBytes`（`2 MiB`）；Hub 逐块校验 SHA-256 并幂等落盘。
    - Response `200`：`{ "stored": 10, "alreadyPresent": 2 }`

12. **`POST /v1/fs/mutate`**（成员 `write`，单 Swarm 串行事务队列）
    - Request：
      ```json
      {
        "idempotencyKey": "<uuid>",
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
        ]
      }
      ```
    - Hub 处理流程：
      1. 幂等查重（`idempotencyKey` 已成功提交则直接返回原
         `{ seq, headCid }`）；校验 `ops` 数量（≤
         `limits.maxMutationOps`）及各路径合法性（`normalizeSwarmFsPath` /
         `assertWritableSwarmFsPath`）；
      2. 校验所有 `set` 引用的 `targetCid`
         及其完整 DAG 闭包已在 Hub 本地完整存在；缺失则返回
         `422 MISSING_BLOCKS`（`details.missingCids`）；
      3. 读取当前 `fsRootCid`，逐条校验
         `resolveSnapshotName(currentFsRoot, op.path) === op.expectedCid`（`null`
         表示要求路径当前不存在）；
      4. 任一条不匹配则整批原子拒绝，返回 `409 PATH_CONFLICT`：
         ```json
         {
           "error": {
             "code": "PATH_CONFLICT",
             "message": "One or more target paths changed since expectedCid.",
             "details": {
               "seq": 42,
               "headCid": "<latest-head-cid>",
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
      5. 全部匹配则调用既有 `applyUnixfsMutations` 生成新 `fsRootCid`，保持
         `authorityCid`、`membershipCid`、`profilesCid` 不变，构建新
         `snapshotCid` 与新 `headCid`（`history` 滑动裁剪至最多 `maxHistory - 1`
         条）写入 IPFS 并原子推进 `HEAD`。
    - Response `200`：`{ "seq": 43, "headCid": "..." }`

#### 统一错误格式与版本演进规范

- **统一错误体**：所有 `4xx`/`5xx` 均返回
  `{ "error": { "code": "<STABLE_CODE>", "message": "<human-readable>", "details"?: { ... } } }`。
- **完整错误码表**：
  - `400`：`INVALID_REQUEST`、`BLOCK_HASH_MISMATCH`
  - `401`：`UNAUTHORIZED`（签名无效、过期或 nonce 重放）
  - `403`：`FORBIDDEN`、`MEMBER_EXCLUDED`、`INVALID_JOIN_CODE`
  - `404`：`NOT_FOUND`、`REQUEST_NOT_FOUND`
  - `409`：`PATH_CONFLICT`、`ALREADY_MEMBER`、`INVALID_AUTHORITY_EPOCH`、`INVALID_PROFILE_SEQ`
  - `413`：`PAYLOAD_TOO_LARGE`、`BLOCK_TOO_LARGE`
  - `422`：`MISSING_BLOCKS`
  - `429`：`RATE_LIMITED`（附 `Retry-After`）、`REQUEST_QUEUE_FULL`
  - `503`：`HUB_UNAVAILABLE`
- **版本演进**：URL 前缀 `/v1/` 控制大版本不兼容变更；IPFS 持久化对象内带
  `v: 1`；后续扩展能力（如 `hub-fs-api`）再按需在 `/v1/info` 增设可选字段。

---

### 问题 3：对现有 Client 的用户可见影响

以下仅列出**用户层真实可见的变化**（日常 `read` / `cat` / `ls` / `publish` /
`rm` / `status` 等命令用法不变、仅底层实现切换的部分不在此赘述）：

1. **普通用户的 Swarm 加入与管理大幅简化**
   - **在线一键申请接入**：普通用户执行
     `ipab swarm join <hub-url> --owner <owner-pubkey> [--name <name>] [--code <join-code>] [--alias <name>]`
     直接向 Hub 提交加入申请（或由 Owner 预先放行后执行
     `ipab swarm connect`），Owner 在线审批通过后即可直接读写，无需线下拷贝公钥或传递申请文件；
   - **移除大量前置概念与手工步骤**：不再需要 `swarm request`
     导出申请文件、不再需要审批信封解密、不再需要维护个人 P2P
     multiaddr 地址列表，也不再需要理解 `PeerID`、`Pivot` 角色、`Variables`
     服务或 `Tailscale` 组网；成员后续改展示名直接复用
     `ipab swarm profile --name <新名字>`（通过 `POST /v1/profile/update`
     更新到 IPFS 独立 `profilesCid`，无需重新申请）；
   - **日常 Swarm 管理只剩三件事**：加入／接入与移除连接（`swarm join` /
     `swarm connect` / `swarm remove`）、查看与切换别名（`swarm list` /
     `--swarm <alias>`）、日常读写发布。
2. **首次安装与运行环境更轻量**
   - 普通客户端不再下载或启动 Kubo，不监听入站端口，Windows 下不再弹出防火墙放行提示。
3. **新增命令**
   - **客户端接入**：`ipab swarm join <hub-url> --owner <owner-pubkey> [...]`、`ipab swarm connect <hub-url> --owner <owner-pubkey> [--alias <name>]`；
   - **Owner／Hub 运维**：`ipab hub init`、`ipab hub serve`、`ipab hub request list/review`、`ipab hub member list/add/remove`、`ipab hub authority update`（均支持在 Hub 本机或由 Owner 从自己电脑远程调用；Owner 只需证明身份即可一键审批或增删成员，Hub 无需存放 Owner 私钥）。
4. **冲突与错误提示**
   - 并发写入不同路径不再报全局 `HEAD CAS`
     冲突失败；仅修改同一路径时报错，并直接列出具体冲突路径及线上最新 `headCid`
     / `actualCid`；
   - 网络或权限异常时不再出现 `0 peers` / `Bitswap timeout` /
     `No authorized Pivot` 等 P2P 报错，改为直接提示当前 Hub
     URL 不可达、成员未授权或 HTTP 状态错误。
5. **MVP 功能边界提示**
   - Hub 模式下服务端全文搜索（`search`）暂不在本 MVP 提供，留待独立 Idea
     `hub-fs-api`（`2026120607228415`）补齐。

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

#### 端点一览（MVP 共 5 个端点）

| 类别 | 方法与路径 | 用途 | 鉴权 |
| ---- | ---------- | ---- | ---- |
| 发现与元信息 | `GET /v1/info` | 返回 Swarm 身份、`owner` 签名授权、当前 `head`（`seq`/`rootCid`）、能力与大小限制 | 成员签名 |
| 缺失块探测 | `POST /v1/blocks/has` | 批量查询 Hub 是否已持有指定 CID 列表，用于上传前去重 | 成员签名 |
| 批量块读取 | `POST /v1/blocks/get` | 按客户端指定的缺失 CID 列表批量拉取块，流式返回 CARv1（`application/vnd.ipld.car; version=1`） | 成员签名 |
| 批量块上传 | `POST /v1/blocks/put` | 以 CARv1（`application/vnd.ipld.car; version=1`）幂等批量上传缺失块，Hub 逐块校验 SHA-256 并落盘 | 成员签名 |
| 路径级写入提交 | `POST /v1/mutations` | 提交带成员签名的单路径／多路径原子变更，由 Hub 校验 `expectedCid`、自动合并并原子推进本地 `HEAD` | 成员签名 + 写权限 |

> 注：所有端点均通过统一请求头携带成员 Ed25519 短时签名（详见 [Supplemental.md](./Supplemental.md) 补充问题 4），保护私有 Swarm 内容不被公网匿名访问。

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

| 维度 | 改造前（全员 P2P + 本地 Kubo） | 改造后（Hub 模式普通客户端） | 用户可见变化 |
| ---- | ------------------------------ | ---------------------------- | ------------ |
| **安装与首次接入** | 首次连接远端 Swarm 时下载并解压 Kubo；Windows 弹防火墙放行提示；需配置 Variables 与 Pivot | **完全不下载、不启动 Kubo**，不监听任何入站端口，无防火墙弹窗；**零外部 Variables 依赖**，配一个 Hub HTTPS URL 即可接入 | 接入门槛大幅降低，像配置 Git remote 一样直接连自托管 URL |
| **日常 CLI 读写命令** | `read` / `cat` / `ls` / `publish` / `rm` / `status` 等经由本地 Daemon + Kubo Bitswap | **命令名与主要参数完全保持不变**，底层自动走 Hub `/v1/blocks/*` 批量 CAR 读写与 `/v1/mutations` 提交（服务端全文搜索与聚合 FS 接口留待 `hub-fs-api` Idea） | 现有脚本、Skills 与使用习惯无缝延续 |
| **新增运维／接入命令** | 需理解 `swarm profile --pivot`、`swarm replicate`、`swarm pivot grant` | 新增面向 Hub 的命令：`ipab hub init`、`ipab hub serve`、`ipab hub member add/remove/list` 以及客户端接入命令（如 `ipab swarm connect <hub-url>`）；普通用户无需接触 Pivot 或 Variables 概念 | 普通用户心智极简；运维操作收口在 Hub 一侧 |
| **并发写入体验** | 并发改不同路径也会触发全局 `HEAD CAS` 冲突重试或失败 | 不同路径由 Hub 自动合并；仅改同一路径时报错并列出具体冲突路径及线上最新 CID | 多设备／多 Agent 并发写入更顺畅，冲突提示更精准 |
| **后台进程与磁盘占用** | 每个远端 Swarm 维护独立 Kubo repo 与常驻 Kubo 进程 | 普通 Hub 客户端不拉起 Kubo 子进程、不创建 Kubo repo；仅保留轻量 `SharedContent` 本地块缓存与元信息缓存 | 内存与磁盘占用明显下降，冷启动更快 |
| **离线与错误提示** | 断网或对端离线时常见 `0 peers` / `Bitswap timeout` / `No authorized Pivot` | 已缓存块仍可本地离线只读；未缓存块或写操作明确提示当前 Hub URL 不可达或认证失败 | 排障信息直白可读（标准 HTTP 状态与 Hub 地址） |
| **Web UI（Daemon UI）** | 依赖 `ipab daemon ui` 启动本地 Daemon 与 Kubo | `ipab daemon ui` 对 Hub Swarm 无需拉起 Kubo 即可直接预览内容；标准 HTTPS Trustless Gateway 也为后续纯浏览器 Web App 直连打通协议 | 本地 UI 启动更轻快，并为纯前端接入铺路 |

> 补充说明：经代码库核查，当前仓库尚未包含独立的 `apps/web-app` 应用（现有界面入口为 `apps/cli` 提供的 `ipab daemon ui` 回环页面），因此本 MVP 的客户端可见影响主要体现在 `ipab` CLI、Daemon UI、本地状态目录及 `skills/ipab` 使用指引中。



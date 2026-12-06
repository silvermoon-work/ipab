# 核心设计：Swarm 单中心自托管 Hub 与去 Kubo 客户端（MVP）

本文档聚焦回答 `research-scope` 中标记为「用户关注」的 3 个核心问题；其余补充工程调研见同目录 [Supplemental.md](./Supplemental.md)。

---

## 用户关注的问题（调研结果）

### 问题 1：中心化 Hub 服务的发现机制

#### 现状调研

- 在当前实现（`apps/cli/src/swarm.ts`）中，Swarm 的权威元信息存放在 Variables 服务的 Config Variable（`Organization`，目前为 `v: 1 | 2 | 3`），字段包含 `scopeId`、`owner`、`name`、`description`、`headId`、`epoch`、`bootstrap`、`members`。
- 每个成员在 `members` 中有 `publicKey`、`role`（`ordinary | pivot`）、`peerId`、`profileId`、`approvalId` 等字段；动态地址放在成员各自的 `Profile` Variable（`addresses`、`pivot`）中。
- `HEAD` 通过独立 Variable ID（`config.headId`）承载，并通过 `ScopeClient`（`packages/bundle/src/pointer/scope.ts`）进行带 `ifCid` 的原子 CAS 读写。

#### 设计方案：Config 绑定不可变 `hubId` + 独立 Hub Pointer Variable

不将 Hub 的 HTTPS URL 写死在 Swarm URL 中，也不依赖成员 Profile 的多地址列表，而是**复用 `headId` 的同构模式**，增加一个独立的 **Hub Pointer Variable**：

1. **Swarm Config 扩展（向后兼容）**：
   - 在 `Organization`（`v: 3` 允许可选扩展字段，或仅在启用 Hub 时写入）中增加可选字段 `hubId?: string`（指向同一 `scopeId` 下的一个 Variable ID，由 Owner 创建）。
   - 不存在 `hubId` 的既有 Swarm 保持原有行为；存在 `hubId` 时，普通客户端将其识别为“支持 Hub 接入的 Swarm”。
2. **Hub Pointer Variable 数据结构（`v: 1`）**：
   ```json
   {
     "v": 1,
     "url": "https://hub.example.com",
     "hubPublicKey": "<ed25519-public-key>",
     "protocolVersion": 1,
     "updatedAt": "2026-12-06T04:00:00.000Z"
   }
   ```
   - `url`：规范化的 `https://`（仅本机测试允许 `http://127.0.0.1` / `localhost`）基础地址，不含尾斜杠与查询串，且禁止携带 userinfo 凭据。
   - `hubPublicKey`：当前中心 Hub 的身份公钥，必须对应 Swarm `owner` 或拥有 HEAD 写权限的已批准 `pivot` 成员；客户端可据此校验 `/v1/info` 的 Hub 身份，防止误连或 DNS/隧道配置错误。
   - `updatedAt`：毫秒级 UTC 时间戳。
3. **客户端发现与刷新流程**：
   - **冷启动／首次连接**：客户端从 Variables 读取 Swarm Config（拿到 `hubId` 与 `headId`）→ 读取 `hubId` Variable → 获得当前中心 Hub 的 `url` 与 `hubPublicKey`，缓存到本地状态目录。
   - **热路径**：日常读写直接使用缓存的 `url` 与 `hubPublicKey`，避免每次操作都多一次 Variables 查询；定期（如每 5 分钟）或在遇到网络失败、`410 Gone`、`503`、`HUB_MOVED` 错误时自动重读 `hubId` Variable 刷新目标地址。
   - **显式覆盖（诊断／本地调试）**：允许通过 `--hub-url` 或环境变量 `IPAB_HUB_URL` 做临时覆盖，但默认始终以 `hubId` Variable 为准。
4. **为后续 `backbone-hub-failover` 预留的无缝切中心能力**：
   - 未来无论采用“Owner 手动切主”还是“基于 Variables CAS 租约的自动切主”，**只需要对 `hubId` Variable 做一次原子 CAS 更新**，替换新的 `url` 与 `hubPublicKey`（以及后续可扩展的 `lease` 字段）；
   - **完全不需要改动 Swarm Config、不需要轮换 `epoch`、不需要重发成员证书、也不需要修改任何客户端的 Swarm URL**。

---

### 问题 2：中心化 Hub 的 HTTP/HTTPS 接口定义方式

#### 设计原则

- **单端口标准 HTTP/HTTPS**：所有接口挂载在同一个 HTTP origin 下，天然兼容 Cloudflare Tunnel、Tailscale Serve/Funnel 与标准反向代理，不依赖非标端口或 libp2p 协议。
- **读走标准 Trustless Gateway、写走 `/v1/` 结构化 API**：客户端读取数据块时与标准 IPFS Trustless Gateway 语义对齐，并在本地强制校验 CID SHA-256（与 `@ipab/ipfs-store` 的 `verifyBlock` 保持一致），不信任传输层。
- **路径级乐观锁 Mutation 取代客户端整树重算**：复用现有 `apps/cli/src/swarm-fs-core.ts` 中已有的 `applyUnixfsMutations` 路径操作抽象，将合并动作收敛到中心 Hub 串行执行。

#### 端点一览

| 类别 | 方法与路径 | 用途 | 鉴权 |
| ---- | ---------- | ---- | ---- |
| 发现与健康 | `GET /v1/info` | 返回 Hub 身份、协议版本、当前 `headCid`/`rootCid`、能力与限制 | 成员签名 |
| Trustless 读（单块） | `GET /ipfs/{cid}?format=raw` | 按需拉取单个原始块（`application/vnd.ipld.raw`），客户端本地校验 CID | 成员签名 |
| Trustless 读（CAR） | `GET /ipfs/{cid}?format=car&dag-scope=...` | 按需以 CAR 流式拉取子树／文件，减少多块 RTT（MVP 可先支持 `block`/`entity`/`all`） | 成员签名 |
| 缺失块探测 | `POST /v1/blocks/has` | 批量查询 Hub 是否已持有指定 CID 列表，避免重复上传 | 成员签名 |
| 原始块上传 | `PUT /v1/blocks/{cid}` | 幂等上传单个原始块（`application/vnd.ipld.raw`，≤ 2 MiB），Hub 校验 SHA-256 | 成员签名 |
| 路径级写入提交 | `POST /v1/mutations` | 提交带成员签名的单路径／多路径原子变更，由 Hub 校验 `expectedCid`、自动合并并推进 `HEAD` | 成员签名 + 写权限 |
| 搜索 | `GET /v1/search` | 复用现有 `pivot-rpc.ts` 的搜索参数与返回契约（`q`/`prefix`/`kind`/`schemaCid`/`limit`/`offset`） | 成员签名 |

> 注：所有端点均通过统一请求头携带成员 Ed25519 短时签名（详见 [Supplemental.md](./Supplemental.md) 补充问题 4），保护私有 Swarm 内容不被公网匿名访问。

#### 核心接口数据结构

1. **`GET /v1/info`**
   ```json
   {
     "v": 1,
     "swarm": "https://vars.example/v1/<scopeId>/<configId>",
     "scopeId": "<scopeId>",
     "headId": "<headId>",
     "epoch": 3,
     "hubPublicKey": "<ed25519-public-key>",
     "headCid": "<current-head-variable-cid>",
     "rootCid": "<current-v7-root-cid>",
     "limits": {
       "maxBlockBytes": 2097152,
       "maxBlocksHasBatch": 512,
       "maxMutationOps": 64
     },
     "capabilities": ["trustless-raw", "trustless-car", "mutations-v1", "search-v1"]
   }
   ```

2. **`POST /v1/blocks/has`**
   - Request：`{ "cids": ["bafy...", "bafk..."] }`（单批上限 `maxBlocksHasBatch`）
   - Response：`200` `{ "present": ["bafy..."], "missing": ["bafk..."] }`

3. **`PUT /v1/blocks/{cid}`**
   - Headers：`Content-Type: application/vnd.ipld.raw`
   - Body：原始块字节（≤ `2 MiB`，与 `@ipab/ipfs-store` 默认 `blockBytes` 对齐）
   - 行为：Hub 计算 SHA-256 验证与路径 `{cid}` 匹配后落入块存储（幂等，已存在直接返回 `200`）；哈希不匹配返回 `400 BLOCK_HASH_MISMATCH`，超限返回 `413 BLOCK_TOO_LARGE`。

4. **`POST /v1/mutations`**（核心写入与无冲突自动合并）
   - Request：
     ```json
     {
       "v": 1,
       "scopeId": "<scopeId>",
       "headId": "<headId>",
       "epoch": 3,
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
   - Hub 处理流程（单 Swarm 串行队列执行）：
     1. 校验请求结构、时间戳窗口、nonce 防重放、`epoch` 与 `member` 当前仍在 Swarm 批准列表内、以及成员对规范化请求体的 Ed25519 签名；
     2. 校验 `ops` 中每个 `path` 符合既有 `normalizeSwarmFsPath` / `assertWritableSwarmFsPath` 规则；
     3. 校验所有 `set` 操作引用的 `targetCid` 及其完整 DAG 闭包已在 Hub 本地完整存在；若缺失，返回 `422 MISSING_BLOCKS`（附带缺失 CID 列表，客户端补传后重试）；
     4. 读取当前最新 `HEAD` 对应的 v7 UnixFS Root，逐条校验 `resolveSnapshotName(currentRoot, op.path) === op.expectedCid`（`null` 表示要求目标路径当前不存在）；
     5. 若存在任意一条不匹配，整批原子拒绝，返回 `409 Conflict`：
        ```json
        {
          "error": {
            "code": "PATH_CONFLICT",
            "message": "One or more target paths changed since expectedCid.",
            "details": {
              "headCid": "<latest-head-cid>",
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
     6. 若全部匹配，直接调用既有 `applyUnixfsMutations` 生成 `newRootCid`，在 Hub 持久 Pin 新根树，再由 Hub 用自身 HEAD 写入权限向 Variables 执行 `ifCid` CAS 提交（若偶发外部 CAS 竞争则有限次重读并重算合并）；
     7. 成功后返回 `200 OK`：
        ```json
        {
          "headCid": "<new-head-cid>",
          "rootCid": "<new-root-cid>",
          "previousHeadCid": "<prev-head-cid>",
          "idempotencyKey": "<uuid>",
          "appliedOps": 2
        }
        ```

#### 统一错误格式与版本演进规范

- **统一错误体**：所有 `4xx`/`5xx` 均返回 `{ "error": { "code": "<STABLE_CODE>", "message": "<human-readable>", "details"?: { ... } } }`。
- **核心错误码**：`UNAUTHORIZED`（401）、`FORBIDDEN` / `MEMBER_EXCLUDED`（403）、`BLOCK_NOT_FOUND`（404）、`PATH_CONFLICT`（409）、`HUB_MOVED`（410，触发客户端重查 `hubId`）、`BLOCK_TOO_LARGE`（413）、`MISSING_BLOCKS`（422）、`RATE_LIMITED`（429）、`HUB_UNAVAILABLE`（503）。
- **版本演进**：URL 前缀 `/v1/` 控制大版本不兼容变更；请求/响应体带 `v: 1`；增量能力通过 `/v1/info` 的 `capabilities` 数组协商，客户端按能力降级或提示升级。

---

### 问题 3：对现有 Client 的用户可见影响

| 维度 | 改造前（全员 P2P + 本地 Kubo） | 改造后（Hub 模式普通客户端） | 用户可见变化 |
| ---- | ------------------------------ | ---------------------------- | ------------ |
| **安装与首次启动** | 首次连接远端 Swarm 时自动下载并解压 Kubo 二进制；Windows 弹出防火墙入站放行提示 | **完全不下载、不启动 Kubo**，不监听公网/局域网端口，无防火墙弹窗 | 安装更轻、零防火墙打扰、无需装 Tailscale |
| **日常 CLI 读写命令** | `read` / `cat` / `ls` / `publish` / `rm` / `search` / `status` 等经由本地 Daemon + Kubo Bitswap | **命令名与主要参数完全保持不变**，底层自动走 Hub HTTPS 读写 | 现有脚本、Skills 与使用习惯无缝延续 |
| **新增运维／诊断命令** | 需理解 `swarm profile --pivot`、`swarm replicate`、`swarm pivot grant` | 新增面向 Hub 运维的命令：`ipab hub serve`、`ipab swarm hub set <url>`、`ipab swarm hub status`；普通用户无需接触 Pivot 概念 | 普通用户心智显著简化；运维命令集中清晰 |
| **并发写入体验** | 并发改不同路径也会触发全局 `HEAD CAS` 冲突重试或失败 | 不同路径由 Hub 自动合并；仅改同一路径时报错并列出具体冲突路径及线上最新 CID | 多设备／多 Agent 并发写入更顺畅，冲突提示更精准 |
| **后台进程与磁盘占用** | 每个远端 Swarm 维护独立 Kubo repo 与常驻 Kubo 进程 | 普通 Hub 客户端不拉起 Kubo 子进程、不创建 Kubo repo；仅保留轻量 `SharedContent` 本地缓存与元信息缓存 | 内存与磁盘占用明显下降，冷启动更快 |
| **离线与错误提示** | 断网或对端离线时常见 `0 peers` / `Bitswap timeout` / `No authorized Pivot` | 已缓存块仍可本地离线只读；未缓存块或写操作明确提示当前 Hub URL 不可达或认证失败 | 排障信息直白可读（标准 HTTP 状态与 Hub 地址） |
| **Web UI（Daemon UI）** | 依赖 `ipab daemon ui` 启动本地 Daemon 与 Kubo | `ipab daemon ui` 对 Hub Swarm 无需拉起 Kubo 即可直接预览内容；且标准 HTTPS Trustless Gateway 为后续纯浏览器 Web App 直连打通协议 | 本地 UI 启动更轻快，并为纯前端接入铺路 |

> 补充说明：经代码库核查，当前仓库尚未包含独立的 `apps/web-app` 应用（现有界面入口为 `apps/cli` 提供的 `ipab daemon ui` 回环页面），因此本 MVP 的客户端可见影响主要体现在 `ipab` CLI、Daemon UI、本地状态目录及 `skills/ipab` 使用指引中。


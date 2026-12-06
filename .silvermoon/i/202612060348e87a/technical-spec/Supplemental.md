# 补充设计：Swarm 单中心自托管 Hub 与去 Kubo 客户端（MVP）

本文档记录 `research-scope`
中未勾选为「用户关注」、但为确保 MVP 完整落地必须调研清楚的 5 个补充工程问题；核心设计见
[Spec.md](./Spec.md)。

---

## 其他补充问题（调研结果）

### 补充问题 1：Hub 服务形态与自托管部署方式（含 `tuanzi`）

- **服务形态**：作为 `ipab` CLI 内置的一等子命令运行（`ipab hub init`
  初始化本地 Hub Swarm 状态，`ipab hub serve --listen 127.0.0.1:8787`
  启动 HTTP 服务），完全自包含、**不依赖外部 Variables 服务**。原因：
  1. 可直接复用现有 `apps/cli/src/swarm-fs-core.ts` 与 `@ipab/ipfs-store`
     的全部 v7 UnixFS 与 Ed25519 签名校验逻辑，零协议漂移；
  2. 在 `tuanzi` 这类常在线设备上，只需要安装同一个 `ipab`
     CLI 即可初始化并拉起完整的 Hub 服务。
- **底层存储与本地指针**：
  - 全部持久状态——包括用户文件系统（`fsRootCid`）、Owner 签名的 Hub 授权列表（`authorityCid`）、当前成员表（`membershipCid`）与成员自签名的 Profile 映射（`profilesCid`）——构成无历史链式引用的不可变快照块
    `snapshotCid`，再由顶层纯数据版本包络块
    `headCid`（`{ current: snapshotCid, history: snapshotCid[] }`，**不含
    `hubPublicKey` 或 Hub 签名**，默认保留最近 30 个版本）统一写入
    `@ipab/ipfs-store` 的 `SharedContent` Blockstore；当前提供服务的 Hub 在
    `GET /v1/info` 中对 `headCid` 进行实时背书签名。同时保留将 `headCid`
    闭包同步给本机 Kubo 的可选钩子，确保后续 `backbone-hub-failover`
    切中心时无需重写 `headCid`；
  - Hub 状态目录仅需原子持久化极轻量的本地头指针（`swarmId`、`owner` 锚点、当前
    `head.seq` 与
    `head.headCid`）及有界临时申请队列（`pendingRequests`，带 7 天 TTL），采用原子写盘（tmp +
    rename）防崩溃损坏。
- **在 `tuanzi` 上暴露 HTTPS 与切换**：
  - Hub 进程默认监听回环地址 `127.0.0.1:<port>`，自身不处理 TLS 证书；
  - 运维者通过 `cloudflared tunnel`（Cloudflare Tunnel）或 `tailscale serve` /
    `tailscale funnel` 将稳定域名 `https://<your-domain>` 反向代理到
    `http://127.0.0.1:<port>`；
  - 未来更换承载机器时，直接切换 DNS 或 Cloudflare
    Tunnel 指向新主机即可，客户端配置不变。

---

### 补充问题 2：客户端去 Kubo 后的按需读取与 `@ipab/ipfs-store` 适配

- **现有能力核查**：`packages/ipfs-store/src/store.ts` 已提供
  `IpfsStore.fromClient(client)`，且 `packages/ipfs-store/src/dag.ts` 已实现
  `acquireBlock` 与 `verifyBlock`（强制检查 SHA-256 与 CID 一致性，并限制单块 ≤
  2 MiB、超时可控）。
- **MVP 适配方案**：
  - 在 CLI 侧新增轻量的 `HubBlockClient`（实现 `IpfsClient` 所需的
    `block.get(cid, { signal })` 以及批量预取方法
    `fetchBlocks(cids, { signal })`），统一调用
    `POST {hubUrl}/v1/blocks/get`（流式解包 CARv1）；单块请求即 1 个 CID 的批次，多子块按需预取则先剔除本地
    `SharedContent` 已有块，再将剩余缺失 CID 合并为单次批量请求；
  - 读取路径走两级查找：**先查本地 `SharedContent` 块缓存 → 未命中再经
    `HubBlockClient` 按需批量拉取 → 逐块经 `verifyBlock`
    校验通过后写入本地缓存**；
  - 上层 `read` / `cat` / `ls` / `readSnapshot` / `readContent`
    无需修改核心逻辑，天然具备“只拉当前路径涉及的缺失块、绝不下载无关子树、且多子块一次 CAR 批量拉回”的能力。
- **后续扩展**：面向纯浏览器 Web
  UI 的服务端目录聚合与检索能力，在独立 Idea（`hub-fs-api`）中跟进。

---

### 补充问题 3：增量块／CAR 上传与大文件传输边界

- **大文件切片与反向代理兼容**：
  - UnixFS 默认将文件切分为 ≤ 256 KiB–1 MiB 的 chunk（单块硬上限为
    `@ipab/ipfs-store` 的 2 MiB `blockBytes`）；
  - 客户端将缺失块按批次打包为 CARv1（单批 ≤ `16 MiB` 且 ≤ `128` 块），通过
    `POST /v1/blocks/put`
    并发上传（例如并发 2~4 批）。既显著减少小文件／多块目录的 HTTP
    RTT，又严格避开 Cloudflare Tunnel（免费版单请求 100
    MiB 上限）与常见反代的长连接超时限制，且单批失败可幂等重试，具备天然断点续传能力。
- **上传前去重流程**：
  1. 客户端在本地通过 `IpfsStore`（无需 Kubo）将待发布文件／Bundle 切成 UnixFS
     DAG 块写入本地暂存，得到 `targetCid` 与块集合 `C`；
  2. 分批调用 `POST /v1/blocks/has`（每批最多 `limits.maxBatchCids`
     个 CID），过滤出 Hub 尚未持有的 `missing` 列表；
  3. 将 `missing` 块按 `limits.maxBatchBytes`（16 MiB）与
     `limits.maxBatchCids`（128 块）打包为若干 CARv1，调用 `POST /v1/blocks/put`
     上传；
  4. 全部上传完成后调用 `POST /v1/fs/mutate` 提交路径更新。
- **Hub 侧暂存区、自动历史剪枝与防垃圾保护**：
  - 通过 `POST /v1/blocks/put` 上传但尚未被已提交 `headCid`
    引用的块，记入 Hub 的“未引用暂存集”并附带写入时间；
  - 由于每个 `snapshotCid` 内部不包含历史链式 Link，仅由顶层 `headCid` 维护定长
    `history`
    列表（默认最近 30 个版本，每次更新自动滑动剪除超出窗口的最旧快照），Hub 定期执行 GC 即可自然回收滑出窗口的旧快照独占块以及超过保留窗口的未引用暂存块；
  - 同时对单块字节、单批 CAR 字节／块数与单次 Mutation 的 `ops`
    数量施加显式上限（在 `/v1/info` 中宣告）。

---

### 补充问题 4：HTTP 接入层的成员认证与私有内容鉴权

- **为什么不能裸暴露块读接口**：普通客户端不再走私有 P2P
  PSK，而自托管 Hub 可能经 Cloudflare
  Tunnel 暴露在公网，因此**读接口（`GET /v1/info`、`GET /v1/membership/members`、`POST /v1/blocks/get`）、写接口（`POST /v1/blocks/has`、`POST /v1/blocks/put`、`POST /v1/fs/mutate`、`POST /v1/profile/update`）以及管理接口（`GET /v1/membership/requests`、`POST /v1/membership/requests/review`、`POST /v1/membership/members/mutate`、`POST /v1/authority/update`）都必须经过已批准成员／Owner 的 Ed25519 签名鉴权**；唯一对非成员开放的
  `POST /v1/membership/requests/create` 则通过申请人自签名 +
  IP 限流 + 待审队列上限／TTL + 可选 `joinCode` 防 DoS 滥用。
- **轻量无状态 Ed25519 请求签名头**：
  - 复用每个客户端既有的 Ed25519 身份密钥（`identity.publicKey` /
    `identity.privateKey`），不额外引入 OAuth/Cookie 状态：
    ```text
    Authorization: IPAB-Ed25519 key="<publicKey>", ts="<unix-ms>", nonce="<hex>", sig="<base64url>"
    ```
  - 签名覆盖规范化串：`METHOD + "\n" + PATH_AND_QUERY + "\n" + swarmId + "\n" + ts + "\n" + nonce + "\n" + bodySha256`；
  - Hub 校验流程（与 [Spec.md](./Spec.md) 中 Owner 委托 Hub 授权模型联动）：
    1. `|now - ts| <= 120s` 且 `(key, nonce)` 在窗口期内未重放（防重放攻击）；
    2. 校验请求头 Ed25519 签名；
    3. 对照当前 `membershipCid` 核对 `key` 身份与 `read`/`write`
       权限（成员管理与 `POST /v1/authority/update` 仅允许 `owner` 公钥调用）；
    4. 对需要写入 IPFS 独立验真的对象接口（`POST /v1/authority/update` 与
       `POST /v1/profile/update`）额外校验对象内签名与递增序（`authorityEpoch` /
       `profile.seq`）；其余 HTTP 动作接口（如
       `POST /v1/fs/mutate`、`POST /v1/membership/requests/create`）直接复用请求头签名，不再重复在请求体内二次签名。
- **成员移除（`hub member remove`）后的失效边界**：
  - Owner 调用
    `POST /v1/membership/members/mutate`（`op: "remove"`）后，Hub 立即从
    `membershipCid` 移除该公钥并推进
    `headCid`，**被移除成员的读写请求立即被拒（`403 MEMBER_EXCLUDED`）**，且不影响其他在线成员；若需吊销受损 Hub 节点本身，则由 Owner 调用
    `POST /v1/authority/update` 签发 `authorityEpoch + 1` 的新 `HubAuthority`。

---

### 补充问题 5：与现有 Swarm 及旧版 Pivot 模式的兼容边界

- **本地 Swarm（`local`）**：保持原样，完全不依赖 Hub 或 Kubo。
- **现有远端 P2P Swarm**：继续沿用现有 Variables + Kubo +
  Pivot 链路，确保升级 CLI 不破坏存量工作流；Hub 模式作为独立的一等连接类型共存。
- **与后续 Variable Service 二级发现的兼容性**：当未来在 `backbone-hub-failover`
  中引入可选的 Variable
  Service 动态指针时，客户端只需把“通过 Variables 解析出 Hub
  URL”作为接入解析器的前置步骤，复用的仍是本 MVP 定义的同一套 Hub
  HTTP 协议与信任锚点校验逻辑。
- **MVP 首批最小 CLI 基础操作清单**：
  1. **Hub 运维**：`ipab hub init`、`ipab hub serve`、`ipab hub request list/review`、`ipab hub member list/add/remove`、`ipab hub authority update`；
  2. **客户端接入与资料**：`ipab swarm join <hub-url> --owner <owner-pubkey> [...]`、`ipab swarm connect <hub-url> --owner <owner-pubkey> [--alias <name>]`、`ipab swarm profile --name <name>`；
  3. **客户端只读**：`ipab status` / `ipab ls` / `ipab read` / `ipab cat` /
     `ipab swarm members`（零 Kubo，按需经 `POST /v1/blocks/get`
     批量 CAR 拉块 + 本地 CID 校验与本地 UnixFS 解析）；
  4. **客户端写入**：`ipab publish`（单路径新增／更新）、`ipab rm`（删除路径）、以及多路径原子更新（统一走
     `POST /v1/blocks/has` + `POST /v1/blocks/put` +
     `POST /v1/fs/mutate`，支持路径级 `expectedCid` 乐观锁与自动合并）。

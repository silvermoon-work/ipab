# 补充设计：Swarm 单中心自托管 Hub 与去 Kubo 客户端（MVP）

本文档记录 `research-scope` 中未勾选为「用户关注」、但为确保 MVP 完整落地必须调研清楚的 5 个补充工程问题；核心设计见 [Spec.md](./Spec.md)。

---

## 其他补充问题（调研结果）

### 补充问题 1：Hub 服务形态与自托管部署方式（含 `tuanzi`）

- **服务形态**：作为 `ipab` CLI 内置的一等子命令运行（`ipab hub serve --swarm <name-or-url> [--listen 127.0.0.1:8787]`），而不是另起一套独立技术栈仓库。原因：
  1. 可直接复用现有 `apps/cli/src/swarm.ts`、`swarm-fs-core.ts`、`pivot-rpc.ts` 与 `@ipab/ipfs-store` 的全部 v7 UnixFS、签名校验与搜索索引逻辑，零协议漂移；
  2. 在 `tuanzi` 这类常在线设备上，只需要安装同一个 `ipab` CLI 并持有已授权的 Owner 或 Pivot 身份即可启动。
- **底层存储**：
  - 优先复用 `@ipab/ipfs-store` 的本地 `SharedContent` Blockstore（标准 CID 块存储），同时支持可选配置将持久 Pin 同步写入本机托管 Kubo（为后续 `backbone-hub-failover` 接入 P2P 骨干网保留零迁移通道）。
  - 所有持久化数据均保持标准 UnixFS / CID 块格式，不引入私有专有存储格式。
- **在 `tuanzi` 上暴露 HTTPS**：
  - Hub 进程默认只监听回环地址 `127.0.0.1:<port>`，自身不处理 TLS 证书；
  - 运维者通过 `cloudflared tunnel`（Cloudflare Tunnel）或 `tailscale serve` / `tailscale funnel` 将 `https://<your-domain>` 反向代理到 `http://127.0.0.1:<port>`；
  - 再由 Owner 执行 `ipab swarm hub set https://<your-domain>` 更新 Variables 中的 `hubId` Pointer 即可生效。

---

### 补充问题 2：客户端去 Kubo 后的按需读取与 `@ipab/ipfs-store` 适配

- **现有能力核查**：`packages/ipfs-store/src/store.ts` 已提供 `IpfsStore.fromClient(client)`，且 `packages/ipfs-store/src/dag.ts` 已实现 `acquireBlock` 与 `verifyBlock`（强制检查 SHA-256 与 CID 一致性，并限制单块 ≤ 2 MiB、超时可控）。
- **MVP 适配方案**：
  - 在 CLI 侧新增轻量的 `HubBlockClient`（实现 `IpfsClient` 所需的 `block.get(cid, { signal })`），内部以成员签名头请求 `GET {hubUrl}/ipfs/{cid}?format=raw`；
  - 读取路径走两级查找：**先查本地 `SharedContent` 块缓存 → 未命中再经 `HubBlockClient` 向 Hub 按需拉取 → 经 `verifyBlock` 校验通过后写入本地缓存**；
  - 上层 `read` / `cat` / `ls` / `readSnapshot` / `readContent` 无需修改核心逻辑，天然具备“只拉当前路径涉及的目录块与目标文件块、绝不下载无关子树”的按需读取特性。
- **可选优化**：对单次拉取多块的文件／目录，后续可在 `HubBlockClient` 之上利用 `GET /ipfs/{cid}?format=car&dag-scope=entity` 做批量预热，同样逐块执行 `verifyBlock` 后入缓存。

---

### 补充问题 3：增量块／CAR 上传与大文件传输边界

- **大文件切片与反向代理兼容**：
  - UnixFS 默认将文件切分为 ≤ 256 KiB–1 MiB 的 chunk（硬上限为 `@ipab/ipfs-store` 的 2 MiB `blockBytes`）；
  - 通过单块 `PUT /v1/blocks/{cid}` 上传（配合有限并发，例如并发 4~8），每个 HTTP 请求体严格 ≤ 2 MiB，**完全避开 Cloudflare Tunnel（免费版单请求 100 MiB 上限）与常见反代的请求体大小和长连接超时限制**，且单块失败可精准重试，具备天然的断点续传能力。
- **上传前去重流程**：
  1. 客户端在本地通过 `IpfsStore`（无需 Kubo）将待发布文件／Bundle 切成 UnixFS DAG 块写入本地暂存，得到 `targetCid` 与块集合 `C`；
  2. 分批调用 `POST /v1/blocks/has`（每批最多 512 个 CID），过滤出 Hub 尚未持有的 `missing` 列表；
  3. 仅并发上传 `missing` 块（`PUT /v1/blocks/{cid}`）；
  4. 全部上传完成后调用 `POST /v1/mutations` 提交路径更新。
- **Hub 侧暂存区与防垃圾保护**：
  - 通过 `PUT /v1/blocks/{cid}` 上传但尚未被任何已提交 `HEAD` 引用的块，记入 Hub 的“未引用暂存集”并附带写入时间；
  - 定期清理超过保留窗口（如 24 小时）仍未被当前或历史 `HEAD` 引用的孤立块，防止中断上传或恶意上传耗尽磁盘；
  - 同时对单请求体大小、并发上传数与单次 Mutation 的 `ops` 数量施加显式上限（在 `/v1/info` 中宣告）。

---

### 补充问题 4：HTTP 接入层的成员认证与私有内容鉴权

- **为什么不能裸暴露 Trustless Gateway**：普通客户端不再走私有 P2P PSK，而自托管 Hub 可能经 Cloudflare Tunnel 暴露在公网，因此**读接口（`/ipfs/{cid}`、`/v1/info`、`/v1/search`）和写接口都必须经过 Swarm 成员鉴权**，防止 CID 泄露或被扫描后发生未授权读取。
- **轻量无状态 Ed25519 请求签名头**：
  - 复用每个客户端既有的 Ed25519 身份密钥（`identity.publicKey` / `identity.privateKey`），不额外引入 OAuth/Cookie 状态：
    ```text
    Authorization: IPAB-Ed25519 key="<publicKey>", ts="<unix-ms>", nonce="<hex>", sig="<base64url>"
    ```
  - 签名覆盖规范化串：`METHOD + "\n" + PATH_AND_QUERY + "\n" + scopeId + "\n" + ts + "\n" + nonce + "\n" + bodySha256`；
  - Hub 校验：
    1. `|now - ts| <= 120s` 且 `(key, nonce)` 在窗口期内未重放（防重放攻击）；
    2. 校验 Ed25519 签名；
    3. 核对 `key` 属于当前 Swarm Config 的已批准 `members`（读接口要求已批准成员；写接口 `POST /v1/mutations` 除请求头外还会校验 Mutation payload 内的 `epoch`、`member` 与独立签名）。
- **成员踢出（`exclude`）后的失效边界**：
  - 读请求：Hub 缓存 Swarm Config（短 TTL，如 30~60 秒），`exclude` 后至多一个缓存窗口即拒绝该成员读取；
  - 写请求（`POST /v1/mutations`）：Hub 在提交 HEAD 前实时刷新／校验最新 Config 与 `epoch`，被踢出成员的写入立即被拒（`403 MEMBER_EXCLUDED`）。

---

### 补充问题 5：与现有 Swarm 及旧版 Pivot 模式的兼容边界

- **本地 Swarm（`local`）**：保持原样，完全不依赖 Hub 或 Kubo。
- **现有远端 P2P Swarm**：
  - 未配置 `hubId` 的既有 Swarm 继续沿用现有 Kubo + Pivot 链路，确保升级 CLI 不破坏存量工作流；
  - 既有 Swarm 可由 Owner 部署一台 Hub（如在 `tuanzi` 上）并执行 `ipab swarm hub set <url>` 平滑启用 Hub 模式；配置 `hubId` 后，新旧普通客户端均优先走无 Kubo 的 Hub 路径（无需重拉 Swarm 或重建历史）。
- **MVP 首批最小 CLI 基础操作清单**：
  1. **Hub 运维**：`ipab hub serve`、`ipab swarm hub set <url>`、`ipab swarm hub status`；
  2. **客户端只读**：`ipab status` / `ipab ls` / `ipab read` / `ipab cat` / `ipab search`（零 Kubo，按需拉块 + 本地 CID 校验）；
  3. **客户端写入**：`ipab publish`（单路径新增／更新）、`ipab rm`（删除路径）、以及多路径原子更新（统一走 `POST /v1/mutations`，支持路径级 `expectedCid` 乐观锁与自动合并）。


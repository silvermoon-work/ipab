# IPAB 私网跨 NAT 组网需求与设计方案

本文档记录 IPAB 私有 Swarm 从“全员常驻 Peering（仅 LAN/VPN）”演进为“Pivot
自声明 + 私网路由 + IPAB 协调守护进程”组网模型的详细需求、技术设计与已确认的
Kubo 0.43.2 边界。

相关文档：[Swarm onboarding](onboarding.md)、[Swarm authorization](swarm-authorization.md)、
[命令参考](reference.md)。

---

## Unified Pivot Service: Receipts, Replication & Search (`/x/ipab-pivot/1.0.0`)

Every declared `pivot: true` node uniformly provides **Bootstrap + Relay +
Durable HEAD Replication & Write Receipts + Incremental Search Service** over a
single private Kubo libp2p protocol (`/x/ipab-pivot/1.0.0`), without exposing
any public HTTP port or adding extra Profile Variable fields.

- **Kubo P2P Stream Mounting**: `topologyConfig` enables
  `Experimental.Libp2pStreamMounting: true` on both Pivot and ordinary nodes so
  all members can mount libp2p streams inside the private `swarm.key` network.
- **Unified Per-Swarm Loopback HTTP Server (`/x/ipab-pivot/1.0.0`)**:
  - Each Pivot daemon binds a single per-Swarm loopback HTTP server
    (`127.0.0.1:0`) and registers it with that Swarm's Kubo via
    `/api/v0/p2p/listen?arg=/x/ipab-pivot/1.0.0&arg=/ip4/127.0.0.1/tcp/<port>`,
    cleaning up via `/api/v0/p2p/close` on stop/removal. The daemon verifies the
    live `/api/v0/p2p/ls` inbound listener for `/p2p/<selfPeerId>` on each
    refresh and automatically re-mounts it if missing or mismatched.
  - `POST /v1/receipt` handles authenticated `PivotReceiptRequest` calls from
    approved Swarm members: verifies membership, request signature, and
    candidate content (valid v7 UnixFS root matching `configUrl` recursively
    pinned via `pin/add?recursive=true`, or legacy `dag-cbor` publication with
    `writer === member` and full closure pin), then returns a Pivot-signed
    `ScopeWriteReceipt`.
  - `GET /v1/search` serves the Pivot's incremental SQLite search index for v7
    UnixFS Swarms: accepts `q` (required, 1..256 chars, no controls), `prefix`
    (optional relative path), `kind` (`all | bundle | dir | file`, default
    `all`), `schemaCid` (optional exact canonical CID), `limit` (`1..100`,
    default `20`), and `offset` (`>= 0`, default `0`). Returns `200 OK` JSON
    (`v: 1`, `headCid`, `indexedAt`, `query`, `offset`, `limit`, `total`,
    `hasMore`, `nextOffset`, `matches`, with no `partial` field; `bundle`
    metadata is included only for `kind: "bundle"`). Invalid parameters return
    `400`; an unindexed Swarm returns `503`.
  - `GET /v1/status` returns
    `{v: 1, ready, headCid, indexedHeadCid, syncError}`. It verifies the current
    public HEAD, the complete local Store closure and Kubo recursive pin without
    acquiring missing content. `headCid` is null unless the current HEAD is
    fully present and pinned; `indexedHeadCid` may describe the previous
    complete index. v7 readiness also requires the index to match HEAD.
    Connection success alone never implies readiness.
  - `POST /v1/replicate` accepts a member-signed
    `{v: 1, service, scopeId, headId, epoch, headCid, member, timestamp, nonce, signature}`.
    The domain-separated Ed25519 signature (`IPAB-PIVOT-REPLICATE/1`) binds
    every field, including Swarm coordinates and epoch; timestamps must be
    within 60 seconds. Any approved member may request it, not just Owner or
    Pivot. `headCid` must equal the freshly verified Variable HEAD. No HEAD
    write or receipt is issued by this operation. Already-ready replicas return
    `200 {ready: true, headCid}` idempotently. Otherwise the Pivot recursively
    pins via Bitswap over the caller's live libp2p connection, validates the
    root, retains its closure in Store and atomically updates the search index
    before confirming success. Requests are bounded to 120 seconds and cancelled
    on disconnect. Failed acquisition does not commit a partial index or
    readiness; downloaded Kubo blocks remain reusable by retries. Authorization
    and HEAD are rechecked before success.
- **Full Storage Replication & Incremental SQLite Search Index**:
  - During `ipab daemon` sync cycles (startup and every `swarm.syncInterval`),
    when a node is a Pivot (`swarm.pivot = true` or `profile.pivot = true`) and
    a Swarm's HEAD is a v7 UnixFS root (`dag-pb`, codec `0x70`), the daemon
    recursively fetches and pins the full `HEAD` tree into the Pivot's managed
    Kubo node (`/api/v0/pin/add?recursive=true`) and retains it in the local
    Store under a dedicated owner (`daemon-pivot-root:<sha256(configUrl)>`),
    reconciling cleanly as HEAD advances.
  - Each Pivot maintains a local SQLite index keyed by `configUrl` (`head_cid`,
    `indexed_at`, and indexed entries). When HEAD advances from `H_old` to
    `H_new`, the indexer performs a UnixFS directory CID diff, skipping
    unchanged subtrees entirely without re-reading their blocks. All paths
    (`bundle`, `dir`, `file`) are indexed (excluding root-level Swarm metadata
    files); directories containing `.bundle.yaml` are validated shallowly to
    extract `title`, `description`, and `schemaCid` while continuing descent
    into nested Bundles and files. Updates commit atomically in a single SQLite
    transaction.
- **Client Routing, Failover & Error Policy**:
  - Both receipt requests (`POST /v1/receipt`) and v7 search queries
    (`GET /v1/search`) share the same private libp2p transport: optional
    `probePeer` to Pivot addresses, temporary `/api/v0/p2p/forward` to
    `/x/ipab-pivot/1.0.0`, strict JSON response validation, and guaranteed
    `/api/v0/p2p/close` in `finally`.
  - For a v7 Swarm, if the current node is an active Pivot with a ready local
    index, `ipab search` queries its own local SQLite index directly. Otherwise,
    it ranks declared Pivot peers (preferring direct-connected >
    relay-connected > selected non-cooling > non-cooling > cooling) and fails
    over automatically across candidates.
  - If no Pivot search service is available (or all candidates fail), v7 search
    fails explicitly with an actionable error instead of silently falling back
    to partial local traversal. Legacy v2–v6 `dag-cbor` Swarms continue using
    their existing local projection.

---

## Cold start and disaster recovery

Owner governance and Pivot storage are independent. An ordinary Owner or member
behind NAT need not publish a dialable address or become a Pivot. On each sync
interval the daemon samples and persists owned Kubo connections **before**
content synchronization, even when acquisition subsequently fails. It checks
online Pivots' status; a complete local holder provides the current HEAD to its
own Kubo and actively calls replicate on an unready Pivot, stopping after one
successful replication. Ready Pivots are skipped; unreachable Pivots are normal
for ordinary members and are silently skipped without an error log. Failures
after reaching a service remain diagnostic. Other Pivots pull normally.

For holders that do not keep daemon running:

```sh
ipab --swarm scott-fleet swarm replicate --pivot scott-office-ubuntu
ipab --json --swarm scott-fleet swarm replicate
ipab --swarm scott-fleet swarm status --refresh
```

The explicit command requires the complete current HEAD locally, activates the
selected managed node and stops after the first ready replica. Optional
`--pivot MEMBER` restricts all work to one declared remote Pivot by exact member
name, public key or PeerID; unknown or ambiguous selectors fail explicitly.
Progress/errors use stderr; stdout is the human result or stable JSON
`{headCid, results}`, with each result containing `peerId`, `status`
(`ready | replicated | unreachable | failed`) and optional `error`. Exit zero
requires at least one Pivot confirming current HEAD readiness; per-target
failures remain visible. There is no Owner HEAD bypass. Upgrade each target
Pivot and restart its daemon before cross-device testing; old versions return an
explicit unsupported-endpoint failure.

## Local Pivot visibility

```sh
ipab swarm member list --swarm work
ipab swarm member list --refresh --swarm work
ipab swarm status --refresh --swarm work --json
```

Both inspection commands prefer protected local caches, including stale
snapshots. A missing cache fetches and verifies public Variables, then saves a
complete snapshot; a failed fetch or corrupt cache is an explicit error.
`--no-refresh` also allows fetching a missing snapshot. Warm-cache queries do
not fetch Variables. Neither path reads HOME identity, activates a node, queries
Kubo, reconciles topology or probes peers. `--local` is a deprecated no-op;
local daemon observations are always included when safely bound. Explicit global
Swarm selection/default rules and full public keys remain.

`--refresh` freshly validates public Config v3 (or legacy v2/v1), immutable
Scope Owner, member Profiles (0 Approval Variable reads for Config v3) and HEAD,
then rechecks Config/member bindings before atomically publishing a complete
inspection snapshot. Any failure exits nonzero and leaves the last good snapshot
intact. Refresh does not write Profiles, activate nodes or obtain new
connectivity evidence. It does not retrieve or verify State content: status
explicitly reports `state.status: "unavailable"` with an explanation; use
`get ipab:///` for content. Shared status identity, organization and HEAD fields
remain, with `scopeId` and `headId` added. Live `peerId`/`addresses` fields from
the former activating mode are no longer claimed.

Inspection snapshots under `swarm-inspections/<sha256(configUrl)>.json` contain
bounded public directory/Profile declarations and HEAD, no approval envelopes,
private keys or PSK. Both commands return
`cache: {source: "cache" | "network", updatedAt: ISO string, freshness: "current" | "stale"}`.
Directory freshness uses `swarm.cacheTtl` (default 300 seconds); stale snapshots
stay readable and labeled, without automatic refresh. Profiles retain their own
`updatedAt` timestamps. This public cache needs no account identity; local
evidence additionally binds an account to its approved PeerID and applied node
topology.

Members JSON retains `configUrl` and each member's `publicKey`, `role`, `name`,
`description`, adding:

- `pivot: boolean`: public declaration, never a health or selection boolean.
- `localStatus: null | "selected" | "cooldown" | "unknown" | "self" | "candidate"`:
  always null for ordinary members. `selected` means included in successfully
  applied local `Bootstrap` configuration, **not** successful dialing.
  `cooldown` means the daemon's failure threshold/backoff is active. `self`
  identifies this account's declared Pivot. `candidate` is a known Pivot not
  selected/cooling (for example one with no usable addresses). `unknown` means
  local evidence is absent, stale, mismatched or cannot prove application.
- Top-level `local` is `{status, updatedAt, verifiedAt, error}`. Status is
  `"current" | "stale" | "unavailable"`; timestamps are ISO strings or null,
  error is a string or null. Failure to inspect local state is explicit
  here/stderr, not an assertion that the member is offline.

`status` always returns `networking`:

- `daemon`: the same local observation summary.
- `connections: {observedAt, error, peers, freshness}`: the daemon's saved
  read-only authenticated owned Kubo `id` check followed by `swarm/peers`, never
  an inspection-time RPC. Each peer is
  `{peerId, address, transport: "direct" | "relay"}`. This is a point-in-time
  observation, not a probe, reservation guarantee or content test.
- `pivots`: declared Pivots with `publicKey`, `name`, `peerId`, `pivot: true`,
  `addresses`, `localStatus`, `selected: boolean | null`,
  `failures: number | null`, `retryAt: ISO string | null`;
  `probe: {result: "success" | "failure" | "unknown", at: ISO string | null, error: string | null, freshness: "current" | "stale" | "unavailable"}`;
  and
  `connection: {status: "direct" | "relay" | "disconnected" | "unknown" | "self", observedAt, error, addresses, freshness}`.
  `selected: null` means unproven, not false. Both transports may occur; the
  summary prefers direct. A successful empty peer query means disconnected; a
  failed, absent or stale query means unknown. Historical peer arrays retain
  their timestamp/freshness and are never described as current connections. A
  sampling failure preserves the last successful peer array and its original
  completion time, adds an error and marks it stale; without a successful
  sample, the observation is unavailable.
  `readiness: {status, observedAt, headCid, indexedHeadCid, error}` is
  independent from connectivity: `ready` matches the inspected HEAD, `not-ready`
  means a reachable service with missing/lagging content or index, `unreachable`
  means status RPC failed (including an old unsupported server), and `unknown`
  means absent/stale evidence. Status uses daemon observations only; inspection
  does not dial Pivots. The human table includes a separate READINESS column.

The foreground daemon atomically publishes one bounded, versioned, protected
`swarm-observations/<sha256(configUrl)>.json` per observed registration, under
its existing exclusive state-dir lock. No server, remote observation writes,
credentials or PSK are added. Snapshots bind the canonical URL/service/Scope,
account, Owner, HEAD, epoch and complete approved member
identity/Profile/Request bindings. Candidate addresses must still match current
validated public profiles. An account inferred from a daemon snapshot is not
used to label a Pivot as self if that snapshot's binding no longer matches.
Successful topology application records a digest in the managed node record;
readers require that digest, epoch and self PeerID to match before trusting
selection, and compare the existing protected `Bootstrap` configuration with the
snapshot. The applied digest is invalidated before a topology change; a later
activation with different topology invalidates old selection. Normal activation
honors a current, fully bound daemon cooldown. Missing/stale observations are
never used as health evidence. The daemon samples its own authenticated
connections during its existing management cycle; sampling itself performs no
dials or reconfiguration. Older snapshots without account/connection metadata
report unavailable until a new daemon observation is collected. Public cache
reading never initializes or reads HOME identity.

Exit/removal marks observations stopped. Crash detection checks the daemon PID;
missing liveness, snapshots older than 90 seconds, or control-plane validation
older than 180 seconds are stale. A control-plane error retains last-known
observations **with an explicit error and stale status**, not current health.
Last probes older than 90 seconds are separately stale; unprobed candidates stay
unknown even if selected. Epoch/membership/account mismatches do not expose old
probe records. Diagnostics never activate, probe or change topology, including
`--refresh` and the deprecated `--local` alias. There is no global online
guarantee, per-member scan, active probe command or content-transfer test.
Pivot/relay connectivity does not guarantee content availability, especially the
limited circuit-v2 Bitswap case documented below and in
`apps/cli/test/kubo-pivot-e2e.test.ts`.

---

## 1. 背景与问题

第一版 IPAB 私网采用全员 Peering 模型：

- 每个节点将所有已批准成员的地址写入 `Peering.Peers`，趋向全连接拓扑。
- Kubo 明确关闭了 DHT（`Routing.Type = "none"`）、Relay Client/Service、
  Hole Punching 与 AutoNAT。
- 每个节点激活时都会把本机所有私网 IPv4 网卡地址写入自己的 Profile Variable。

该模型存在三个根本局限：

1. **连接模型不可扩展**：成员增多时，每个节点持续向全员维持重连与退避，产生大量
   无效拨号与连接负担。
2. **无法跨 NAT 组网**：NAT 后节点无法被其他网络直连，仅靠成员地址列表和全员
   Peering 无法建立跨 NAT 路径。
3. **无持续协调**：Kubo 在 CLI 退出后常驻，但节点 IP 变化、入口下线或新入口上线
   时，没有协调进程刷新控制面与本地连接配置。

---

## 2. 设计原则与边界

1. **保留 `swarm.key` 私网隔离**
   继续使用每 Swarm 独立的 PSK 与 `LIBP2P_FORCE_PNET=1`；关闭公共 Bootstrap、
   AutoConf、AutoTLS、mDNS 与公共 HTTP Delegated Routing/Publishing。
2. **去中心化 Pivot 自声明**
   不需要 Owner 中心化指派谁是 Bootstrap 或 Relay。任何已批准节点均可按本机配置
   自主声明自己为
   **Pivot（骨干节点）**，同时提供私网引导、中继与已发布内容持久 Pin。
3. **IPAB 是控制面协调层，IPFS/libp2p 是数据面**
   Variables 承载成员授权与 Pivot 候选声明；IPAB 守护进程负责发现、探活、降级与
   Kubo 配置协调；节点间发现、中继 reservation、打洞升级与 Bitswap 数据传输交给
   Kubo。
4. **成员不等于常驻连接（纯 Bootstrap 拓扑）**
   不建立普通成员全互联，也不在 `Peering.Peers` 或
   `Swarm.RelayClient.StaticRelays` 中写入动态候选；所有数据均持久化在 Pivot
   节点上，不再需要发现或通过中继反向拨通 NAT 后面的普通节点。Pivot ↔ Pivot
   与普通节点 → Pivot 均通过 `Bootstrap` 列表与守护进程周期性 `probePeer`
   维持连通；骨干推荐由运营者通过 Tailscale 或可达网络互联。
5. **发布候选快照，不承诺全网可达**
   节点自身无法可靠证明某个地址在所有外部网络均可入站。Pivot 发布当前监听地址快
   照，连通性由调用方通过实际拨号判断。
6. **职责边界清晰**
   - **中继不自动带来副本**：统一 Pivot 额外运行已发布内容复制服务；客户端收到一个
     独立 Pivot 的完整闭包持久保存确认后才 HEAD CAS，其余骨干后台补齐。
     不复制未发布的本机私有文件；确认与保留范围见
     [Pivot 骨干](onboarding.md#pivot-backbone-and-persistent-pins)。
   - **打洞是优化，不是必通兜底**：不能假定任意 NAT 组合（如双对称 NAT）都能直连
     打洞成功。
   - **Variables 公开可读**：只存公开元数据与候选 multiaddr，严禁写入 PSK、管理
     凭据或高频心跳。

---

## 3. 详细需求

### 3.1 节点角色与配置

- 新增本机配置项 `swarm.pivot`（环境变量 `IPAB_SWARM_PIVOT`），布尔值，默认
  `false`。
- **Pivot 节点（`swarm.pivot = true`）**：
  - 在自己的 Member Profile Variable 中显式声明 `pivot: true`。
  - 发布当前候选 IPv4 TCP multiaddr（格式
    `/ip4/<ip>/tcp/<port>/p2p/<peerId>`）。
  - 本机网络接口地址快照发生变化时，更新自己的 Profile Variable；无变化时不写入
    （不做远端心跳）。
  - 停止作为 Pivot 时撤回声明，不再作为其他节点的 Relay 候选。
- **普通节点（`swarm.pivot = false`）**：
  - 不自动登记本机网卡 IP 到 Profile Variable。
  - 不向 Variables 写入中继 reservation 地址；成员间可达性由私网路由承担。
- **向后兼容**：
  - 旧 Profile 不包含 `pivot` 字段时，一律视为非 Pivot，不得因存在历史
    `addresses`
    而被隐式升级为 Relay/Bootstrap 候选。
  - 保留
    `ipab --swarm <name> swarm profile --address <MULTIADDR>`，允许用户维护手
    动候选地址（例如固定公网 IP、端口映射地址或专线地址），与 Pivot 的自动 IP 快
    照合并；手动地址在普通节点上不会触发 Relay 发现。

### 3.2 Pivot 发现与地址快照

- 节点通过 Variables 读取已批准成员列表及其 Profile Variable（遵循既有分批并发与
  Owner/epoch/成员绑定校验）。
- 仅筛选满足以下全部条件的其他成员作为 Pivot 候选：
  - 仍在当前已验证成员名册中（排除自身与已移除成员）。
  - Profile 显式声明 `pivot: true`。
  - 地址均符合 IPv4 TCP multiaddr 格式且末尾 PeerID 与该成员已批准 PeerID 一致。
- Pivot 自动地址快照收集本机非回环、非 link-local（`169.254.0.0/16`）、非
  `0.0.0.0/8`、非组播/保留段（首字节 `< 224`）且排除常见容器网桥的 IPv4 地址
  （包含公网 IPv4、私网 LAN 与 CGNAT/VPN）；`swarm.listen = loopback` 模式下保持
  仅 `127.0.0.1` 以支持同机测试且避免 Windows 防火墙弹窗。
- 发现到的健康 Pivot 地址用于配置 Kubo 的 `Bootstrap`
  列表（在线通过 RPC 热更新，
  不再写入 `Peering.Peers` 或 `Swarm.RelayClient.StaticRelays`）。

### 3.3 IPAB 协调守护进程

- 提供显式前台命令 `ipab daemon`（可选 `--swarm <URL_OR_ALIAS>` 限定单个 Swarm；
  省略时管理本机已登记的全部 Swarm，不套用默认 Swarm 选择）。
- 不自动安装操作系统登录服务，也不隐式拉起不可见的后台协调进程；需要无人值守时
  由用户使用自己的 supervisor 运行。
- 同一 `state-dir` 同时只允许一个守护进程实例运行（使用受保护文件锁互斥）。
- 守护进程内部按 Swarm 隔离：每个 Swarm 独立维护其 Kubo 节点、PSK/epoch 状态与
  Pivot 候选健康表；只管理既有受控节点，不接管外部共享 daemon。
- 周期性巡检与重发现逻辑：
  1. **有界拨号探活**：每 30–45 秒巡检当前活跃的 Pivot 候选。未处于已连接状态并
     不直接等于失败，需执行带超时的 `swarm/connect` 验证连通性。
  2. **单节点刷新**：拨号失败时，先重新拉取该成员的 Profile Variable；若地址已变
     化，则立即替换候选并重置失败计数。
  3. **本地降级与冷却**：若地址未变化且连续失败达到阈值（3 次），将该 Pivot 从本
     机活跃 `Bootstrap` 列表中通过 Kubo RPC 热移除并进入指数退避加抖动冷却（1–15
     分钟），不重启 Kubo 进程，也不修改远端任何其他成员的 Variable。
  4. **按 PeerID 计数**：健康 Pivot 数量按 PeerID 统计，同一 PeerID 的多个地址不
     重复计为多个 Pivot。
  5. **周期与低健康重发现**：存在健康 Pivot 时，按较长周期（如 2 分钟）重新扫描全
     体成员的 Pivot 声明；无健康 Pivot 时，每个巡检周期触发重发现。冷却到期后，即
     便旧地址未变也允许重新探测（覆盖节点关机后原 IP 重新上线的场景）。
  6. **控制面异常降级**：Variables 暂时不可达时，保留仍属已批准成员的最近已知候
     选并向 `stderr` 输出明确错误，不得把拉取失败当作“候选为空”清空配置。
  7. **成员移除与 epoch 轮换**：重发现前先校验成员资格与 epoch，绝不从陈旧缓存复
     活已排除成员。
- 退出与取消：收到 `SIGINT` / `SIGTERM` 时取消在途请求、排空操作并释放锁，但不
  强制关闭正在运行的 Kubo daemon。

---

## 4. 技术设计方案

### 4.1 控制面数据模型（Profile Variable）

Member Profile Variable 在既有结构上增加可选布尔字段 `pivot`：

```json
{
  "name": "Alice",
  "description": "",
  "pivot": true,
  "addresses": ["/ip4/203.0.113.10/tcp/4001/p2p/12D3KooW..."],
  "updatedAt": "2026-12-01T05:00:00.000Z"
}
```

约束与兼容规则：

- `pivot` 省略或为 `false` 均表示普通节点；仅 `pivot === true` 参与 Pivot 发现。
- `addresses` 上限保持 16 条，每条必须通过 PeerID 绑定校验。
- 手动地址与自动快照合并策略：
  - 用户通过 `swarm profile --address`
    设置的地址保存在本机受保护元数据中作为手动
    提示。
  - Pivot 同步时将“手动提示 + 当前接口快照”去重合并（手动提示优先，总计最多 16
    条）；接口变化时仅替换快照部分，不丢失手动提示。
  - 已有节点首次开启 Pivot 时，将远端 Profile 中原有地址保留为手动提示，避免静默
    丢弃既有人工配置。
  - 仅当计算出的 `pivot` 或 `addresses` 与远端当前值不同时，才执行 CAS 写回。

### 4.2 Kubo 0.43.2 数据面配置映射

对受控 Kubo repo 的 `config` 进行统一收敛，保留 `Identity` 与监听/API/Gateway 端
口不变（不重绑已有节点身份与监听模式）：

| Kubo 配置项                           | Pivot 节点                             | 普通节点                               | 说明                                                      |
| ------------------------------------- | -------------------------------------- | -------------------------------------- | --------------------------------------------------------- |
| `Peering.Peers`                       | `[]`                                   | `[]`                                   | 不再动态写入候选 Pivot；拓扑收敛为纯 `Bootstrap`          |
| `Bootstrap`                           | 其他健康 Pivot 的全部候选地址          | 其他健康 Pivot 的全部候选地址          | 排除自身，字典序稳定排序；在线通过 `bootstrap` RPC 热更新 |
| `Routing.Type`                        | `"dhtserver"`                          | `"dhtclient"`                          | 启用私网双栈 WAN/LAN DHT（传输仍受 `swarm.key` PSK 保护） |
| `Routing.DelegatedRouters`            | `[]`                                   | `[]`                                   | 禁用公共 HTTP 路由                                        |
| `Routing.LoopbackAddressesOnLanDHT`   | `listen === "loopback"`                | `listen === "loopback"`                | 仅回环测试模式开启，支持同机多节点私网路由                |
| `Ipns.DelegatedPublishers`            | `[]`                                   | `[]`                                   | 禁用公共 IPNS 委派发布                                    |
| `AutoConf.Enabled`                    | `false`                                | `false`                                | 禁用公网自动配置                                          |
| `AutoTLS.Enabled`                     | `false`                                | `false`                                | 禁用公共 AutoTLS                                          |
| `AutoNAT.ServiceMode`                 | `"disabled"`                           | `"disabled"`                           | 禁用公共 AutoNAT 服务                                     |
| `Discovery.MDNS.Enabled`              | `false`                                | `false`                                | 保持显式私网发现，不依赖局域网广播                        |
| `Internal.Libp2pForceReachability`    | `"public"`                             | `"private"`                            | 静态角色声明（不随候选列表变化），非公网可达证明          |
| `Internal.NonPublicAddrPublishing`    | `true`                                 | `true`                                 | 允许私网/非公网地址留在签名 peer record 中                |
| `Experimental.Libp2pStreamMounting`   | `true`                                 | `true`                                 | 保障 `/x/ipab-pivot/1.0.0` P2P stream 挂载与转发          |
| `Swarm.EnableHolePunching`            | `false`                                | `false`                                | 不再经由中继协调 NAT 后普通节点间打洞                     |
| `Swarm.RelayClient`                   | `{ Enabled: false, StaticRelays: [] }` | `{ Enabled: false, StaticRelays: [] }` | 移除动态中继候选与 AutoRelay 客户端                       |
| `Swarm.RelayService.Enabled`          | `false`                                | `false`                                | 不再运行 circuit-v2 中继服务（保留其余默认字段）          |
| `Addresses.API` / `Addresses.Gateway` | 回环 + Bearer 鉴权                     | 回环 + Bearer 鉴权                     | 与既有隔离边界完全一致                                    |

### 4.3 运行期 `Bootstrap` 热更新与受控重启边界

在 Kubo 0.43.2 中，`Routing.Type`、`Internal.Libp2pForceReachability`、
`Swarm.RelayService` 与 `Swarm.RelayClient` 属于启动期静态配置，而 `Bootstrap`
支持通过
`/api/v0/bootstrap/list`、`/api/v0/bootstrap/rm`、`/api/v0/bootstrap/add`
在线热更新并同步持久化到 repo `config`。因此节点协调遵循以下规则：

1. 将当前 repo `config` 与目标配置拆分为“启动期静态配置（剥离 `Bootstrap`）”与
   “规范化后的 `Bootstrap` 列表（`null`/`undefined` 归一化为 `[]`）”分别做结构化
   比较，忽略 JSON 对象键顺序。
2. **完全一致时绝不重启也不写盘**：日常巡检无变更时不打断现有连接和 Bitswap 传
   输。
3. **仅 `Bootstrap` 变化且节点在线时（免重启热更新）**：
   - 先使 `node.json` 中的 `topology` 摘要失效；
   - 调用 `bootstrap/list` 与差量 `bootstrap/rm?arg=...` /
     `bootstrap/add?arg=...`
     在线更新（绝不调用 `bootstrap/rm?all=true`，避免短暂清空健康 Pivot 或将
     `config.Bootstrap` 写为 `null`）；
   - 保持 Kubo 进程运行（PID 不变），不中断既有连接、Bitswap 传输或已挂载的
     `/x/ipab-pivot/1.0.0` 监听；
   - 若 RPC 失败，保持 `topology` 摘要失效并显式报错，绝不静默吞错或隐式重启。
4. **存在静态启动配置变更、角色切换或 `epoch` 切换时（受控重启）**：
   - 先验证目标本地 API 的 Bearer 鉴权与 `PeerID` 归属。
   - 仅停止该受控节点，原子写入新 `config`（及轮换后的 `swarm.key`）。
   - 在 repo 离线状态下通过
     `ipfs diag datastore put /local/temp_bootstrap_peers []`
     清空 Kubo 的历史 bootstrap 备份键，避免已移除或旧的备份节点在重启后重新进入
     拨号列表（不影响身份、blockstore 与其他 datastore 键）。
   - 携带 `LIBP2P_FORCE_PNET=1` 重新启动同一受保护 repo 并等待就绪校验。

### 4.4 候选状态机（`PivotCandidates`）

每个 Swarm 在内存中维护一份 `PeerID -> { addresses, failures, retryAt }`
状态表：

- `reconcile(profiles)`：
  - 删除已不在已批准 Pivot 集合中的 PeerID。
  - 若某 PeerID 的规范化地址集合发生变化，直接替换地址并重置 `failures = 0`、
    `retryAt = 0`（立即恢复探测）。
  - 若地址未变化，保留其既有失败计数与冷却截止时间。
- `active(now)`：返回 `addresses.length > 0 && retryAt <= now` 的所有 PeerID。
- `result(id, healthy, now, random)`：
  - `healthy = true`：清零 `failures` 与 `retryAt`。
  - `healthy = false`：`failures++`；当 `failures >= 3` 时计算冷却时间：
    `min(900_000, 60_000 * 2^min(failures - 3, 4)) * (0.8 + random * 0.4)`（1 分钟起
    步、15 分钟封顶，带 ±20% 抖动）。

### 4.5 内容读取补充拨号

本地 Store 未命中块时，保留既有逻辑：

1. 先离线检查 Kubo 本地块缓存，命中时不触发网络拨号。
2. 确认未命中后先给 Bitswap 机会通过既有连接或私网 DHT 获取。
3. 若仍未及时返回，单次内容源最多执行一次有界补充拨号，但拨号目标收敛为**当前未
   连接的已批准 Pivot**（而非全员所有成员）。

### 4.6 CLI 接口契约

- 配置 Pivot 角色：
  ```sh
  ipab config set swarm.pivot true
  ipab config set swarm.pivot false
  ```
- 运行前景协调守护进程：
  ```sh
  ipab daemon
  ipab daemon --swarm work
  ```
- 管理本机手动地址提示：
  ```sh
  ipab --swarm work swarm profile --address /ip4/203.0.113.10/tcp/4001/p2p/PEER_ID
  ```
- 流与退出码约定：
  - `ipab daemon` 不支持 `--json`；运行期日志、探活降级与远端读取错误均输出至
    `stderr`，避免污染脚本 `stdout`。
  - 锁冲突、参数非法或未登记目标 Swarm 时返回非零退出码并给出可操作提示。

---

## 5. 已验证的 Kubo 0.43.2 / libp2p 技术边界

通过阅读 Kubo `v0.43.2`、go-libp2p `v0.52.0` 与 Boxo `v0.43.0` 源码及真实 Kubo
实测，已确认以下关键行为边界，设计和文档必须诚实反映、不得掩盖：

### 5.1 私网下 Hop Relay 服务依赖 Reachability 声明

go-libp2p `relaysvc.RelayManager` 仅在收到 `ReachabilityPublic` 事件时才启动
circuit-v2 hop 服务。私网环境禁用了公共 AutoNAT，若不设置
`Internal.Libp2pForceReachability = "public"`，Pivot 即使配置
`RelayService.Enabled = true` 也不会开启中继服务。同理，普通节点设置 `"private"`
可确定性触发 AutoRelay 申请 reservation。**这只是本机角色声明，不代表节点具备公网
可达性。**

### 5.2 `StaticRelays` 按条目计数

libp2p `EnableAutoRelayWithStaticRelays` 按 `StaticRelays` 数组元素计数而非先按
PeerID 去重。如果把同一 Pivot 的多个地址全部放入
`StaticRelays`，重复条目会占用候
选配额并触发长时间等待。因此 `StaticRelays`
对每个健康 Pivot 只放一条地址，完整多
地址仍通过 `Bootstrap` 写入同一 peerstore。

### 5.3 原生 Kubo Bitswap 不保证纯有限中继传输（重要边界）

- Kubo 0.43.2 的 `RelayService` 始终为 circuit-v2 施加非空 `Limit`（时间与字节上
  限）；将数值设为 `0` 并非“无限制”，而是立即触达 0 字节/0 秒限制。
- Boxo `v0.43.0` 的 Bitswap（`bsnet/ipfs_impl.go`）在调用 `host.NewStream`
  时未传
  入
  `network.WithAllowLimitedConn`，因此在**仅有有限中继连接且未能打洞升级为直连**
  的情况下，Bitswap 块传输会超时失败。
- IPAB **不会**通过伪造超大配额或绕过资源限制来掩盖这一问题。在原生 Kubo 路线
  下，Pivot 与中继负责建立控制面可达与协调 DCUtR 打洞；可靠的内容传输仍要求至少
  存在直连路径或打洞升级成功。若两个节点处于无法打洞的严格 NAT 后（如双对称
  NAT），需要采用能建立直连的覆盖网络/VPN，或由可直达节点承担内容副本/Gateway。

### 5.4 AutoRelay 对非公网中继地址的过滤

go-libp2p circuit-v2 `makeReservationMsg` 默认使用 `manet.IsPublicAddr`
过滤中继返
回的 reservation 地址。因此仅监听 LAN/VPN/回环地址的 Pivot 可以接受 reservation 与
显式 circuit 拨号，但普通客户端不会自动通过 AutoRelay 对外广播非公网中继地址。部
署在公网可达地址上的 Pivot 可避免此过滤，但仍受第 5.3 节 Bitswap 有限流边界约束。

### 5.5 受限中继连接的显式断开

Kubo 0.43.2 的 `swarm/disconnect /p2p/<peerId>` 对仅有受限中继连接的节点会返回
`failure: swarm not connected`，但命令响应仍可为 HTTP 200。需要断开该连接时，
应传入完整的 `/ip4/.../tcp/.../p2p/<pivot>/p2p-circuit/p2p/<peerId>` 地址，
并检查命令结果而不只检查 HTTP 状态。集成测试随后检查实际直连地址与内容字节，
不能将仍停留在中继上的重试当作直连恢复。

### 5.6 纯 Bootstrap 热更新与 `bootstrap/rm?all=true` 边界

- 随着已发布数据统一持久化在 Pivot 节点，IPAB 不再需要发现或通过 circuit-v2
  中继反向拨通 NAT 后面的普通节点；`Peering.Peers` 与
  `Swarm.RelayClient.StaticRelays`
  已从动态拓扑配置中移除，Pivot 与普通节点均统一
  通过 `Bootstrap` 列表维持连通。
- 在 Kubo 0.43.2 中，`/api/v0/bootstrap/add` 与 `/api/v0/bootstrap/rm?arg=...`
  会立即将变更持久化到 repo `config.Bootstrap` 数组（逐项移除最后一个条目后写回
  `[]`），而 `/api/v0/bootstrap/rm?all=true` 会将 `config.Bootstrap` 写为 `null`
  （`bootstrap/list` 返回 `{"Peers":null}`）。IPAB 仅使用差量 `rm`/`add`
  热更新，并在读取与观测校验中将 `null`/`undefined` 防御性归一化为 `[]`。

---

## 6. 验证策略与当前状态

### rc.8 协调升级前提

rc.7 及更早客户端严格拒绝新增 Profile `pivot` 字段，包括 `false`。
因此须先在全部成员设备更新客户端，再激活新组网／daemon；不是仅升级 Pivot。
新客户端读取旧 Profile 时将其视为普通节点，但这不代表旧客户端能读取新 Profile。
升级不换身份／密钥／端口，不自动迁移旧 State，不提供跨版本 Profile fallback。
Pivot 的 TCP 监听须对预期成员来源可达；仅允许一个测试设备的防火墙规则不能
证明其他成员同样可接入。管理 API／Gateway 保持回环，不应为组网而对外开放。

### 6.1 分层验证要求

- **Unit（`unit` 标签）**：
  - `topologyConfig` 配置迁移（清空旧 `Peering.Peers`、禁用公共路由/AutoConf、保
    留 `Identity` 与监听端口、幂等性）。
  - `PivotCandidates` 状态机（按 PeerID 计次、3 次同址失败冷却、指数退避与抖动、
    地址变化立即重置、冷却到期同址可重试、已移除成员不复活）。
  - `swarm.pivot` / `IPAB_SWARM_PIVOT` 配置解析与 `ipab daemon`
    CLI 参数/帮助解析。
- **Mock（`mock` 标签）**：
  - `startNode` 配置变更受控重启、配置不变时不重启、离线清理
    `/local/temp_bootstrap_peers`。
  - Profile 解析兼容（旧 Profile 不隐式开启 Pivot）、手动地址与快照合并、仅变更时
    写回、守护进程锁互斥与取消排空。
- **真实 Kubo 集成测试（`release-e2e` 标签，使用 `loopback` 监听）**：
  - 稀疏拓扑下两个普通节点仅经由 Pivot 与私网 DHT 完成相互发现与直连内容获取。
  - 显式验证 circuit-v2 有限中继连接与 Bitswap 超时边界。
  - 验证无公共网络泄漏与变更重启恢复。
- **跨真实 NAT 验证（手工实验，不以同机测试冒充）**：
  - 在两台位于不同真实 NAT 后的设备与一台公网 Pivot 之间，实测 Pivot 发现、
    reservation、DCUtR 打洞升级、内容传输以及 Pivot 断线/换 IP 后的守护进程自愈。

### 6.2 2026-12-01 接续验证结果与未决事项

本轮已完成 CLI、Swarm 协调逻辑及 Pivot 集成测试的直接审查，并修复两项问题：

1. 集成测试按完整 circuit 地址断开受限中继连接，检查命令结果、实际直连地址，
   并逐字节验证原先超时块的恢复；受限中继阶段只接受明确的超时错误。
2. Kubo 配置改用结构化比较，避免配置 RPC 仅改变 JSON 键顺序时误触发重启；
   mock 回归及真实 Kubo PID 不变断言共同覆盖该行为。

真实 Kubo 测试还覆盖停止后重启同一 repo、保留身份与管理地址，以及重启后从另一
普通节点获取此前不存在于本机的新块。所有测试节点仅监听 loopback，完成后停止
本次创建的节点并清理临时目录；Windows 删除短暂占用文件使用有界重试。

验证记录：

- Pivot/Kubo 定向测试：3 个文件、76 项通过，含真实 Kubo E2E。
- 根 `pnpm check` 通过。
- 完整 `pnpm check-release` 已运行，但**未通过**：CLI 阶段 711 项通过、
  1 项失败、1 项按既有配置跳过。失败是未修改的
  `state-storage.test.ts` 中旧存储恢复用例超过原有 5 秒时限；按原时限单独重跑
  两个旧存储恢复场景均通过，但这不替代完整发布验证。
- 未修改测试时限或覆盖率门槛。由于完整门禁在 CLI 测试阶段停止，不能宣称完整
  覆盖率门禁、后续全部包检查或安装 smoke 已通过。随后经明确授权，将 Pivot
  实现及恢复修复推送到 `origin/main`，准确提交为
  `48fcf2e1803b21ca21f1096cd788e686f6fd1da0`；推送不代表发布门禁已通过。

继续排查发现，Windows 旧库恢复会执行两轮所有权校验／权限修复；分别对应根目录
封闭前后重新检查，每个 PowerShell 进程实测约 0.4–0.9 秒，不能仅为提速删除。
原时限单独复查恢复场景通过，但完整发布验证再次被 Store 的 mixed-codec CAR
集成测试 5 秒超时阻断，该用例单独重跑也超时。SQLite 并发首次打开用例也可超过
同一默认时限，因此不能将阻塞归因于 Pivot 或单一旧库恢复逻辑。

SQLite 并发测试原先在超时后可能仍有本次子进程运行，清理目录会额外报 EPERM。
现已在清理钩子中等待这些子进程全部结束，再有界重试清理本次临时目录；复查仍明确
报告原 5 秒超时，但不再出现附带的 EPERM 清理失败。未增加超时、减少并发场景、
跳过断言或降低覆盖率；发布门禁仍处于阻塞状态。

### 6.3 多设备试验（用户确认）

2026-12-01，使用同一源码提交 `e561ef7` 构建的本机 PC／office Ubuntu 客户端，
用户另行确认 Owner Mac 已升级。Ubuntu 的 UFW 日志明确记录测试 PC 的 TCP
入站被阻断；用户添加指定来源的 Swarm 端口规则后，TCP 与准确 PeerID 拨号通过。
随后为单个 Swarm 显式运行 Pivot 协调进程，验证 Kubo 为 `dhtserver`、
Relay Service 开启、Peering 为空，普通发布者为 `dhtclient` 且仅配置该 Pivot。
角色、身份与端口检查均通过，不安装登录自启。

发布者创建此前不存在的新 Name 与文本内容，并确认 Pivot 本地离线缺失该 payload
根块。用户随后在 Owner Mac 获取并反馈“通了”。这是用户确认的跨设备新内容
获取结果，不是本机缓存测试；未收到 Mac 文件哈希与实际连接路径记录，不能据此
证明内容经纯中继传输、DCUtR 成功或任意跨 NAT 可用，也不代表完整发布门禁成功。
本次未确认的离线旧客户端须升级后再使用，不应将试验视为所有设备已兼容。

### 6.4 rc.8 发布准备状态

CLI／Bundle／Builder 候选版本为 `0.1.0-rc.8`，Store／Web App 分别保持已发布
rc.3／rc.4。开发 Node 经当日官方 index 和 schedule 确认为 26.14.0；
consumer minimum 仍为 22.20.0。Node 26.14.0 与准确 pnpm 11.28.12 下，
冻结安装、根 `check` 和五包 tarball 独立安装 smoke 已通过。

完整发布验证仍未通过：本轮完整检查曾出现多项 Windows 集成超时，以及
`open --help` 示例数量的确定回归；后者已按原最多三条要求修复并定向验证。
Swarm fixture 的清理对短暂文件占用增加有界重试，不增加超时或修改权限断言。
这些修复与通过的日常／smoke 检查不替代最终候选的完整覆盖率与 E2E，
也不能复用 rc.7 或未包含候选改动的 main CI。尚未创建发布标签或发布 npm 包；
须冻结最终 main SHA，取得该 SHA 的全部日常／完整矩阵与聚合检查成功，
再逐包确认 registry 版本、依赖和明确发布授权。

仍需在两台不同真实 NAT 后的设备和公网 Pivot 上执行
第 6.1 节的手工验证。本机回环测试不替代真实 NAT／DCUtR 验证；原生 Kubo
有限中继的 Bitswap 限制仍然存在。

# 调研范围：Kubo 0.43.2 纯 Bootstrap 热更新与拓扑去重启边界

## 已确认的需求前提与架构拍板

基于已接受的 `requirements`（tree ID
`c88f95c91990d995a691b8c3eb5ec81c86673a82`）及用户明确决策：

- **业务拓扑前提**：数据统一存放在 Pivot 节点上，**不再需要发现或通过中继反向拨通 NAT 后面的普通节点**。
- **允许移除中继候选依赖**：允许从动态拓扑配置中移除
  `Swarm.RelayClient.StaticRelays`（并同步调整依赖它的旧测试），聚焦**纯
  `Bootstrap` 热更新**保障：
  1. **Pivot ↔ Pivot 互联**；
  2. **普通节点 → Pivot 连通**。
- **非目标不变**：不在此 Idea 中改动 `/x/ipab-pivot/1.0.0`
  协议监听自愈逻辑，不新增传输协议，不改动控制面 Profile/审批协议格式。

---

## 待查清的关键调研议题

### 1. Kubo 0.43.2 `bootstrap` RPC 热更新与持久化行为

针对受控 Kubo 0.43.2 节点，需通过源码与实测确认以下事实：

- **`/api/v0/bootstrap/list`、`/api/v0/bootstrap/add`、`/api/v0/bootstrap/rm`
  的确切契约**：
  - 参数格式（多个 `arg` 还是单次调用）、返回 JSON 结构、幂等性（重复 `add`
    已有地址或 `rm` 不存在地址是否报错）、空列表（如 `--all`）处理。
  - 调用 `bootstrap/add` 与 `bootstrap/rm` 后，Kubo 是否**立即同步写回 repo
    `config` 文件中的 `Bootstrap`
    字段**，以及写回后的排序/格式化是否会影响后续离线读取与 `config` 比较。
- **运行期生效语义**：
  - `bootstrap/add`
    后 Kubo 是否会立即触发拨号，或依赖后台 bootstrap 定时器；是否需要配合
    `swarm/connect` / 既有 `probePeer` 确保新候选即时建连。
  - `bootstrap/rm`
    后 Kubo 是否仅停止后续自动重连，还是会断开现有连接；候选进入 cooldown 时是否需要额外处理。
- **`/local/temp_bootstrap_peers` 备份键交互**：
  - Kubo 在运行期执行 `bootstrap/rm` 或节点正常关闭时，是否仍会向
    `/local/temp_bootstrap_peers`
    写入旧的 bootstrap 节点，确保离线重启前清空该键的逻辑仍正确无误。

### 2. 移除 `Peering.Peers`（Pivot 侧）后的连接保持与重连边界

当前 [apps/cli/src/kubo-topology.ts](../../../../apps/cli/src/kubo-topology.ts)
在 Pivot 节点上将其他活跃 Pivot 写入 `Peering.Peers`（享受 libp2p
PeeringService 的受保护连接与自动重连）。移除动态 `Peering.Peers` 后，需查清：

- **ConnMgr 剪枝风险**：在默认 Kubo
  `Swarm.ConnMgr`（`LowWater`/`HighWater`）配置下，仅依赖 `Bootstrap`
  连接的 Pivot ↔ Pivot 或普通节点 →
  Pivot 连接在 peer 数量增长时是否可能被 ConnMgr 回收。
- **断线重连时延**：Kubo 内置 bootstrap 守护协程的重连周期与触发阈值（例如
  `MinPeerThreshold`）在私有 Swarm（Pivot 数量较少，如 2–5 个）下是否足够及时；配合
  `ipab daemon` 每 30–45 秒的
  `probePeer`（`swarm/connect`）巡检能否完全覆盖断线恢复。
- **无 `ipab daemon` 时的单次 CLI 命令行为**：普通节点仅执行一次 `ipab get` /
  `ipab search`（调用 `startNode` 激活 Kubo 但不常驻 `ipab daemon`）时，纯
  `Bootstrap` 列表能否可靠完成首连与内容获取。

### 3. 移除 `Swarm.RelayClient.StaticRelays` 后的静态配置收敛

在用户已拍板“不再需要通过中继反向拨通 NAT 后普通节点”的前提下，需查清
`topologyConfig` 中与中继/可达性相关的其余静态配置项在 Kubo
0.43.2 下的最佳取值：

- `Swarm.RelayClient.StaticRelays`：清空为 `[]` 或不再写入动态候选；确认
  `Swarm.RelayClient.Enabled`、`Swarm.RelayService.Enabled`、`Swarm.EnableHolePunching`、`Internal.Libp2pForceReachability`
  与 `Internal.NonPublicAddrPublishing`
  是否保留静态默认值或同步关闭，避免不必要的后台 AutoRelay 扫描日志或资源开销，同时不影响私网 DHT（`Routing.Type: "dhtserver" | "dhtclient"`）与
  `/x/ipab-pivot/1.0.0` P2P stream 挂载。
- `Peering.Peers`：确认统一收敛为 `[]`，并评估
  [apps/cli/src/kubo-peering.ts](../../../../apps/cli/src/kubo-peering.ts) 中
  `persistPeers` / `reconcilePeers` 是否仍有调用方，还是仅保留 `memberPeers` /
  `PeeringPeer` 工具类型。

### 4. `startNode` 配置拆分与免重启热更新设计边界

针对 [apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts) 与
[apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)，需查清：

- **静态启动配置 vs 动态 `Bootstrap` 的比对拆分**：
  - `startNode` 当前直接对整个 `config` 与 `topologyConfig(...)` 做
    `isDeepStrictEqual`；需确认将比较拆分为“静态启动期配置（除 `Bootstrap`
    外）”与“动态 `Bootstrap`
    列表”两层后，哪些变更必须停机重启（`epoch`/`swarm.key`、`pivot`
    角色、`Routing.Type`、`listen`、静态安全项等），哪些变更走运行期 RPC 热更新（仅
    `Bootstrap` 列表变化）。
  - 节点离线启动时仍直接写盘完整 `config`（含最新 `Bootstrap`）并清理
    `/local/temp_bootstrap_peers`。
- **并发、原子性与失败语义**：
  - 热更新 RPC 处于 `withPrivateLock(directory, ...)`
    保护内；需明确热更新中途失败（例如 `bootstrap/rm` 或 `bootstrap/add`
    返回非 2xx / 超时）时，`node.json` 的 `topology`
    摘要是否保持失效（`invalidateTopology`）且向上显式报错，而不是静默成功或隐式重启。
  - 确认 `ipab daemon` 在单次巡检中连续发生候选进出 cooldown 时，不再触发
    `startNode` 的 `stopNode` + 重启，且不触发不必要的 `stopPivotServer` /
    `mountPivotServer` 重建。

### 5. 本地观测与诊断一致性（`swarm-observations.ts`）

当前
[apps/cli/src/swarm-observations.ts](../../../../apps/cli/src/swarm-observations.ts)
的 `readNetworkingSnapshot` 会同时校验受控节点 `config` 中的：

- `config.Bootstrap` 与 `selected` Pivot 的全部地址一致；
- `config.Swarm.RelayClient.StaticRelays` 与 `selected` Pivot 的首条地址一致。

需查清：

- 移除 `StaticRelays` 后，`readNetworkingSnapshot` 应改为仅校验
  `config.Bootstrap`（以及 `Identity.PeerID`、`node.json` 中的 `epoch` 与
  `topology` 摘要），确保 `swarm members` / `swarm status` 在热更新后正确报告
  `current` / `selected` / `cooldown`，不误报
  `Current Bootstrap/StaticRelays differ from the observed applied selection.`。
- 核对错误提示文案与诊断快照结构中是否还有对 `StaticRelays` 的硬编码依赖。

### 6. 受影响源码、文档与单测／E2E 清单

需逐一盘点并确认变更影响面：

- **源码**：
  - [apps/cli/src/kubo-topology.ts](../../../../apps/cli/src/kubo-topology.ts)（`topologyConfig`
    静态/动态拆分与字段收敛）
  - [apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts)（`startNode`
    免重启分支与 `bootstrap/list|add|rm` RPC 封装）
  - [apps/cli/src/kubo-peering.ts](../../../../apps/cli/src/kubo-peering.ts)（核查
    `persistPeers` / `reconcilePeers` 残余引用）
  - [apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)（daemon 巡检注释与调用链路确认）
  - [apps/cli/src/swarm-observations.ts](../../../../apps/cli/src/swarm-observations.ts)（移除
    `StaticRelays` 校验依赖）
- **文档**：
  - [docs/swarm-networking.md](../../../../docs/swarm-networking.md)（更新 4.2 配置映射表、4.3 热更新与重启边界、第 5 节中继/跨 NAT 边界说明及本地观测描述）
- **单元测试与集成/E2E 测试**：
  - [apps/cli/test/kubo-topology.test.ts](../../../../apps/cli/test/kubo-topology.test.ts)（更新
    `topologyConfig` 断言，移除对 `Peering.Peers` / `StaticRelays` 的旧断言）
  - [apps/cli/test/kubo.test.ts](../../../../apps/cli/test/kubo.test.ts)（更新
    `startNode` 重启测试：验证候选变更走 `bootstrap` RPC 热更新且 `pid`
    不变；角色/`epoch`/静态配置变更仍触发受控重启）
  - [apps/cli/test/swarm-workflow-membership.test.ts](../../../../apps/cli/test/swarm-workflow-membership.test.ts)（更新观测校验 fixture，不再依赖
    `StaticRelays`）
  - [apps/cli/test/kubo-pivot-e2e.test.ts](../../../../apps/cli/test/kubo-pivot-e2e.test.ts)（调整原依赖
    `StaticRelays` / 中继反向发现的断言，补充纯 `Bootstrap`
    热更新进出 cooldown 期间 Kubo PID 不变且 Pivot ↔ Pivot / 普通节点 →
    Pivot 连通的真实 Kubo 验证）

---

## 调研产出与退出条件

完成上述调研后，将在 `technical-spec` 阶段输出：

1. Kubo 0.43.2 `bootstrap` RPC 热更新与 `config` 持久化行为的实测证据；
2. 静态启动配置与动态 `Bootstrap` 列表的最终字段映射表及重启判定矩阵；
3. `startNode` 热更新算法、错误处理、观测校验与测试改造方案。

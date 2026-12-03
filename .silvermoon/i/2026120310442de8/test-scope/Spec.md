# 测试范围：Kubo 0.43.2 纯 Bootstrap 热更新与拓扑去重启验证

基于已接受的 `technical-spec`（tree ID
`22b4ae4017b4c083fea461eec72b9121edeec347`），本测试范围界定单元测试、Mock 协调测试与真实 Kubo
0.43.2 E2E 测试的分层覆盖目标、既有测试迁移清单、新增边界用例与质量门禁。

---

## 1. 分层测试范围

### 1.1 单元测试层（`unit` 标签，无外部进程）

- **拓扑配置构造与拆分**（[apps/cli/test/kubo-topology.test.ts](../../../../apps/cli/test/kubo-topology.test.ts)）：
  - 验证 `topologyConfig` 对 Pivot 与普通节点均输出
    `Peering: { Peers: [] }`、`Swarm.EnableHolePunching: false`、`Swarm.RelayClient: { Enabled: false, StaticRelays: [] }`、`Swarm.RelayService.Enabled: false`；
  - 验证 `Internal.Libp2pForceReachability`（Pivot `"public"` / 普通
    `"private"`）、`Internal.NonPublicAddrPublishing: true`、`Experimental.Libp2pStreamMounting: true`
    与 `Routing.Type`（`"dhtserver"` / `"dhtclient"`）保持不变；
  - 验证 `bootstrapAddresses` 对多地址去重与字典序排序、`withoutBootstrap` 剥离
    `Bootstrap` 且不修改原对象。
- **本地观测校验**（[apps/cli/test/swarm-workflow-membership.test.ts](../../../../apps/cli/test/swarm-workflow-membership.test.ts)）：
  - 验证 `readNetworkingSnapshot` 仅基于 `Identity.PeerID`、`node.json` 的
    `epoch`/`topology` 摘要与 `config.Bootstrap` 判定观测新鲜度，不再依赖
    `Swarm.RelayClient.StaticRelays`；
  - 验证 `config.Bootstrap` 为 `null` 或 `undefined` 且 `selected`
    为空时被正确归一化为空集合（判定 `current`），而 `config.Bootstrap` 与
    `selected` 不一致时返回 `stale` 及新错误文案
    `"Current Bootstrap differs from the observed applied selection."`。

### 1.2 Mock 协调层（`unit` 标签，Mock Kubo RPC 与进程派生）

- **`startNode`
  热更新与重启判定矩阵**（[apps/cli/test/kubo.test.ts](../../../../apps/cli/test/kubo.test.ts)）：
  - **免重启热更新**：节点在线时，候选 Pivot 增删、地址变更、全部进入 cooldown（空列表）与退出 cooldown 恢复，仅调用
    `bootstrap/list` 与差量 `bootstrap/rm?arg=...` /
    `bootstrap/add?arg=...`（绝不调用 `bootstrap/rm?all=true`），`ports.spawn`
    次数保持为 `1`（不调用 `shutdown`），`node.json` 的 `topology`
    摘要同步刷新；
  - **空变更幂等**：静态配置与 `Bootstrap`
    均未变化（含 JSON 键序重排、`Bootstrap: null` 与空目标等价）时，不写盘、不调
    `bootstrap/*` RPC、不重启；
  - **RPC 失败闭环**：`bootstrap/list`、`bootstrap/rm` 或 `bootstrap/add`
    返回非 2xx / 非法响应体时，`startNode` 显式抛出 `HostError`，`node.json` 的
    `topology` 摘要保持已失效状态，且不静默回退重启；
  - **受控重启边界**：发生 `pivot` 角色切换、`epoch`
    轮换、或静态启动配置差异（例如旧配置残留 `Peering.Peers` / `StaticRelays` /
    `RelayService.Enabled: true`）时，仍执行 `stopNode`、落盘新
    `config`、离线执行 `diag datastore put /local/temp_bootstrap_peers []`
    并重启，且继续拒绝旧 `epoch` 回滚。

### 1.3 真实 Kubo 0.43.2 集成 / E2E 层（`release-e2e` 标签，真实回环多节点）

- **纯 Bootstrap 拓扑连通与运行期热更新验证**（[apps/cli/test/kubo-pivot-e2e.test.ts](../../../../apps/cli/test/kubo-pivot-e2e.test.ts)）：
  - 启动双 Pivot（Pivot A ↔ Pivot B）与普通节点（Client），使用真实
    `ipfs version 0.43.2` 二进制与独立 `swarm.key` 私网回环模式；
  - 验证纯 `Bootstrap` 配置下 Pivot ↔ Pivot 互联、普通节点 →
    Pivot 连通、私网 DHT `routing/findpeer` 与 Bitswap `block/get` 正常；
  - 在节点在线运行期间，通过 `startNode`
    触发候选 Pivot 移除（模拟进入 cooldown）与重新加入（模拟恢复出 cooldown），断言：
    1. 受控 Kubo 进程 **`pid` 全程不变**；
    2. repo `config` 中的 `Bootstrap` 字段即时反映变更且无 `null` 污染；
    3. 与保留的健康 Pivot 之间的连接与内容读取不被打断；
  - 触发 `pivot` 角色切换或静态配置/`epoch`
    变更，断言 Kubo 按预期受控重启（`pid`
    变化）且重启后仍保持私网鉴权与连通能力。

---

## 2. 需同步更新的旧测试用例清单

| 测试文件                                                                                                       | 原有依赖                                                                         | 调整策略                                                                                     |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [apps/cli/test/kubo-topology.test.ts](../../../../apps/cli/test/kubo-topology.test.ts)                         | 断言 `Peering.Peers`（Pivot 侧）、`StaticRelays`、`RelayService`、`HolePunching` | 改为断言静态收敛值（`Peering.Peers: []`、`RelayClient/RelayService/HolePunching` 关闭）      |
| [apps/cli/test/kubo.test.ts](../../../../apps/cli/test/kubo.test.ts)                                           | 断言候选变化触发 `ports.spawn` 次数递增（重启）及 `StaticRelays` 写入            | 改为断言候选变化走 `bootstrap` RPC 热更新且 `spawn` 不递增；仅静态/角色/`epoch` 变化触发重启 |
| [apps/cli/test/swarm-workflow-membership.test.ts](../../../../apps/cli/test/swarm-workflow-membership.test.ts) | 测试 fixture 写入并依赖 `Swarm.RelayClient.StaticRelays`                         | 移除 `StaticRelays` 依赖，新增 `Bootstrap: null` 与 `Bootstrap` 漂移校验                     |
| [apps/cli/test/kubo-pivot-e2e.test.ts](../../../../apps/cli/test/kubo-pivot-e2e.test.ts)                       | 包含依赖 `StaticRelays` 的 circuit-v2 中继连接与受限中继 Bitswap 超时段落        | 移除中继反向拨通普通节点段落，替换为双 Pivot + 普通节点纯 `Bootstrap` 热更新不重启 E2E       |

注：[apps/cli/test/kubo.test.ts](../../../../apps/cli/test/kubo.test.ts) 中针对
`kubo-peering.ts` 既有导出 `persistPeers` / `reconcilePeers` / `memberPeers`
的单测随导出保留，不删改。

---

## 3. 非测试边界

- **不测试公网/跨 NAT 真实打洞或中继反向拨通普通节点**：已确认数据存放在 Pivot 节点，不再支持该路径。
- **不测试 `/x/ipab-pivot/1.0.0`
  监听自愈与 HTTP 协议逻辑**：属于另一并行 Idea 范围，仅确保本 Idea 改动不破坏既有 P2P
  stream 挂载配置（`Experimental.Libp2pStreamMounting: true`）。
- **不引入新测试框架或外部网络依赖**：全部测试使用现有 Vitest 套件与本地受控 Kubo
  0.43.2 回环节点。

---

## 4. 质量门禁要求

实现与交付阶段须全部实际运行并验证通过：

1. 针对性单测与 Mock 测试：`apps/cli/test/kubo-topology.test.ts`、`apps/cli/test/kubo.test.ts`、`apps/cli/test/swarm-workflow-membership.test.ts`；
2. 真实 Kubo 0.43.2 E2E 测试：`apps/cli/test/kubo-pivot-e2e.test.ts`；
3. 仓库根级质量门禁：`typecheck`、`lint`、`format-check`、`test`
   及覆盖率检查（保持项目既有四个全局覆盖率阈值不被削弱）。

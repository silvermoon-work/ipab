# 测试规格：Kubo 0.43.2 纯 Bootstrap 热更新与拓扑去重启可执行用例

基于已接受的 `test-scope`（tree ID
`75d029b5f5dcc83e1eb1a18d26c9eefc3cfc71c1`）与 `technical-spec`（tree ID
`22b4ae4017b4c083fea461eec72b9121edeec347`），本文档定义可执行测试用例的精确前置条件、输入/Mock 行为、断言与旧测试迁移细节。

---

## 1. 单元测试用例（`apps/cli/test/kubo-topology.test.ts`）

### TC-TOPO-01：`topologyConfig` 静态收敛与纯 `Bootstrap` 输出（迁移已有用例）

- **前置条件**：构造包含旧字段的初始 Kubo config（含
  `Bootstrap: ["public"]`、`Peering: { Peers: [{ ID: "ordinary", Addrs: [] }] }`、`Routing: { Type: "none", Routers: { public: {} } }`、`Swarm: { DisableNatPortMap: true, RelayService: {} }`）。
- **操作**：
  1. 以 `pivot = false`、候选
     `peers = [{ ID: "pivot", Addrs: ["/ip4/8.8.8.8/tcp/4001"] }]`、`loopback = false`
     调用 `topologyConfig`；
  2. 再以 `pivot = true`、`peers = []`、`loopback = true` 以及 `peers = [...]`
     调用 `topologyConfig`。
- **预期断言**：
  - `Identity`、`Addresses` 保持不变；`Routing.Routers` 被移除；
  - `Peering` 无论 Pivot 还是普通节点均为 `{ Peers: [] }`；
  - `Swarm.EnableHolePunching === false`、`Swarm.RelayClient` 为
    `{ Enabled: false, StaticRelays: [] }`、`Swarm.RelayService.Enabled === false`；
  - `Bootstrap` 在有候选时为 `["/ip4/8.8.8.8/tcp/4001/p2p/pivot"]`，无候选时为
    `[]`；
  - `Routing.Type`（`"dhtclient"` /
    `"dhtserver"`）、`Internal.Libp2pForceReachability`（`"private"` /
    `"public"`）、`Internal.NonPublicAddrPublishing: true`、`Experimental.Libp2pStreamMounting: true`
    保持预期值；
  - 重复调用幂等。

### TC-TOPO-02：`bootstrapAddresses` 与 `withoutBootstrap` 辅助函数（新增）

- **输入**：包含重复地址与乱序 PeerID/地址的 `PeeringPeer[]`；包含 `Bootstrap`
  与其他键的配置对象。
- **预期断言**：
  - `bootstrapAddresses` 返回去重且按字典序排序的 `<addr>/p2p/<ID>` 列表；
  - `withoutBootstrap` 返回不含 `Bootstrap` 键的副本且不修改原对象。

---

## 2. Mock 协调层测试用例（`apps/cli/test/kubo.test.ts`）

### TC-NODE-01：在线候选变更走 `bootstrap` RPC 热更新，不重启 Kubo（迁移并扩展原 `startNode` 重启测试）

- **前置条件**：Mock `ports.fetch` 支持
  `/api/v0/id`、`/api/v0/shutdown`、`/api/v0/bootstrap/list`、`/api/v0/bootstrap/add`、`/api/v0/bootstrap/rm`（其中
  `add`/`rm` 同步更新 repo `config` 中的 `Bootstrap` 字段，还原 Kubo
  0.43.2 真实行为）。
- **操作与预期断言**：
  1. 首次 `start([peer])`：离线写盘启动，`ports.spawn` 次数为 `1`；`config` 满足
     `Peering: { Peers: [] }`、`Bootstrap: ["/ip4/10.0.0.1/tcp/4001/p2p/Other"]`、`Swarm.RelayClient: { Enabled: false, StaticRelays: [] }`、`Swarm.RelayService.Enabled: false`、`Swarm.EnableHolePunching: false`；`node.json`
     的 `topology` 与返回值一致。
  2. 再次 `start([peer])` 及仅重排 `config.Routing` 键序后再
     `start([peer])`：`ports.spawn` 仍为 `1`，不调用 `bootstrap/add` 或
     `bootstrap/rm`。
  3. 候选地址变更 `start([changed])`：仅通过 `bootstrap/list` + `bootstrap/add`
     热更新新增地址；`ports.spawn` 仍为 `1`（不调用 `shutdown`）；repo
     `config.Bootstrap` 包含完整新列表；`node.json.topology` 刷新。
  4. 候选清空 `start([])`（模拟进入 cooldown）：通过 `bootstrap/list` + 差量
     `bootstrap/rm?arg=...` 移除全部地址，**绝不调用 `all=true`**；`ports.spawn`
     仍为 `1`；`config.Bootstrap` 为 `[]`。
  5. 再次 `start([peer])`（模拟退出 cooldown）：通过 `bootstrap/list` +
     `bootstrap/add` 恢复；`ports.spawn` 仍为 `1`。
  6. 角色切换
     `start([], 1, true)`：静态配置变化（`Routing.Type: "dhtserver"`、`Libp2pForceReachability: "public"`），触发受控重启（`ports.spawn`
     增至 `2`），离线执行 `diag datastore put /local/temp_bootstrap_peers []`。
  7. `epoch` 升级 `start([peer], 2)`：触发受控重启（`ports.spawn` 增至
     `3`）；随后 `start([peer], 1)` 拒绝旧 epoch 回滚。
  8. 离线 `diag` 失败时（如触发静态/epoch 重启失败）：抛错且清除 `node.json` 的
     `topology`。

### TC-NODE-02：在线 `bootstrap` RPC 热更新失败不静默重启且清除 `topology`（新增）

- **前置条件**：节点已在线运行（`ports.spawn` 为 `1`），Mock
  `bootstrap/add`（以及另一子断言 `bootstrap/list` 返回非法 JSON 或 HTTP
  500）失败。
- **操作**：调用 `start([changed])` 触发在线 `Bootstrap` 热更新。
- **预期断言**：
  - `startNode` 抛出包含
    `Owned Kubo bootstrap reconciliation failed`（或非法响应提示）的
    `HostError`；
  - `ports.spawn` 仍为 `1`（未调用 `shutdown` 或重启）；
  - `node.json` 中不包含 `topology` 字段（摘要保持失效）。

### TC-NODE-03：离线配置 `Bootstrap: null` 与空目标等价及静态迁移重启（新增）

- **前置条件**：节点在线，repo `config` 中 `Bootstrap` 为 `null`（模拟旧
  `rm?all=true` 残留），静态配置与当前一致。
- **操作**：调用 `start([])`。
- **预期断言**：`normalizeAddresses(null)` 与 `[]` 等价，不触发写盘、不调
  `bootstrap/*` RPC、不重启。

---

## 3. 本地观测测试用例（`apps/cli/test/swarm-workflow-membership.test.ts`）

### TC-OBS-01：观测校验不依赖 `StaticRelays` 且兼容 `Bootstrap: null`（迁移并扩展）

- **前置条件**：构造受控节点 `repo/config` 仅含 `Identity` 与 `Bootstrap`（不含
  `Swarm.RelayClient.StaticRelays`）。
- **操作与预期断言**：
  1. `selected: true` 且 `config.Bootstrap = [address]`：`swarmMembers` 返回
     `localStatus: "selected"`，`swarmNetworking` 返回
     `daemon.status: "current"`；
  2. `selected: false`（cooldown）且 `config.Bootstrap = null`：`swarmMembers`
     返回 `localStatus: "cooldown"`，`swarmNetworking` 仍返回
     `daemon.status: "current"`；
  3. `config.Bootstrap` 与 `selected` 不一致时：`swarmNetworking` 返回
     `daemon.status: "stale"` 且错误信息包含
     `"Current Bootstrap differs from the observed applied selection."`。

---

## 4. 真实 Kubo 0.43.2 E2E 测试用例（`apps/cli/test/kubo-pivot-e2e.test.ts`）

### TC-E2E-01：双 Pivot + 普通节点纯 Bootstrap 连通与运行期热更新免重启（迁移改造）

- **前置条件**：使用真实受控 `ipfs version 0.43.2`
  二进制，启动 3 个隔离回环节点：Pivot A（`pivot: true`）、Pivot
  B（`pivot: true`，初始 `Bootstrap` 指向 Pivot
  A）、Client（`pivot: false`，初始 `Bootstrap` 指向 Pivot A 与 Pivot
  B），共用独立 `swarm.key`。
- **操作与预期断言**：
  1. **静态配置与私网鉴权校验**：所有节点 repo `config` 均满足
     `Peering: { Peers: [] }`、`Swarm.RelayClient: { Enabled: false, StaticRelays: [] }`、`Swarm.RelayService.Enabled: false`、`Swarm.EnableHolePunching: false`、`AutoConf.Enabled: false`、`Routing.Type`
     对应 `dhtserver`/`dhtclient`，未携带 Bearer token 的 API 请求返回 `403`。
  2. **Pivot ↔ Pivot 与 Client → Pivot 连通及内容传输**：
     - `probePeer(pivotB, pivotA)` 与 `probePeer(client, pivotA/pivotB)` 返回
       `true`；
     - 在 Pivot A 写入 raw block 并 `routing/provide`，Pivot
       B 与 Client 均可通过 `block/get` 读回精确字节；
     - 在 Pivot B 写入另一 raw block，Client 通过私网 DHT 发现并 `block/get`
       读回精确字节。
  3. **运行期热更新（模拟 Pivot B 进入 cooldown
     → 恢复出 cooldown），进程 PID 全程不变**：
     - 记录 Client 当前 `pidBefore = client.pid`；
     - 调用 `startNode(..., peers: [pivotA])` 移除 Pivot B：断言返回
       `pid === pidBefore`，repo `config.Bootstrap` 仅含 Pivot
       A 地址（不含 Pivot B 且非 `null`），Client 仍可从 Pivot A 正常读取新块；
     - 调用 `startNode(..., peers: [])` 清空候选：断言返回
       `pid === pidBefore`，repo `config.Bootstrap` 为 `[]`；
     - 调用 `startNode(..., peers: [pivotA, pivotB])` 恢复 Pivot B：断言返回
       `pid === pidBefore`，repo `config.Bootstrap` 同时包含 Pivot A 与 Pivot
       B 地址。
  4. **角色切换 / 重启边界校验**：
     - 调用 `startNode` 将 Client 切换为 `pivot: true`（静态配置变化）：断言返回
       `pid !== pidBefore`（受控重启），repo
       `config.Routing.Type === "dhtserver"`，且重启后仍保持同一 `api`/`repo`
       并能正常从 Pivot A 读取新块。

---

## 5. 执行与验收命令

1. 定向单测与 Mock 测试：`pnpm --filter @ipab/cli exec vitest run test/kubo-topology.test.ts test/kubo.test.ts test/swarm-workflow-membership.test.ts`
2. 真实 Kubo 0.43.2
   E2E 测试：`pnpm --filter @ipab/cli exec vitest run test/kubo-pivot-e2e.test.ts`
3. 根级完整门禁：`pnpm check`（含全仓
   `typecheck`、`lint`、`format-check`、`test` 与覆盖率门禁，含 `@ipab/cli`
   90% 门槛）

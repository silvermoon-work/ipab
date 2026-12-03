# 技术规格：Kubo 0.43.2 纯 Bootstrap 热更新与拓扑去重启设计

## 1. 调研实测结论（Kubo 0.43.2）

针对本机托管的
`ipfs version 0.43.2`（`%LOCALAPPDATA%\ipab\kubo-bin\ipfs.exe`）执行临时回环私网 repo 实测，并结合现有代码（[kubo-topology.ts](../../../../apps/cli/src/kubo-topology.ts)、[kubo.ts](../../../../apps/cli/src/kubo.ts)、[kubo-peering.ts](../../../../apps/cli/src/kubo-peering.ts)、[swarm.ts](../../../../apps/cli/src/swarm.ts)、[swarm-observations.ts](../../../../apps/cli/src/swarm-observations.ts)）核查，确认以下关键事实：

### 1.1 `bootstrap` RPC 契约与持久化行为

1. **查询 `POST /api/v0/bootstrap/list`**：
   - 列表非空时返回 `200 OK` 与 `{"Peers":["/ip4/.../p2p/..."]}`；
   - 初始空列表返回 `{"Peers":[]}`；若曾执行 `bootstrap/rm?all=true`，返回
     **`{"Peers":null}`**。
2. **增量新增 `POST /api/v0/bootstrap/add?arg=<addr1>&arg=<addr2>...`**：
   - 支持单次传入多个 `arg`；重复添加已存在地址时幂等返回
     `200 OK`，不会在列表中产生重复项；
   - **立即同步写回 repo `config` 文件的 `Bootstrap` 数组**。
3. **增量移除 `POST /api/v0/bootstrap/rm?arg=<addr1>&arg=<addr2>...`**：
   - 支持单次传入多个 `arg`；移除不存在的地址时幂等返回
     `200 OK`（`{"Peers":[]}`）；
   - 移除最后一个地址时，repo `config` 的 `Bootstrap` 字段写回 **`[]`**；
   - 若调用 `bootstrap/rm?all=true`，repo `config` 的 `Bootstrap` 字段会被写回
     **`null`**。
   - 因此热更新必须采用**差量 `rm` + `add`**，绝不调用
     `rm?all=true`（既避免短暂清空健康 Pivot，又避免把 `Bootstrap` 写成
     `null`）；同时所有读取/比较 `config.Bootstrap` 的代码都应防御性地将
     `null`/`undefined` 归一化为 `[]`。
4. **配置序列化键序**：
   - Kubo 写回 `config` 时会按 Go
     struct 字段序重排 JSON 键顺序；因此静态配置比较必须继续使用忽略对象键序的结构化深度比较（`isDeepStrictEqual`），不得使用原始 JSON 字符串比较。
5. **`/local/temp_bootstrap_peers` 交互**：
   - 节点在线通过 `bootstrap/rm` 移除地址并正常 `shutdown`
     后，`/local/temp_bootstrap_peers` 键不存在（无残留）；但保留离线启动前
     `ipfs diag datastore put /local/temp_bootstrap_peers []`
     清理步骤，继续防御异常崩溃或旧版本遗留备份复活已移除候选。

### 1.2 移除 `Peering.Peers` 与 `StaticRelays` 后的连通边界

基于用户拍板（**数据都存在 Pivot 节点上，不再需要发现或通过中继反向拨通 NAT 后面的普通节点**）：

- **Pivot ↔ Pivot 互联与普通节点 → Pivot 连通**：
  - 仅依赖活跃候选 Pivot 的 `Bootstrap` 列表：
    1. Kubo 内置 bootstrap 协程在节点启动及运行期持续维持对 `Bootstrap`
       列表的连接；
    2. `ipab daemon` 每 30–45 秒对所有活跃候选执行
       `probePeer`（`swarm/connect`），既完成健康探测又主动修复瞬时断连或 ConnMgr 回收的连接；
    3. 无 daemon 的单次 CLI 命令（如 `ipab get` /
       `ipab search`）在本地未命中或查询远端 Pivot 时，既有 `readWithPeers` 与
       `queryRemotePivotSearch` 均自带针对已批准 Pivot 的显式 `swarm/connect` /
       `probePeer` 补充拨号。
  - 因此移除 Pivot 侧动态 `Peering.Peers` 不会破坏 Pivot ↔ Pivot 或普通节点 →
    Pivot 连通性。
- **移除 `StaticRelays` 与中继配置收敛**：
  - 不再需要普通节点在 Pivot 上申请 circuit-v2
    reservation 或通过中继反向拨通 NAT 后普通节点；
  - 可将 `Swarm.RelayClient` 收敛为
    `{ Enabled: false, StaticRelays: [] }`、`Swarm.RelayService.Enabled` 收敛为
    `false`、`Swarm.EnableHolePunching` 收敛为 `false`、`Peering.Peers`
    统一收敛为 `[]`；
  - 保留私网 DHT（Pivot: `Routing.Type = "dhtserver"`，普通节点:
    `"dhtclient"`，`Routing.LoopbackAddressesOnLanDHT = loopback`）、`Internal.NonPublicAddrPublishing = true`
    与 `Experimental.Libp2pStreamMounting = true`（保障 `/x/ipab-pivot/1.0.0`
    写入回执与搜索服务）。

---

## 2. 最终 Kubo 0.43.2 配置映射表

将受控 Kubo
repo 的配置明确划分为**启动期静态配置**（变更时触发受控停机重启）与**运行期动态配置**（运行中通过 RPC 热更新，不重启进程）：

### 2.1 启动期静态配置（`staticTopologyConfig` / 非 `Bootstrap` 字段）

| Kubo 配置项                         | Pivot 节点                             | 普通节点                               | 变更行为 | 说明                                             |
| ----------------------------------- | -------------------------------------- | -------------------------------------- | -------- | ------------------------------------------------ |
| `Peering.Peers`                     | `[]`                                   | `[]`                                   | 重启生效 | 不再动态写入 Pivot 候选                          |
| `Routing.Type`                      | `"dhtserver"`                          | `"dhtclient"`                          | 重启生效 | 私网 DHT 角色（仍受 `swarm.key` PSK 隔离）       |
| `Routing.DelegatedRouters`          | `[]`                                   | `[]`                                   | 重启生效 | 禁用公共 HTTP 路由                               |
| `Routing.LoopbackAddressesOnLanDHT` | `listen === "loopback"`                | `listen === "loopback"`                | 重启生效 | 仅回环测试模式开启                               |
| `Ipns.DelegatedPublishers`          | `[]`                                   | `[]`                                   | 重启生效 | 禁用公共 IPNS 委派发布                           |
| `AutoConf.Enabled`                  | `false`                                | `false`                                | 重启生效 | 禁用公网自动配置                                 |
| `AutoTLS.Enabled`                   | `false`                                | `false`                                | 重启生效 | 禁用公共 AutoTLS                                 |
| `AutoNAT.ServiceMode`               | `"disabled"`                           | `"disabled"`                           | 重启生效 | 禁用公共 AutoNAT                                 |
| `Discovery.MDNS.Enabled`            | `false`                                | `false`                                | 重启生效 | 禁用局域网 mDNS 广播                             |
| `Internal.Libp2pForceReachability`  | `"public"`                             | `"private"`                            | 重启生效 | 保留静态角色声明（无动态候选依赖，不随抖动变化） |
| `Internal.NonPublicAddrPublishing`  | `true`                                 | `true`                                 | 重启生效 | 允许私网地址保留在签名 peer record 中            |
| `Experimental.Libp2pStreamMounting` | `true`                                 | `true`                                 | 重启生效 | 保障 `/x/ipab-pivot/1.0.0` 挂载与转发            |
| `Swarm.EnableHolePunching`          | `false`                                | `false`                                | 重启生效 | 不再经由中继协调 NAT 后普通节点间打洞            |
| `Swarm.RelayClient`                 | `{ Enabled: false, StaticRelays: [] }` | `{ Enabled: false, StaticRelays: [] }` | 重启生效 | 移除静态中继候选与 AutoRelay 客户端              |
| `Swarm.RelayService.Enabled`        | `false`                                | `false`                                | 重启生效 | 不再运行 circuit-v2 中继服务（保留其余默认字段） |

### 2.2 运行期动态配置（`Bootstrap`）

| Kubo 配置项 | Pivot 节点                    | 普通节点                      | 变更行为                      | 说明                             |
| ----------- | ----------------------------- | ----------------------------- | ----------------------------- | -------------------------------- |
| `Bootstrap` | 其他活跃 Pivot 的全部候选地址 | 其他活跃 Pivot 的全部候选地址 | **在线 RPC 热更新（免重启）** | 排除自身，去重并按字典序稳定排序 |

---

## 3. `startNode` 重启判定矩阵与热更新算法

### 3.1 重启判定矩阵

| 变更场景                                                                      | 节点状态  | 处理路径                                                                             | 是否重启 Kubo      |
| ----------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------ | ------------------ |
| 候选 Pivot 增删、地址更新、进出 cooldown                                      | 在线      | `reconcileBootstrap`（`bootstrap/list` → 差量 `rm` / `add`）                         | **否（PID 不变）** |
| 静态配置与 `Bootstrap` 均无变化（含 JSON 键序重排）                           | 在线      | 无操作（仅同步缺失的 `node.json` 摘要）                                              | **否**             |
| Swarm `epoch` / `swarm.key` 轮换                                              | 在线/离线 | `invalidateTopology` → `stopNode` → 写新 `swarm.key` 与 `config` → 离线清备份 → 重启 | **是**             |
| `pivot` 角色切换（`true` ↔ `false`）                                          | 在线      | 静态配置变化（`Routing.Type` / `Libp2pForceReachability`）→ 停机写盘重启             | **是**             |
| 静态启动配置迁移（旧版 `Peering.Peers` / `StaticRelays` / `RelayService` 等） | 在线      | 静态配置变化 → 停机写盘重启（一次性迁移，迁移后不再因候选抖动重启）                  | **是（仅一次）**   |
| 节点尚未启动（冷启动 / 崩溃后恢复）                                           | 离线      | 若 `config` 变化则写盘 → 离线清 `/local/temp_bootstrap_peers` → 启动                 | **冷启动**         |

### 3.2 模块与函数设计

1. **[apps/cli/src/kubo-topology.ts](../../../../apps/cli/src/kubo-topology.ts)**：
   - 新增辅助函数
     `bootstrapAddresses(peers: readonly PeeringPeer[]): string[]`，提取并按字典序排序所有
     `${address}/p2p/${ID}`（去重）。
   - 新增辅助函数
     `withoutBootstrap(config: Record<string, unknown>): Record<string, unknown>`，返回剥离
     `Bootstrap` 键的浅拷贝，供 `startNode` 做静态配置深度比较。
   - 更新 `topologyConfig(config, pivot, peers, loopback)`：
     - `Bootstrap: bootstrapAddresses(peers)`；
     - `Peering: { Peers: [] }`；
     - `Swarm.EnableHolePunching: false`；
     - `Swarm.RelayClient: { Enabled: false, StaticRelays: [] }`；
     - `Swarm.RelayService: { ...object(swarm.RelayService ?? {}, "Kubo relay service"), Enabled: false }`；
     - 保留其余静态项不变。

2. **[apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts)**：
   - 新增内部辅助函数 `normalizeAddresses(value: unknown): string[] | null`：
     - `value === null || value === undefined` 返回 `[]`；
     - 非数组或含非字符串元素返回 `null`（触发校验失败或按需同步）；
     - 否则返回 `[...new Set(value)].sort()`。
   - 新增内部函数
     `reconcileBootstrap(node: KuboNode, desired: readonly string[], signal?: AbortSignal): Promise<void>`：
     1. 调用 `rpc(node, "bootstrap/list", signal, 5_000)`；非 `2xx` 抛出
        `HostError("Owned Kubo bootstrap reconciliation failed ...")`。
     2. 解析响应 JSON，读取 `Peers`（`null`/`undefined` 视作
        `[]`，非数组或非法元素抛 `HostError`），构造 `actualSet` 与
        `desiredSet`。
     3. 计算 `toRemove = actual.filter((addr) => !desiredSet.has(addr))` 与
        `toAdd = desired.filter((addr) => !actualSet.has(addr))`。
     4. 若 `toRemove.length > 0`：调用
        `rpc(node, \`bootstrap/rm?${toRemove.map((a) =>
        \`arg=${encodeURIComponent(a)}\`).join("&")}\`, signal,
        5_000)`并校验`response.ok`（取消或消耗 body）。
     5. 若 `toAdd.length > 0`：调用 `rpc(node, \`bootstrap/add?${toAdd.map((a)
        => \`arg=${encodeURIComponent(a)}\`).join("&")}\`, signal,
        5_000)`并校验`response.ok`。
     6. 任一步失败均立即抛出 `HostError`，绝不静默吞错或隐式触发 `stopNode`
        重启。
   - 更新 `startNode` 协调流程（在 `withPrivateLock(directory, ...)` 内）：
     1. `epoch` 检查与防回滚逻辑不变；`epoch` 变化时仍执行
        `invalidateTopology()` + `stopNode(node)`。
     2. 读取受保护 repo `config` 并生成
        `nextConfig = topologyConfig(config, pivot, desired, listen === "loopback")`。
     3. 比较静态配置：`staticChanged = !isDeepStrictEqual(withoutBootstrap(config), withoutBootstrap(nextConfig))`。
     4. 比较规范化后的
        `Bootstrap`：`currentBootstrap = normalizeAddresses(config.Bootstrap)`；`desiredBootstrap = nextConfig.Bootstrap as string[]`；`bootstrapChanged = currentBootstrap === null || !isDeepStrictEqual(currentBootstrap, desiredBootstrap)`。
     5. 分支执行：
        - **静态配置变更（`staticChanged`）**：`await invalidateTopology()`；若
          `online` 则
          `await stopNode(node); online = false`；`await writePrivate(node.repo, "config", nextConfig)`。
        - **仅 `Bootstrap`
          变更且节点离线（`!staticChanged && bootstrapChanged && !online`）**：`await invalidateTopology()`；`await writePrivate(node.repo, "config", nextConfig)`。
        - **仅 `Bootstrap`
          变更且节点在线（`!staticChanged && bootstrapChanged && online`）**：`await invalidateTopology()`；`await reconcileBootstrap(node, desiredBootstrap, signal)`（节点保持运行，不改变
          `pid`）。
        - **两者均无变更**：不写盘、不调 RPC、不重启。
     6. 若 `!online`，保持既有离线清 `/local/temp_bootstrap_peers`、写
        `swarm.key`（若 `epoch` 变）与启动 daemon 流程不变。
     7. 全部完成后计算并持久化
        `record.topology`（`sha256({ self, pivot, peers })`）与 `record.epoch`。

3. **[apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)**：
   - `ipab daemon` 巡检循环调用 `startNode(...)` 的签名与入参保持不变；由于
     `startNode` 在仅 `peers` 变化时不再重启 Kubo，`session.node.api`
     与进程均保持连续，既有 Pivot HTTP server 挂载也不受打断。
   - 更新第 2423 行附近关于“Startup-captured relay/bootstrap
     options”的过时注释，使其准确描述运行期 `Bootstrap` 热更新语义。

4. **[apps/cli/src/kubo-peering.ts](../../../../apps/cli/src/kubo-peering.ts)**：
   - 保留 `PeeringPeer`、`memberPeers`、`peerArguments`（`swarm.ts` 与 `kubo.ts`
     持续使用）。
   - `persistPeers` 与 `reconcilePeers` 当前在 `src/` 中无任何生产调用方，仅由
     [kubo.test.ts](../../../../apps/cli/test/kubo.test.ts)
     直接测试；本方案默认保留该文件最小改动（不删除已有工具函数，避免无关 diff），待后续按需清理。

---

## 4. 本地观测与诊断一致性（`swarm-observations.ts`）

更新
[apps/cli/src/swarm-observations.ts](../../../../apps/cli/src/swarm-observations.ts)：

1. `sameAddresses(value: unknown, expected: readonly string[]): boolean`：
   - 当 `value === null || value === undefined` 时返回
     `expected.length === 0`（兼容 Kubo `Bootstrap: null`）；
   - 否则保持数组全字符串检查与排序后比对。
2. `readNetworkingSnapshot`：
   - 移除对 `config.Swarm.RelayClient.StaticRelays` 的解析与比对；
   - 仅校验 `config` 存在、`Identity.PeerID === peerId` 与
     `sameAddresses(config.Bootstrap, bootstrap)`；
   - 不一致时的错误文案更新为
     `"Current Bootstrap differs from the observed applied selection."`。

---

## 5. 文档与测试改造方案

### 5.1 文档更新

更新 [docs/swarm-networking.md](../../../../docs/swarm-networking.md)：

- **Local Pivot visibility 节**：将“Bootstrap/StaticRelays”表述收敛为
  `Bootstrap`。
- **第 2、3、4 节**：更新设计原则、Pivot 发现描述、4.2 配置映射表与 4.3 启动期重启 / 运行期
  `Bootstrap` 热更新规则。
- **第 5 节**：精简并如实说明当前架构边界（数据统一存放在 Pivot，不再维护
  `Peering.Peers` 与
  `StaticRelays`，不再经由中继反向拨通 NAT 后普通节点；保留 Kubo 0.43.2
  `bootstrap/rm?all=true` 写 `null` 及 `/local/temp_bootstrap_peers`
  的实测边界记录）。

### 5.2 单元测试与真实 Kubo E2E 测试

1. **[apps/cli/test/kubo-topology.test.ts](../../../../apps/cli/test/kubo-topology.test.ts)**：
   - 更新 `topologyConfig` 断言：`Peering.Peers` 始终为
     `[]`、`Swarm.RelayClient` 为
     `{ Enabled: false, StaticRelays: [] }`、`Swarm.RelayService.Enabled` 为
     `false`、`Swarm.EnableHolePunching` 为 `false`、`Bootstrap`
     仅包含活跃 Pivot 地址；
   - 补充 `bootstrapAddresses` 与 `withoutBootstrap` 单元测试。
2. **[apps/cli/test/kubo.test.ts](../../../../apps/cli/test/kubo.test.ts)**：
   - 改造 `startNode` 拓扑测试：
     - 首次启动后，候选列表增删改（包括清空为空列表、恢复活跃）均通过
       `bootstrap/list` + `bootstrap/rm` + `bootstrap/add`
       RPC 热更新，`ports.spawn` 调用次数保持为 `1`（不重启），且 `node.json` 的
       `topology` 摘要同步更新；
     - 模拟 `bootstrap/add` 或 `bootstrap/rm` 返回非 200 时，`startNode` 抛错且
       `node.json` 的 `topology` 摘要被清除，且不调用 `shutdown` / `spawn`；
     - `pivot` 角色切换、`epoch` 轮换与静态配置差异仍触发受控重启与离线
       `diag datastore put /local/temp_bootstrap_peers []`。
3. **[apps/cli/test/swarm-workflow-membership.test.ts](../../../../apps/cli/test/swarm-workflow-membership.test.ts)**：
   - 移除测试 fixture 中对 `Swarm.RelayClient.StaticRelays` 的断言依赖；
   - 补充 `config.Bootstrap = null` 时 `selected = []` 仍被判定为 `current`、而
     `config.Bootstrap` 漂移时仍正确报 `stale` 的验证。
4. **[apps/cli/test/kubo-pivot-e2e.test.ts](../../../../apps/cli/test/kubo-pivot-e2e.test.ts)**：
   - 移除原依赖 `StaticRelays` 与 circuit-v2 中继反向拨号普通节点的测试段落；
   - 新增/强化真实 Kubo 0.43.2 进程 E2E 场景：
     - 双 Pivot（Pivot A ↔ Pivot B）+ 普通节点，通过纯 `Bootstrap`
       建连并验证私网 DHT 发现与 Bitswap 内容获取；
     - 运行中通过 `startNode` 模拟候选 Pivot 进入 cooldown（从 `Bootstrap`
       移除）与恢复出 cooldown（重新加入 `Bootstrap`），断言 Kubo 进程 **`pid`
       全程不变**、repo `config.Bootstrap`
       即时同步、且已有健康 Pivot 的连接与块读取不被打断；
     - 切换 `pivot` 角色或变更 `epoch` 时，断言 Kubo 仍受控重启（`pid` 变化）。

---

## 6. 关键设计取舍（供审核确认）

1. **`Swarm.RelayService.Enabled` / `Swarm.RelayClient.Enabled` /
   `Swarm.EnableHolePunching`
   同步关闭**：基于用户已拍板“数据都在 Pivot、无需通过中继反向拨通 NAT 后普通节点”，将三项中继/打洞静态配置统一设为
   `false` 并清空
   `StaticRelays: []`，避免无意义的后台 AutoRelay/hop 开销；首次升级到该配置会触发一次静态配置迁移重启，此后日常候选变动全部免重启。
2. **`Internal.Libp2pForceReachability` 保留静态角色声明**：Pivot 保留
   `"public"`、普通节点保留
   `"private"`，不随候选列表变化，因此不会引发任何日常重启，同时保持与既有私网 DHT
   / peer record 行为兼容。
3. **保留 `kubo-peering.ts` 既有导出**：暂不删除已无生产调用的 `persistPeers` /
   `reconcilePeers`，以控制改动面聚焦本 Idea 目标。

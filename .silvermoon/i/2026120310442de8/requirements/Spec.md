# 需求规格：Kubo 拓扑调整改用 Bootstrap 热更新，避免不必要的进程重启

## 问题背景

当前 [apps/cli/src/kubo-topology.ts](../../../../apps/cli/src/kubo-topology.ts)
中的 `topologyConfig` 将活跃候选 Pivot 同时写入受控 Kubo 节点配置的三处字段：

- `Bootstrap`（Pivot 与普通节点均写入全部活跃候选 Pivot 的完整地址集合）；
- `Peering.Peers`（仅 Pivot 节点写入其他活跃候选 Pivot）；
- `Swarm.RelayClient.StaticRelays`（Pivot 与普通节点均按每个活跃候选 Pivot 取首条地址写入）。

由于 `Peering.Peers` 与 `Swarm.RelayClient.StaticRelays` 在 Kubo
0.43.2 中属于启动期捕获配置，[apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts)
中的 `startNode` 会在 `isDeepStrictEqual(config, nextConfig)` 不一致时，先
`stopNode` 停机、落盘新 `config`、离线清空
`/local/temp_bootstrap_peers`，再重启整个 Kubo 进程。

在 `ipab daemon`
的周期性巡检中（[apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)），只要任意候选 Pivot 探测失败达到阈值进入 cooldown、cooldown 到期恢复活跃、新增/移除 Pivot 或其公告地址发生变化，`session.candidates.active()`
就会变化并触发 `startNode`
重启 Kubo。这种日常拓扑抖动引发的进程重启会带来以下问题：

1. 打断所有已建立的正常 libp2p 连接与正在进行的 Bitswap 块传输；
2. 清空 Kubo 内存中的运行态（包括已挂载的 `/x/ipab-pivot/1.0.0` P2P
   stream 监听），在频繁抖动时直接影响 Pivot 写入回执与搜索服务可用性；
3. 放大单点候选故障的连锁影响：一个不可达的候选 Pivot 反而导致健康节点反复重启。

与此同时，[docs/swarm-networking.md](../../../../docs/swarm-networking.md)
已明确记录 Kubo
0.43.2 的原生中继边界：原生 Bitswap 并不保证纯有限 circuit-v2 中继传输，且非公网地址会受 AutoRelay 过滤；因此需要重新审视在当前“保障 Pivot
↔ Pivot 互联以及普通节点 →
Pivot 连通”的核心目标下，是否仍有必要将动态 Pivot 候选写入启动期配置
`Peering.Peers` 与 `Swarm.RelayClient.StaticRelays`。

## 预期目标

1. **可行性评估与拓扑收敛**：评估在“保障 Pivot ↔ Pivot 互联以及普通节点 →
   Pivot 连通”的私网组网目标下，移除动态候选 Pivot 对 `Peering.Peers` 与
   `Swarm.RelayClient.StaticRelays` 的依赖、仅通过 `Bootstrap`
   维护活跃候选 Pivot 列表是否满足既有私网发现、连接保持与内容传输需求。
2. **日常拓扑热更新（免重启）**：若评估确认纯 `Bootstrap`
   方案成立，将日常候选 Pivot 列表变更（新增、移除、地址变化、进入 cooldown、退出 cooldown）改为通过 Kubo
   RPC 热更新 `Bootstrap` 列表（并在需要时同步本地观测/拓扑摘要），不再触发
   `startNode` 停机重启 Kubo 进程。
3. **保留必要的启动期重启边界**：确保只有真正需要重启的静态/安全变更（例如 Swarm
   `epoch` / `swarm.key` 轮换、`pivot` 角色切换、`listen`
   模式或启动期静态配置变化）才会触发受控停机重启，并保证重启后历史 bootstrap 备份不会复活已移除的候选节点。
4. **语义与观测一致性**：明确移除 `StaticRelays` / `Peering.Peers`
   后的中继、打洞与跨 NAT 语义边界，同步更新本地观测校验逻辑（`swarm-observations.ts`）、文档（`docs/swarm-networking.md`）以及单测与真实 Kubo 集成/E2E 测试。

## 范围边界

### 纳入范围

- **Kubo 拓扑配置与协调逻辑**（`apps/cli/src/kubo-topology.ts`、`apps/cli/src/kubo.ts`、`apps/cli/src/swarm.ts`）：
  - 梳理启动期静态配置与运行期动态 `Bootstrap` 列表的职责分离；
  - 设计并实现候选 Pivot 列表变更时的 Kubo
    RPC 热更新路径（包含与持久化配置、`node.json`
    拓扑摘要及离线重启行为的一致性）；
  - 明确 Pivot ↔ Pivot 与普通节点 → Pivot 在纯 `Bootstrap`
    模式下的拨号、重连与 DHT/Bitswap 连通保障机制。
- **本地观测与诊断一致性**（`apps/cli/src/swarm-observations.ts`
  及相关状态/成员查询命令）：
  - 调整 `readNetworkingSnapshot` 对受控节点已应用拓扑的校验逻辑，使其与新的纯
    `Bootstrap` 拓扑语义保持一致，不再因依赖 `StaticRelays` 字段而误报 `stale`。
- **文档与测试**（`docs/swarm-networking.md` 及 `apps/cli/test/`
  相关单测与 E2E 测试）：
  - 诚实记录调整后的 Kubo 配置映射、热更新机制以及中继/跨 NAT 边界变化；
  - 补充和更新单元测试与真实 Kubo 进程测试，覆盖候选 Pivot 进出 cooldown 时 Kubo
    PID 不变、连接不被重启打断，以及启动期配置/epoch 变更仍会受控重启的场景。

### 非目标

- **不在此 Idea 中改动 Pivot 协议监听自愈逻辑**：不修改 `/x/ipab-pivot/1.0.0`
  的挂载自愈、健康重挂或 HTTP 路由协议（该问题属于独立关注点，避免范围蔓延）。
- **不在此 Idea 中新增传输协议或替换 Kubo**：不引入新的自定义传输层、不替换 Kubo
  0.43.2、不改变 `swarm.key` PSK 私网隔离机制。
- **不在此 Idea 中改变控制面协议格式**：不修改 Member Profile
  Variable 结构、`pivot` 字段语义、成员审批流程或 `ipab daemon`
  的 CLI 参数契约。
- **不承诺突破原生 Kubo/Boxo 的有限中继限制**：若评估确认移除 `StaticRelays`
  会改变特定受限中继场景的行为，如实记录边界而非通过绕过资源限制来伪造中继能力。

## 可验证的验收标准

1. **评估结论明确**：在后续调研与技术规格阶段，给出基于 Kubo
   0.43.2 源码与真实行为验证的明确结论，说明仅用 `Bootstrap`
   维护动态 Pivot 候选对 Pivot ↔ Pivot 互联、普通节点 →
   Pivot 连通、私网 DHT、Bitswap 传输及中继/打洞行为的具体影响。
2. **日常拓扑抖动不重启 Kubo**：
   - 在真实 Kubo 节点运行状态下，当活跃候选 Pivot 集合因新增/移除候选、候选地址更新、探测失败进入 cooldown 或冷却到期恢复活跃而变化时，受控 Kubo 进程的
     `PID` 保持不变，不执行 `stopNode` 与进程重启；
   - 变更后的 `Bootstrap` 列表通过 Kubo
     RPC 即时生效并与 repo 持久化状态保持一致，已进入 cooldown 或被移除的候选不再留在活跃
     `Bootstrap` 列表中。
3. **启动期变更与安全边界不受破坏**：
   - 当发生 Swarm `epoch` / `swarm.key` 轮换、`pivot`
     角色切换或启动期静态配置变化时，仍触发受控停机重启并清理
     `/local/temp_bootstrap_peers`；
   - 未经批准的 PeerID 绝不进入 `Bootstrap` 列表，私网 `LIBP2P_FORCE_PNET=1`
     与公共路由/自动配置禁用策略保持不变。
4. **连通性与本地观测通过验证**：
   - Pivot ↔ Pivot 互联与普通节点 → Pivot 连通在纯 `Bootstrap`
     热更新方案下通过自动化集成/E2E 测试验证（包括节点重启/恢复后可重新接入）；
   - `swarm members` / `swarm status`
     等本地观测命令在热更新拓扑后能正确校验已应用拓扑与 `selected` / `cooldown`
     状态，不出现误报 `stale` 或字段不匹配。
5. **文档与测试套件完整通过**：
   - [docs/swarm-networking.md](../../../../docs/swarm-networking.md)
     同步反映最新配置映射、热更新机制及中继/跨 NAT 边界；
   - 仓库既有单测、新增/更新的热更新与拓扑测试、以及根级质量检查（`typecheck`、`lint`、`format-check`、`test`）全部通过。

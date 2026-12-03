# 需求规格：Kubo 拓扑调整改用 Bootstrap 热更新，避免不必要的进程重启

## 问题背景

当前 `topologyConfig` 将活跃候选 Pivot 同时写入 Kubo 的
`Bootstrap`、`Peering.Peers`（Pivot 侧）和
`Swarm.RelayClient.StaticRelays`。由于 `Peering.Peers` 与 `StaticRelays` 在 Kubo
0.43.2 中属于启动期配置，只要某个候选 Pivot 探测失败进入 cooldown 或恢复出 cooldown，`startNode`
就会因 `config`
差异而停机并重启整个 Kubo 进程，进而打断现有 libp2p 连接、Bitswap 传输及内存中的 P2P
stream 监听。

## 预期目标

1. 评估在“保障 Pivot ↔ Pivot 互联以及普通节点 → Pivot 连通”的目标下，是否还需要
   `Peering.Peers` 与 `Swarm.RelayClient.StaticRelays`，还是仅通过 `Bootstrap`
   即可满足私网连通需求。
2. 若确认采用纯 `Bootstrap`
   方案，将候选 Pivot 变更（含 cooldown 进出）改为通过 Kubo RPC 热调整
   `Bootstrap` 列表，避免日常拓扑抖动触发 Kubo 重启。
3. 明确中继/跨 NAT 语义边界，同步更新文档与相关单测／E2E 测试。

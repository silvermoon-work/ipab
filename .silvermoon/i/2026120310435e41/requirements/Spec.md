# 需求规格：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 问题背景

结合当前仓库
[apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts)、[apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)
与 [apps/cli/src/pivot-rpc.ts](../../../../apps/cli/src/pivot-rpc.ts)
的实现现状，在 `ipab daemon` 持续运行期间，受管 Kubo 进程及其内存态 libp2p
stream 监听存在如下静默失效问题：

1. **Kubo 重启后内存监听丢失但连接标识不变**：无论是因拓扑配置变化（例如候选节点列表或冷却状态变更导致
   `startNode`
   检测到配置差异并重启 Kubo），还是受管 Kubo 进程意外退出／被外部终止后由
   `startNode` 重新拉起，新启动的 Kubo 进程都会复用 `node.json` 中相同的
   `node.api` 端口与 `peerId`。然而，通过 `/api/v0/p2p/listen` 注册的
   `/x/ipab-pivot/1.0.0` 流监听仅存在于 Kubo 进程内存中，重启后即被清空。
2. **daemon 未核实 Kubo 真实监听状态**：当前 `apps/cli/src/swarm.ts`
   中 Pivot 服务的挂载判断仅检查
   `!session.pivotServer || session.pivotServer.nodeApi !== session.node.api || session.pivotServer.epoch !== record.config!.epoch || session.pivotServer.headId !== record.config!.headId`，并未调用 Kubo 的
   `/api/v0/p2p/ls`（`p2pList`）核实真实监听记录。
3. **静默假阳性与远端 RPC 失败**：由于 `nodeApi`、`epoch` 与 `headId`
   均未变化，`ipab daemon` 误以为 `/x/ipab-pivot/1.0.0` 仍正常挂载：
   - daemon 进程内的本地回环 HTTP 服务仍存活，状态快照与 WebUI 持续显示
     `receiptRpc.active: true`，但 Kubo 侧 `p2p/ls` 为空或指向已失效地址；
   - 远端节点即使能连通该 Pivot 的 libp2p 连接，通过 `/x/ipab-pivot/1.0.0` 发起
     `POST /v1/receipt`、`GET /v1/search` 等 Pivot RPC 仍会被直接断开（如
     `ECONNRESET` 或协议不可用），直至手工重启整个 `ipab daemon`。

## 预期目标

1. **持续维护受管 Kubo 生存状态**：`ipab daemon`
   在运行周期内持续维护受管 Kubo 进程的存活与就绪状态；当 Kubo 意外退出或因配置变更重启后，能够自动拉起并恢复服务，无需手工重启
   `ipab daemon`。
2. **基于真实 `p2p/ls` 监听核实与自动重挂载**：不依赖脆弱的 PID 推测或仅靠
   `nodeApi`／`epoch`／`headId` 缓存判断，改为在巡检中核实 Kubo 真实的
   `/api/v0/p2p/ls` 监听列表——确认协议 `/x/ipab-pivot/1.0.0`、本节点监听地址
   `/p2p/<peerId>` 以及指向当前本地 Pivot
   HTTP 回环服务（`/ip4/127.0.0.1/tcp/<port>`）的目标地址均精确匹配；一旦发现监听缺失、重复冲突或目标不匹配，即自动清理异常监听并重新挂载
   `/x/ipab-pivot/1.0.0`。
3. **状态可观测与失败如实暴露**：daemon 状态快照（`receiptRpc`）与诊断日志如实反映 Pivot 监听的真实可用性及自愈动作；当 Kubo 不可达或核实／重挂载失败时，不静默伪装为
   `receiptRpc.active: true`，并在后续巡检中继续尝试恢复。
4. **可验证的自动化测试覆盖**：补齐单元测试与回归验证，确保 Kubo 异常退出重启、拓扑变化触发
   `startNode` 重启及监听丢失／失配场景均可自动自愈且无回归。

## 范围边界

### 纳入范围

- `apps/cli/src/swarm.ts` 中 `ipab daemon`
  对受管 Kubo 生存状态的维护逻辑，以及 Pivot 会话基于 `p2p/ls`
  的真实监听核实与自动重挂载逻辑；
- `apps/cli/src/kubo.ts` 与 `apps/cli/src/pivot-rpc.ts` 中与
  `p2p/ls`、`p2p/listen`、`p2p/close`
  监听核实、过期监听清理及安全重挂载相关的配合改动；
- daemon 状态快照（`receiptRpc.active`
  等字段）与诊断日志在监听丢失、重挂载成功及核实／挂载失败时的准确更新；
- 覆盖上述场景的单元测试与回归测试。

### 非目标

- **不在此 Idea 中改动 `Peering`／`StaticRelays`
  等 Kubo 网络拓扑模型**（包括不修改
  `topologyConfig`、bootstrap/relay 策略、候选节点发现与冷却机制，相关变更归属独立 Idea）；
- 不修改 `/x/ipab-pivot/1.0.0` 协议定义、请求签名规范以及
  `POST /v1/receipt`、`GET /v1/search` 的业务接口语义；
- 不改变 `Ctrl-C` 停止 `ipab daemon` 时保留受管 Kubo 进程运行的既有行为；
- 不引入外部系统守护进程编排（如 systemd、launchd、Windows Service 等）改造。

## 验收标准

1. **拓扑变更触发 Kubo 重启后的自动自愈**：Pivot 节点运行 `ipab daemon` 期间，当
   `startNode` 因配置变化重启 Kubo 并复用相同 `nodeApi`、`epoch`、`headId`
   后，daemon 在巡检周期内通过 `p2p/ls` 发现 `/x/ipab-pivot/1.0.0`
   监听丢失并自动重挂载；恢复后 Kubo `p2p/ls` 中存在且仅存在一条匹配本节点
   `/p2p/<peerId>` 与当前本地回环 HTTP 地址的监听记录，远端通过
   `/x/ipab-pivot/1.0.0` 发起 RPC 可正常响应。
2. **Kubo 意外退出后的自动拉起与监听恢复**：受管 Kubo 进程异常退出或被外部终止后，`ipab daemon`
   在后续巡检周期内自动拉起 Kubo，并在其就绪后自动恢复 `/x/ipab-pivot/1.0.0`
   监听与 Pivot 服务，全程无需手工重启 `ipab daemon`。
3. **监听被外部清除或目标失配时的自动修复**：即使 Kubo 进程本身未重启，当
   `/x/ipab-pivot/1.0.0` 监听被清除（如
   `p2p/close`）或目标回环地址与当前本地 Pivot HTTP 服务不一致时，daemon 通过
   `p2p/ls` 识别差异后自动清理并重新挂载至正确目标地址。
4. **正常状态幂等与无资源泄漏**：当 Kubo 正常在线且 `p2p/ls` 监听记录与当前
   `session.pivotServer`（`protocol`、`listenAddress`、`targetAddress`）及
   `nodeApi`、`epoch`、`headId`
   完全匹配时，巡检不重复关闭或重建本地 HTTP 服务，也不反复执行
   `p2p/close`／`p2p/listen`；发生重建时旧的本地 HTTP 服务被正确关闭，不泄漏监听端口或句柄。
5. **非 Pivot 角色清理与失败态真实反映**：当节点切换为非 Pivot 角色或成员资格失效时，仍正确关闭本地 Pivot 服务并清理监听；当
   `p2p/ls`
   核实失败或重挂载失败时，状态快照与诊断日志如实反映异常状态（不长期误报
   `receiptRpc.active: true`），且不中断后续巡检自愈。
6. **测试与检查门禁通过**：针对上述场景的新增／更新测试稳定通过，且仓库既有检查（typecheck、lint、format-check、test）全部通过。

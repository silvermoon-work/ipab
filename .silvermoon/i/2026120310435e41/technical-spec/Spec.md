# 技术规格：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 1. 基线与范围

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `b3728ac62fd9fe572c27bffeaf6936b4fef7c741`）
- **前置调研范围**：[research-scope/Spec.md](../research-scope/Spec.md)（tree ID
  `ee476a78ef9a5ee7194dabd6911eb54b23ec4dc7`）
- **已锁定约束**：
  - Kubo 意外退出后的恢复遵循现有 `ipab daemon` 巡检周期（约 30–45 秒，见
    [apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts) 中的
    `Math.min(30_000 + Math.random() * 15_000, nextSync)`），不新增高频心跳或独立进程监控线程。
  - 不改动 `Peering`／`StaticRelays` 等 Kubo 网络拓扑模型，不改变
    `/x/ipab-pivot/1.0.0` 协议及业务接口语义，不改变 `Ctrl-C`
    退出 daemon 时保留受管 Kubo 运行的既有行为。

## 2. 调研结论

结合
[apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts)、[apps/cli/src/pivot-rpc.ts](../../../../apps/cli/src/pivot-rpc.ts)、[apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)、[apps/cli/src/daemon-ui.ts](../../../../apps/cli/src/daemon-ui.ts)
与
`KUBO_VERSION = "0.43.2"`（[apps/cli/src/kubo-release.ts](../../../../apps/cli/src/kubo-release.ts)）的代码实证，得出以下 5 项结论：

1. **Kubo 0.43.2 `p2p/ls` / `p2p/listen` / `p2p/close` 边界与入站／出站隔离**：
   - `POST /api/v0/p2p/ls` 返回
     `{ Listeners: null | Array<{ Protocol, ListenAddress, TargetAddress }> }`。
   - 本节点入站监听固定为
     `ListenAddress === "/p2p/<selfPeerId>"`、`TargetAddress === "/ip4/127.0.0.1/tcp/<port>"`；本节点出站转发（`p2p/forward`）固定为
     `ListenAddress === "/ip4/127.0.0.1/tcp/<ephemeral>"`、`TargetAddress === "/p2p/<remotePeerId>"`。二者通过
     `ListenAddress` 天然正交隔离。
   - **实证发现的现有隐患**：[apps/cli/src/pivot-rpc.ts](../../../../apps/cli/src/pivot-rpc.ts)
     中 `mountPivotServer` 挂载前调用
     `p2p/close?protocol=/x/ipab-pivot/1.0.0`（未限定
     `listen-address`），在单节点同时存在入站监听与出站
     `withPivotP2pForward`（复用同一
     `PIVOT_PROTOCOL`）时会误关闭出站转发。改为按
     `listen-address=/p2p/<selfPeerId>` 精确筛选与关闭即可彻底隔离。
   - 仅在 `p2p/ls` 确实查到 `matching.length > 0`（且不等于唯一期望目标）时调用
     `p2p/close`，避免无匹配记录时调用 `p2p/close` 的版本差异风险。
2. **恢复策略取舍：复用存活本地 HTTP 服务仅重挂监听，按需完整重建**：
   - 当 `session.pivotServer` 已存在、`nodeApi`／`epoch`／`headId`
     均未变化且本地回环 HTTP server 仍处于 `listening` 状态时，直接复用本地 HTTP
     server 并通过 `p2p/ls` 核实／`p2p/listen` 重挂监听。
   - 相比“每次失配都 `stopPivotServer` + `mountPivotServer` 重建”，复用本地 HTTP
     server 具有三项优势：① 正常态仅一次 `p2p/ls` 即幂等返回（0 次
     `p2p/close`、0 次 `p2p/listen`、不关闭端口）；② Kubo 重启或外部 `p2p/close`
     自愈时本地回环端口保持不变，不打断在途本地连接；③ `p2p/listen`
     瞬态失败时不会反复创建和关闭监听套接字。
   - 仅当 `!session.pivotServer`、`nodeApi`／`epoch`／`headId` 变更、或本地 HTTP
     server 自身已不再监听（`!server.listening`）时，才执行 `stopPivotServer` +
     `mountPivotServer` 完整重建。
3. **统一 P2P RPC 封装与 `fetcher`／`signal` 透传**：
   - `kubo.ts` 内部 `rpc(node, command, signal?, timeout, fetcher)`
     已完整支持 Bearer 认证、`AbortSignal.any` 超时组合与自定义
     `fetcher`（`pinAdd` 已使用该签名）。
   - 为 `kubo.ts` 中的 `p2pList`、`p2pClose`、`p2pListen` 补齐可选的
     `fetcher: typeof fetch = fetch` 参数，并由 `pivot-rpc.ts` 直接复用，消除
     `mountPivotServer` 内部重复的 `kuboP2pRpc` 路径，同时保持单测 mock `fetch`
     注入完全兼容。
4. **Kubo 意外退出时的巡检顺序问题**：
   - `swarm.ts` 当前在 `nextDiscovery` 未到期时先对
     `session.candidates.active()` 执行 `probePeer`，随后再调用
     `startNode`。若受管 Kubo 在巡检间隙意外退出，先 `probePeer`
     会因本机 Kubo 离线而全量失败，从而误增远端健康 Pivot 候选的失败计数并触发无谓冷却。
   - 改为在 `probePeer` 前先检测 `session.node`
     存活（`nodeReady`）；若已离线，先通过当前拓扑调用 `startNode`
     拉起 Kubo，再进行候选探活与后续收敛。该调整不改动任何
     `Peering`/`StaticRelays` 拓扑模型与候选冷却规则。
5. **`receiptRpc.active` 状态机与 `daemon-ui.ts` 兼容性**：
   - `daemon-ui.ts` 已对 `s.receiptRpc.active` 做了完整渲染（`true` →
     `Listening` ok badge，`false` → `Inactive` warn
     badge），无需修改 UI 结构或对外快照 Schema。
   - 假阳性根源在于 `swarm.ts` 将 `receiptRpc.active` 硬编码为
     `Boolean(session?.pivotServer)`，未区分“本地 HTTP
     server 对象存在”与“Kubo 侧入站监听已核实激活”。

## 3. 架构与文件级改动设计

### 3.1 `apps/cli/src/kubo.ts`

1. **导出就绪探针 `nodeReady`**：
   - 复用内部 `ready(node, signal, fetcher?)`（调用 `POST /api/v0/id` 并校验
     `identity.ID === node.peerId`），导出
     `nodeReady(node: KuboNode, signal?: AbortSignal, fetcher?: typeof fetch): Promise<boolean>`，供
     `swarm.ts` 在 `probePeer` 前做轻量存活确认。
2. **扩展 `p2pList`、`p2pClose`、`p2pListen` 的 `fetcher` 透传与返回值**：
   - `p2pList(node, signal?, fetcher = fetch): Promise<KuboP2pListener[]>`
   - `p2pClose(node, options, signal?, fetcher = fetch): Promise<void>`
   - `p2pListen(node, protocol, targetAddress, signal?, fetcher = fetch): Promise<boolean>`：
     - `selfListen = /p2p/${node.peerId}`；
     - 查询 `existing = await p2pList(node, signal, fetcher)`；
     - 过滤入站匹配项：`entry.protocol === protocol && entry.listenAddress === selfListen`；
     - 若
       `matching.length === 1 && matching[0]!.targetAddress === targetAddress`：幂等返回
       `false`（表示未发生变更，无需重挂）；
     - 若 `matching.length > 0`（目标不匹配或存在重复入站条目）：仅按
       `{ protocol, listenAddress: selfListen }` 调用 `p2pClose`，绝不触碰
       `listenAddress` 为 `/ip4/127.0.0.1/tcp/...` 的出站 `p2p/forward`；
     - 调用 `p2p/listen?arg=<protocol>&arg=<targetAddress>`，成功后返回
       `true`（表示执行了挂载／自愈重挂）。

### 3.2 `apps/cli/src/pivot-rpc.ts`

1. **扩展 `PivotServer` 接口**：
   - 增加只读状态 getter `readonly listening: boolean`（委托给 Node
     `http.Server.listening`），使调用方可以确认本地回环 HTTP server 仍存活。
2. **改造 `mountPivotServer` 复用 `p2pListen` 与精确关闭**：
   - 签名补充可选 `signal?: AbortSignal`（保持对现有
     `(node, handlers, fetcher?)` 调用方兼容，新增 `signal`
     放于末尾或可选参数）；
   - 启动 `httpServer = await startPivotHttpServer(handlers)` 后，调用
     `await p2pListen(node, PIVOT_PROTOCOL, target, signal, fetcher)`
     完成入站监听清理与挂载；失败时回滚 `await httpServer.close()` 并抛出错误；
   - `close()` 中调用
     `await p2pClose(node, { protocol: PIVOT_PROTOCOL, listenAddress: `/p2p/${node.peerId}`, targetAddress: target }, undefined, fetcher).catch(() => {})`，仅关闭本实例的入站监听，不误伤同节点出站
     `p2p/forward`，并在 `finally` 中关闭 `httpServer`。
3. **导出 `ensurePivotListener` 辅助函数**：
   - `ensurePivotListener(node: KuboNode, targetAddress: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<boolean>`
   - 语义封装
     `p2pListen(node, PIVOT_PROTOCOL, targetAddress, signal, fetcher)`：返回
     `false` 表示已精确匹配（幂等），返回 `true`
     表示检测到缺失／重复／目标失配并已自动重挂，核实或挂载失败则抛出
     `HostError`（`AbortError` 原样上抛）。

### 3.3 `apps/cli/src/swarm.ts`

1. **`session.pivotServer` 结构扩展**：
   ```ts
   pivotServer?: {
     server: PivotServer;
     nodeApi: string;
     epoch: number;
     headId: string;
     listening: boolean;
   };
   ```
2. **巡检前 Kubo 存活恢复（保持 30–45 秒周期）**：
   - 在 `if (!session.node) return;` 之后、`probePeer`
     循环之前，增加轻量存活检测：若
     `!(await nodeReady(session.node, signal, session.context.fetch))`：
     - 将 `if (session.pivotServer) session.pivotServer.listening = false;`；
     - 使用当前已记录的 `session.record` 与当前活跃候选
       `desired = memberPeers(self.peerId, session.candidates.active(), [])`
       立即调用 `startNode(...)` 拉起受管 Kubo 并更新 `session.node` /
       `session.context.node`，记录诊断日志（`[${url}] Managed Kubo was offline; restarted before probing peers.`）；
     - 若拉起失败（例如残留 PID 仍存活但 API 未就绪），异常进入外层
       `catch`：保持 `session.pivotServer.listening = false`，记录
       `session.error`，并在下一轮 30–45 秒巡检自动重试，不污染健康候选的失败计数。
3. **Pivot 监听核实与自动自愈**：
   - 在每轮 `session.node = await startNode(...)` 完成后，若 `session.pivot` 为
     `true`：
     - **需要完整重建条件**：
       `!session.pivotServer || !session.pivotServer.server.listening || session.pivotServer.nodeApi !== session.node.api || session.pivotServer.epoch !== record.config!.epoch || session.pivotServer.headId !== record.config!.headId`
       - 执行 `await stopPivotServer(session)`，再调用
         `mountPivotServer(pivotNode, handlers, session.context.fetch, signal)`，设置
         `session.pivotServer = { server: mounted, nodeApi: session.node.api, epoch: record.config!.epoch, headId: record.config!.headId, listening: true }`。
     - **可复用本地 HTTP 服务路径**：
       - 调用
         `const remounted = await ensurePivotListener(session.node, session.pivotServer.server.address, signal, session.context.fetch)`；
       - 成功后置 `session.pivotServer.listening = true`；
       - 若 `remounted` 为
         `true`，输出诊断日志：`[${url}] Re-mounted Pivot P2P listener ${PIVOT_PROTOCOL} -> ${session.pivotServer.server.address}.`。
     - 若重建或 `ensurePivotListener` 抛出异常：先将
       `if (session.pivotServer) session.pivotServer.listening = false;`，再继续向上抛至外层
       `catch`（由外层记录 `session.error` 与诊断日志，且在 `persist`
       后反映到快照）。
   - 若 `session.pivot` 为 `false`：沿用 `await stopPivotServer(session)`
     清理本地 HTTP 服务与入站监听。
4. **外层 `catch` 与状态快照一致性**：
   - 外层 `catch` 中，若因 `startNode`
     或其他步骤失败导致本轮未能完成 Pivot 监听核实（且非
     `signal.aborted`），对仍存活的 `session.pivotServer` 置
     `listening = false`（仅当 `startNode` 失败或 Pivot 监听核实前失败，避免
     `nodeConnections` 等非致命错误误杀已核实的
     `listening = true`——`nodeConnections` 本身已在独立 `try/catch`
     中处理，不会进入外层 `catch`）。
   - `buildStatusSnapshot()` 中：
     ```ts
     receiptRpc: {
       active: Boolean(session?.pivotServer?.listening),
       protocol: pivotReceiptProtocol,
       epoch: session?.pivotServer?.epoch ?? null,
       headId: session?.pivotServer?.headId ?? null,
     },
     ```

## 4. `receiptRpc.active` 状态机

| 当前状态             | 触发事件                                                                                             | 目标状态 (`pivotServer` / `listening`) | `receiptRpc.active`            | 备注                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------ | ------------------------------------------------------ |
| 未挂载 (`undefined`) | Pivot 节点首次 `mountPivotServer` 成功                                                               | 有实例 / `true`                        | `true`                         | 正常上线                                               |
| 已激活 (`true`)      | 巡检 `p2p/ls` 唯一精确匹配                                                                           | 保持原实例 / `true`                    | `true`                         | 幂等，0 次 `p2p/close` / `p2p/listen`                  |
| 已激活 (`true`)      | 拓扑变更导致 `startNode` 重启 Kubo，或外部 `p2p/close` 清除监听 → `ensurePivotListener` 自动重挂成功 | 保持原本地 HTTP 实例 / `true`          | `true`                         | 输出自愈诊断日志，零端口抖动                           |
| 已激活 (`true`)      | Kubo 离线、`startNode` 失败、`p2p/ls` 超时或 `p2p/listen` 失败                                       | 保留本地 HTTP 实例 / `false`           | `false`                        | UI 立即显示 `Inactive`，记录错误，下轮 30–45s 自动重试 |
| 失活 (`false`)       | 下轮巡检 Kubo 恢复且 `ensurePivotListener` 重挂成功                                                  | 保持原实例 / `true`                    | `true`                         | 自动恢复并输出自愈日志                                 |
| 任意                 | 本地 HTTP server 意外关闭 (`!server.listening`) 或 `nodeApi`/`epoch`/`headId` 变化                   | `stopPivotServer` + `mountPivotServer` | 成功后 `true` / 失败时 `false` | 旧 HTTP server 保证关闭，无端口泄漏                    |
| 任意                 | 切换为非 Pivot 角色、成员资格失效或 daemon 退出                                                      | `stopPivotServer` → `undefined`        | `false`                        | 精确清理入站监听与本地 HTTP server                     |

## 5. 关键设计取舍与风险控制

1. **为什么不直接把 `p2p/ls` 核实塞进 `startNode`？**
   - `startNode` 属于通用 Kubo 节点生命周期层，不感知 Pivot
     HTTP 服务的回环端口与业务角色；将监听核实与自愈放在 `swarm.ts`（调用
     `pivot-rpc.ts` 的
     `ensurePivotListener`）能保持分层清晰，同时覆盖“Kubo 未重启但监听被外部
     `p2p/close` 清除”的场景。
2. **为什么不新增高频心跳？**
   - 遵循已确认约束：复用现有 30–45 秒 daemon 巡检周期，避免高频轮询带来额外的本地进程／RPC 开销与状态抖动。
3. **瞬态故障时保留本地 HTTP server 是否会泄漏资源？**
   - 不会：每个 Swarm session 至多持有 1 个本地回环
     `PivotServer`，复用而非重建；在角色切换、成员资格失效或 daemon 退出（`closeSession`）时统一经
     `stopPivotServer` 关闭，且重建前必先关闭旧实例。
4. **`startNode` 连续两次调用的开销控制**：
   - 在 `probePeer` 前仅当 `nodeReady` 返回 `false`（Kubo 确实离线）时才提前调用
     `startNode`；正常在线路径只增加一次本地回环 `POST /api/v0/id`
     检查，且不会触发 Kubo 重启。
5. **`AbortSignal` 安全退出**：
   - `nodeReady`、`ensurePivotListener`、`mountPivotServer` 均透传巡检
     `signal`；一旦 daemon 收到中止信号，RPC 立即中止并走 `finally` 的
     `closeSession` 清理，不阻塞退出。

## 6. 测试策略预告（供 `test-scope` 承接）

- **`apps/cli/test/kubo.test.ts`**：覆盖 `p2pList` / `p2pClose` / `p2pListen`
  自定义 `fetcher` 透传、幂等返回 `false`、缺失／失配／重复入站条目时仅清理
  `listenAddress=/p2p/<selfPeerId>` 返回 `true` 且不误伤出站 `p2p/forward`，以及
  `nodeReady` 探针行为。
- **`apps/cli/test/pivot-service-e2e.test.ts`（或单元测试）**：覆盖
  `PivotServer.listening` 状态、`mountPivotServer` / `ensurePivotListener`
  与出站 `withPivotP2pForward` 共存隔离、`close()` 精确清理入站监听。
- **`apps/cli/test/swarm-workflow-daemon.test.ts`**：覆盖 daemon 巡检下 ① 拓扑变更触发
  `startNode` 重启 Kubo 后复用本地 HTTP server 自动重挂；②
  Kubo 意外退出后先拉起再恢复监听（不误伤健康候选）；③ 外部清除监听或目标失配自愈；④ 正常幂等不重复重建；⑤
  `p2p/ls` 或 `p2p/listen` 失败时 `receiptRpc.active` 转为 `false`
  并在下轮巡检恢复；⑥ 角色切换／成员失效正确清理。
- **真实 Kubo 回归验证（`apps/cli/test/kubo-pivot-e2e.test.ts` 或
  `daemon-process.test.ts`）**：验证真实 Kubo 0.43.2 进程执行 `p2p/close`
  或进程重启后，监听自动恢复且远端通过 `/x/ipab-pivot/1.0.0` 发起 RPC 正常响应。

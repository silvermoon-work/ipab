# 测试规格：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 1. 基线与映射

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `b3728ac62fd9fe572c27bffeaf6936b4fef7c741`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `4e3868ce1745ab4fb48ede6587994a429d9fb6cf`）
- **前置测试范围**：[test-scope/Spec.md](../test-scope/Spec.md)（tree ID
  `b216a36da92b3089878fe878b076a5d3b01876ea`）

## 2. 可执行测试用例规格

### 2.1 `apps/cli/test/kubo.test.ts`（Kubo 探活与 P2P RPC 单元层）

- **TC-K1：`nodeReady` 探活与异常语义**
  - **前置条件**：构造 `fakeNode`（含 `api`、`auth`、`peerId`）及自定义 mock
    `fetcher`。
  - **操作步骤**：
    1. mock `POST /api/v0/id` 返回 200 `{ ID: fakeNode.peerId }`，调用
       `nodeReady(fakeNode, undefined, fetcher)`；
    2. mock 返回 500 或网络 reject，再次调用；
    3. mock 返回 401 或 `{ ID: "OtherPeer" }`，再次调用；
    4. 传入已中止 `AbortController.signal`，再次调用。
  - **预期结果**：步骤 1 返回 `true`；步骤 2 返回 `false`；步骤 3 抛出
    `HostError`；步骤 4 原样抛出中止错误；全程仅调用传入的 `fetcher`（未触及全局
    `fetch`）。

- **TC-K2：`p2pListen` 幂等、缺失挂载、失配／重复清理与出站隔离**
  - **前置条件**：构造 `fakeNode` 及自定义 mock `fetcher`。
  - **操作步骤**：
    1. `p2p/ls` 返回唯一精确匹配条目（`Protocol: "/x/ipab-pivot/1.0.0"`,
       `ListenAddress: "/p2p/<self>"`,
       `TargetAddress: "/ip4/127.0.0.1/tcp/2222"`）及一条同协议出站转发（`ListenAddress: "/ip4/127.0.0.1/tcp/43210"`,
       `TargetAddress: "/p2p/RemotePeer"`），调用 `p2pListen`；
    2. `p2p/ls` 返回 `{ Listeners: null }`，调用 `p2pListen`；
    3. `p2p/ls`
       返回两条入站异常条目（目标不匹配／重复）及一条同协议出站转发，调用
       `p2pListen`。
  - **预期结果**：
    1. 返回 `false`，仅发起 1 次 `p2p/ls`，不调用 `p2p/close` 或 `p2p/listen`；
    2. 返回 `true`，发起 `p2p/ls` + `p2p/listen`，不调用 `p2p/close`；
    3. 返回 `true`，发起 `p2p/close` 时 URL 精确携带 `protocol` 与
       `listen-address=/p2p/<self>`（不触碰出站转发），随后发起 `p2p/listen`。

### 2.2 `apps/cli/test/pivot-search.test.ts`（Pivot RPC 封装与入站／出站隔离层）

- **TC-P1：`PivotServer.listening` 与 `mountPivotServer` 精确清理／失败回滚**
  - **前置条件**：构造 `fakeNode` 与记录所有 RPC URL 的 mock `fetcher`。
  - **操作步骤**：
    1. 模拟 `p2p/ls` 存在 1 条过期入站监听与 1 条同协议出站转发，调用
       `mountPivotServer(fakeNode, handlers, fetcher)`；
    2. 验证 `server.listening === true`，随后调用 `await server.close()`；
    3. 模拟 `p2p/listen` 返回 HTTP 500，再次调用 `mountPivotServer`。
  - **预期结果**：
    1. 挂载前 `p2p/close` 精确携带 `listen-address=/p2p/<self>`；
    2. `close()` 携带 `protocol` + `listen-address=/p2p/<self>` +
       `target-address=<server.address>`，关闭后 `server.listening === false`；
    3. `p2p/listen` 失败时抛出 `HostError`
       且本地回环 HTTP 端口已关闭（无法再连接）。

- **TC-P2：`ensurePivotListener` 核实幂等、自愈重挂与异常传播**
  - **前置条件**：构造 `fakeNode` 与 mock `fetcher`。
  - **操作步骤**：
    1. `p2p/ls` 精确匹配时调用 `ensurePivotListener`；
    2. `p2p/ls` 为空或目标端口漂移时调用 `ensurePivotListener`；
    3. `p2p/ls` 返回 500 或 `signal` 已中止时调用 `ensurePivotListener`。
  - **预期结果**：步骤 1 返回 `false`；步骤 2 返回 `true`
    并完成重挂；步骤 3 分别抛出 `HostError` 与中止错误。

### 2.3 `apps/cli/test/swarm-workflow-daemon.test.ts`（Daemon 巡检自愈与状态机层）

基于既有 `createWorkflowHarness`、`swarmDaemon` 与可控 `delay` / mock `kubo` /
mock `fetch`：

- **TC-D1：拓扑变更触发 Kubo 重启后的原地零端口抖动自愈**
  - **前置条件**：Pivot 节点运行 `swarmDaemon`，首轮挂载成功后记下本地 Pivot
    HTTP server 地址（`targetA`）与 `receiptRpc.active === true`。
  - **操作步骤**：第二轮巡检中模拟 `startNode` 返回相同
    `nodeApi`、`epoch`、`headId`，但 mock Kubo 的 `p2p/ls`
    变为空（模拟重启后内存监听丢失）。
  - **预期结果**：daemon 调用 `p2p/ls` 检测到缺失并重新 `p2p/listen` 到同一
    `targetA`（未重建本地 HTTP server），诊断日志包含
    `Re-mounted Pivot P2P listener`，快照 `receiptRpc.active === true`；第三轮
    `p2p/ls` 匹配时 0 次 `p2p/close` / `p2p/listen`。

- **TC-D2：Kubo 意外退出后在巡检周期内先拉起再探活并恢复监听**
  - **前置条件**：Pivot 节点带有一个健康远端候选，首轮探活成功。
  - **操作步骤**：第二轮巡检开始时令 `nodeReady` 返回
    `false`（模拟 Kubo 意外退出），观察 `startNode` 与 `probePeer`
    调用顺序及随后监听状态。
  - **预期结果**：在 `probePeer` 之前先调用 `startNode`
    拉起受管 Kubo 并输出离线重启诊断日志；远端候选探活成功、未增加失败计数或触发冷却；`/x/ipab-pivot/1.0.0`
    自动重挂恢复且 `receiptRpc.active === true`。

- **TC-D3：外部清除／失配自愈、失败态防假阳性与下轮恢复**
  - **前置条件**：Pivot 节点已上线，`receiptRpc.active === true`。
  - **操作步骤**：
    1. 第二轮巡检中令 `p2p/ls` 返回 HTTP 500（模拟核实失败），采集快照；
    2. 第三轮巡检中令 `p2p/ls` 恢复并返回指向错误端口的过期监听，采集快照；
    3. 第四轮巡检中令本地 HTTP
       server 提前关闭（`listening === false`），采集快照；
    4. 最终触发 `AbortSignal` 停止 daemon。
  - **预期结果**：
    1. 第二轮快照中
       `receiptRpc.active === false`（无假阳性），且不误关闭存活本地 HTTP
       server；
    2. 第三轮自动清理过期入站监听并重挂至原本地端口，`receiptRpc.active` 恢复为
       `true`；
    3. 第四轮检测到 `!server.listening` 后完整重建新本地 HTTP
       server 并挂载新端口，`receiptRpc.active === true`；
    4. 中止时 `closeSession` 正常清理本地 HTTP server 与入站监听。

### 2.4 `apps/cli/test/pivot-service-e2e.test.ts`（真实 Kubo `0.43.2` 回归层，`release-e2e`）

- **TC-E1：真实 Kubo `0.43.2` 下 `p2p/close` 清除监听与 `stopNode`/`startNode`
  重启自愈**
  - **前置条件**：启动真实双节点 Kubo `0.43.2`（Pivot + Member），Pivot 挂载
    `mountPivotReceiptServer`。
  - **操作步骤**：
    1. Member 先发起一次 `requestPivotReceiptOverP2p` 验证初始可用；
    2. 对 Pivot 执行真实
       `p2pClose(pivotNode, { protocol: PIVOT_PROTOCOL, listenAddress: "/p2p/<pivotPeerId>" })`，确认
       `p2pList` 中入站监听已消失；
    3. 调用 `ensurePivotListener(pivotNode, mounted.address)` 确认返回
       `true`，再次调用确认幂等返回 `false`，Member 再次发起真实
       `POST /v1/receipt`；
    4. 对 Pivot 执行真实 `stopNode` + `startNode`（复用相同
       `node.api`），确认重启后 `p2pList` 为空；调用
       `ensurePivotListener(restartedPivot, mounted.address)` 返回
       `true`，Member 再次发起真实 `POST /v1/receipt`。
  - **预期结果**：步骤 3 与步骤 4 中 `p2pList` 均存在且仅存在一条匹配
    `/p2p/<pivotPeerId>` -> `mounted.address`
    的入站监听，Member 两次均收到合法签名收据。

## 3. 验收与覆盖率门禁

- 定向测试命令：`pnpm --filter @ipab/cli exec vitest run test/kubo.test.ts test/pivot-search.test.ts test/swarm-workflow-daemon.test.ts`
  与 `test/pivot-service-e2e.test.ts`；
- 全量门禁：根级 `pnpm check`（含
  `typecheck`、`lint`、`format-check`、`test`）以及 `@ipab/cli` `test-coverage`
  满足项目 90% 覆盖率门槛。

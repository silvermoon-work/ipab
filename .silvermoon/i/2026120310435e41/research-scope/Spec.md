# 调研范围：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 调研目标与已确认约束

围绕已接受的需求基线 [requirements/Spec.md](../requirements/Spec.md)（tree ID
`b3728ac62fd9fe572c27bffeaf6936b4fef7c741`），本阶段明确进入 `technical-spec`
前必须查清的代码行为、Kubo 运行时边界、状态快照联动与异常／并发风险。

- **已确认的恢复时延约束**：Kubo 意外退出后的恢复按现有 `ipab daemon`
  巡检周期（约 30–45 秒，见
  [apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts) 中的
  `30_000 + Math.random() * 15_000` 及 `nextSync`
  调度）自动拉起并重挂监听，**不需要额外增加高频心跳或独立进程监控线程**。
- **范围边界约束**：不在此 Idea 中改动 `Peering`／`StaticRelays`
  等 Kubo 网络拓扑模型，不改变 `/x/ipab-pivot/1.0.0` 协议与业务接口语义，不改变
  `Ctrl-C` 退出 daemon 时保留受管 Kubo 运行的既有行为。

## 1. 仓库代码现状待调研点

### 1.1 `apps/cli/src/swarm.ts`（daemon 巡检与 Pivot 会话生命周期）

- **巡检内 `startNode` 的触发路径与重启感知**：核清每轮巡检中 `privateSource`
  与后续 `startNode`
  两次路径在何种条件下会停机重启 Kubo，以及当 Kubo 在巡检间隙意外退出时
  `probePeer`、`startNode`、`nodeConnections` 的执行顺序与失败传播路径。
- **`session.pivotServer` 校验与重挂载策略对比**：当前约第 2452 行仅比对
  `nodeApi`、`epoch`、`headId`；需评估检测到 `p2p/ls`
  监听缺失／失配时，是复用存活的本地 Pivot HTTP 服务仅重新执行
  `p2p/listen`，还是走 `stopPivotServer` + `mountPivotServer`
  完整重建，比较两者的端口稳定性、资源清理复杂度与异常回滚风险。
- **状态快照与 UI 展示联动**：核查
  `buildStatusSnapshot`（`receiptRpc.active`、`epoch`、`headId`）、`persist`（`NetworkingSnapshot`）以及
  `daemon-ui` 对 `receiptRpc` 的读取逻辑，明确当 `p2p/ls`
  核实失败、重挂载失败或 Kubo 暂不可达时，应如何避免继续展示
  `receiptRpc.active: true` 的假阳性，并在诊断日志中记录可定位的自愈／失败事件。

### 1.2 `apps/cli/src/kubo.ts`（受管 Kubo 存活维护与 P2P RPC 封装）

- **`startNode` 的存活检测与重启边界**：核查
  `ready(node, signal)`、残留 PID 检测（`process.kill(record.pid, 0)` 在 `ESRCH`
  与“进程仍在但 API 未就绪”分支的表现）、`node.json`
  复用同端口逻辑，以及在 Windows 与 Unix 上进程异常退出后可能出现的僵尸／端口占用窗口。
- **`p2pList` / `p2pListen` / `p2pClose` 的能力复用**：当前 `kubo.ts` 已实现
  `p2pList`、`p2pListen`、`p2pClose`（含 `selfListen = /p2p/${node.peerId}`
  过滤与重复条目清理），但默认走全局 `fetch`（未透传
  `session.context.fetch`）且超时固定为 10 秒；需调研将其与 `pivot-rpc.ts`
  统一或扩展 `fetcher` 参数的改动面与兼容性。

### 1.3 `apps/cli/src/pivot-rpc.ts`（Pivot 服务挂载与监听清理）

- **两套 Kubo P2P RPC 调用路径差异**：当前 `mountPivotServer` 使用内部
  `kuboP2pRpc`（支持传入 `fetcher`、15 秒超时），且挂载前执行
  `p2p/close?protocol=/x/ipab-pivot/1.0.0`（未限定
  `listen-address`）；需核实该调用是否可能误关闭同一 Kubo 节点上作为客户端发起的
  `p2p/forward` 转发监听（同样使用 `/x/ipab-pivot/1.0.0`），以及与 `kubo.ts` 中
  `p2pListen` 的行为差异。
- **`PivotServer` 句柄与健康表达**：核实 `PivotServer` 当前暴露的
  `port`、`address`（`/ip4/127.0.0.1/tcp/<port>`）和 `close()`
  是否足以支持精确核对 `p2p/ls` 的 `targetAddress`，以及本地 HTTP
  server 意外关闭时如何被检测。

## 2. Kubo 0.43.2 P2P Stream 监听行为边界

项目在 [apps/cli/src/kubo-release.ts](../../../../apps/cli/src/kubo-release.ts)
锁定 `KUBO_VERSION = "0.43.2"`，需结合仓库既有测试与 Kubo
0.43.2 实际接口行为核实以下事实：

1. **`/api/v0/p2p/ls` 返回结构与精确匹配规则**：无监听时 `Listeners` 为 `null`
   还是 `[]`；正常监听记录中 `Protocol`、`ListenAddress`（`/p2p/<peerId>`）与
   `TargetAddress`（`/ip4/127.0.0.1/tcp/<port>`）的精确格式，以及如何与本节点出站
   `p2p/forward` 记录（`ListenAddress` 为
   `/ip4/127.0.0.1/tcp/<ephemeral>`、`TargetAddress` 为
   `/p2p/<remotePeerId>`）准确区分。
2. **`/api/v0/p2p/listen` 与 `/api/v0/p2p/close`
   幂等与错误处理**：同协议重复挂载时的错误码与行为；`p2p/close` 携带
   `protocol` + `listen-address`
   精确清理入站监听时，在无匹配记录情况下是否返回成功或非 200，以及多条异常监听存在时能否一次性清理干净。
3. **Kubo 重启就绪后的时序窗口**：`startNode` 通过
   `ready`（`/api/v0/id`）检查返回后，`Experimental.Libp2pStreamMounting`
   是否已立即可响应 `p2p/ls` 与 `p2p/listen`，是否存在短暂初始化竞态。

## 3. 并发、异常与容错场景待核查项

- **单节点共享并发**：当 `ipab daemon` 正在巡检核实／重挂载
  `/x/ipab-pivot/1.0.0` 监听，同时有其他操作在同一受管 Kubo 节点上使用
  `p2p/forward`（例如成员向其他 Pivot 发起请求或 Pivot 自身同步）时，确认按
  `listenAddress = /p2p/<selfPeerId>` 精确筛选与关闭不会互相干扰。
- **瞬态故障与非阻塞退避**：当 `p2p/ls` 超时、Kubo 正在重启未就绪（PID 存在但
  `ready` 失败）或 `p2p/listen`
  临时失败时，确认单次巡检失败不会泄漏已创建的本地 HTTP
  server，不会卡死整个 daemon 循环，并在下一轮 30–45 秒巡检时能够继续自动重试直至恢复。
- **中止与角色切换**：核查 `AbortSignal`
  在核实／重挂载中途触发、节点从 Pivot 降级为普通 member、或成员资格被移除／epoch 变更时，清理路径的幂等性与顺序安全性。

## 4. 测试与验证基线调研

梳理仓库既有测试资产，明确后续 `test-scope` / `test-spec` 的最小可行验证方案：

- 单元测试与模拟路径：`apps/cli/test/daemon.test.ts`、`apps/cli/test/daemon-ui.test.ts`、`apps/cli/test/kubo.test.ts`、`apps/cli/test/swarm-workflow-daemon.test.ts`
  中如何注入 fake `fetch`、模拟 `startNode` 重启及 `p2p/ls` 响应；
- 真实进程／端到端回归路径：`apps/cli/test/daemon-process.test.ts`、`apps/cli/test/kubo-pivot-e2e.test.ts`、`apps/cli/test/pivot-service-e2e.test.ts`、`apps/cli/test/kubo-interruption.test.ts`
  中如何覆盖真实 Kubo 重启或 `p2p/close`
  注入后的自愈回归，并评估 CI 耗时与稳定性。

## 5. 调研结论交付标准

调研完成并进入 `technical-spec` 前，应给出以下问题的明确答案与代码／实验依据：

1. Kubo 0.43.2 `p2p/ls` / `p2p/listen` / `p2p/close`
   的精确字段语义及入站监听与出站 forward 的隔离方式；
2. 监听缺失／失配时的恢复策略选择（复用本地 HTTP 服务仅重挂监听 vs. 重建
   `pivotServer`）及理由；
3. `kubo.ts` 与 `pivot-rpc.ts` P2P RPC 封装的统一边界与 `fetcher` / `signal`
   透传方案；
4. `receiptRpc.active` 与诊断日志在失败态与恢复态的状态机约定；
5. 在 30–45 秒巡检周期约束下，覆盖“拓扑重启 Kubo”“Kubo 意外退出”“外部
   `p2p/close` 清除监听”“正常幂等”四类核心场景的测试切入点。

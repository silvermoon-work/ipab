# 测试范围：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 1. 基线与验证目标

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `b3728ac62fd9fe572c27bffeaf6936b4fef7c741`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `4e3868ce1745ab4fb48ede6587994a429d9fb6cf`）
- **验证目标**：通过分层测试（单元测试、daemon 工作流模拟测试、真实 Kubo
  `0.43.2` 端到端回归测试），完整验证受管 Kubo 存活维护、基于 `p2p/ls` 的
  `/x/ipab-pivot/1.0.0` 入站监听自愈、入站／出站隔离、`receiptRpc.active`
  状态机防假阳性以及既有门禁零回归。

## 2. 分层测试范围与核心必测场景

### 2.1 第一层：Kubo P2P RPC 与存活探针单元测试（`apps/cli/test/kubo.test.ts`）

使用注入的 mock `fetch`，不依赖外部进程或网络，覆盖 `kubo.ts` 新增与改造的能力：

1. **`nodeReady` 存活探针**：
   - `/api/v0/id` 返回 200 且 `ID === node.peerId` 时返回 `true`；
   - 网络失败或非 200（除 401/403）时返回 `false`；
   - 401/403 鉴权失败或 `ID !== node.peerId` 时抛出 `HostError`；
   - `AbortSignal` 已中止时原样抛出中止错误；支持自定义 `fetcher` 透传。
2. **`p2pList` / `p2pClose` / `p2pListen` 的 `fetcher` 透传与返回值语义**：
   - `p2pListen`
     命中唯一精确匹配项（`protocol`、`listenAddress === /p2p/<selfPeerId>`、`targetAddress`
     均一致）时返回 `false`，且不发起 `p2p/close` 或 `p2p/listen`；
   - `p2p/ls` 为空（`Listeners: null` 或 `[]`）时直接调用 `p2p/listen` 并返回
     `true`，不冗余调用 `p2p/close`；
   - 存在目标地址不匹配或多条重复入站条目时，仅按
     `{ protocol, listenAddress: /p2p/<selfPeerId> }` 调用 `p2p/close`，再调用
     `p2p/listen` 返回 `true`；
   - 同一节点存在同协议 `/x/ipab-pivot/1.0.0`
     的出站转发（`listenAddress: /ip4/127.0.0.1/tcp/<ephemeral>`，`targetAddress: /p2p/<remotePeerId>`）时，`p2pListen`
     忽略出站条目且绝不将其关闭。

### 2.2 第二层：Pivot RPC 封装与入站／出站隔离测试（`apps/cli/test/pivot-rpc.test.ts` 或并入既有 `pivot` 单测）

使用本地真实回环 `http.Server` + mock Kubo RPC `fetcher`，快速验证
`pivot-rpc.ts` 契约：

1. **`PivotServer.listening` 状态反映**：启动后 `listening === true`，调用
   `close()` 或底层 HTTP server 关闭后 `listening === false`。
2. **`mountPivotServer` 精确清理与失败回滚**：
   - 挂载时仅清理 `listenAddress === /p2p/<selfPeerId>`
     的旧入站监听，不误伤同节点出站 `withPivotP2pForward`；
   - `p2p/listen` 失败时自动关闭已启动的本地 `httpServer`
     并抛出错误，无端口泄漏；
   - `close()` 携带 `protocol` + `listenAddress=/p2p/<selfPeerId>` +
     `targetAddress` 精确关闭本实例入站监听并关闭本地 HTTP server。
3. **`ensurePivotListener` 核实与重挂**：
   - 匹配时返回 `false`（幂等）；
   - 缺失／重复／目标失配时清理并重挂返回 `true`；
   - `p2p/ls` 或 `p2p/listen` 失败时抛出 `HostError`，`signal` 中止时原样抛出。

### 2.3 第三层：Daemon 巡检自愈与状态机测试（`apps/cli/test/swarm-workflow-daemon.test.ts`）

基于既有 `swarmDaemon` 工作流测试框架（fake timers / mock `startNode` / mock
`fetch`），验证端到端巡检闭环：

1. **拓扑变更触发 Kubo 重启后的零端口抖动自愈**：
   - Pivot 节点首轮挂载成功后，模拟第二轮 `startNode` 重启 Kubo（复用相同
     `nodeApi`、`epoch`、`headId`，但 `p2p/ls` 变为空）；
   - 验证 daemon 通过 `ensurePivotListener`
     检测到监听缺失并原地重挂到**同一本地回环 HTTP 端口**（不重建 HTTP
     server），输出自愈诊断日志，且 `receiptRpc.active` 保持 `true`。
2. **Kubo 意外退出后在巡检周期内先拉起再恢复监听（不误伤健康候选）**：
   - 模拟巡检间隙 Kubo 离线（`nodeReady` 返回 `false`），验证在 `probePeer`
     之前先调用 `startNode` 拉起受管 Kubo，再探活候选与重挂
     `/x/ipab-pivot/1.0.0`，远端健康候选不被误记失败或进入冷却。
3. **外部 `p2p/close` 清除监听或目标地址失配自愈**：
   - Kubo 未重启但 `p2p/ls`
     缺少目标监听或指向旧端口时，下轮巡检自动清理入站异常项并重挂至当前本地 HTTP
     server 地址。
4. **正常状态幂等性**：
   - 连续多轮巡检中 `p2p/ls` 持续精确匹配时，不触发
     `stopPivotServer`、不重建本地 HTTP server、不调用 `p2p/close` 或
     `p2p/listen`。
5. **本地 HTTP server 意外失活或 `nodeApi`/`epoch`/`headId` 变化时完整重建**：
   - 本地 `PivotServer.listening` 变为 `false`
     或元数据变更时，正确关闭旧实例并重新 `mountPivotServer`，不泄漏旧端口。
6. **失败态防假阳性与下轮自动恢复**：
   - 当 `startNode` 失败（如残留 PID 未就绪）、`p2p/ls` 超时或 `p2p/listen`
     返回错误时，状态快照立即将 `receiptRpc.active` 置为 `false`（不假阳性报
     `true`），保留健康本地 HTTP server 并在下一轮巡检恢复后重新置为 `true`。
7. **非 Pivot 角色切换、成员失效与 `AbortSignal` 退出清理**：
   - 角色降级为普通 member、成员资格被移除或收到 `AbortSignal`
     时，正确关闭本地 HTTP server 与入站监听，不阻塞退出。

### 2.4 第四层：真实 Kubo `0.43.2` 端到端回归测试（`apps/cli/test/pivot-service-e2e.test.ts`，带 `release-e2e` tag）

复用既有真实 Kubo 0.43.2 双节点（Pivot + Member）环境，验证真实二进制下 P2P
stream 行为：

1. **真实 `p2p/close` 清除监听后的自愈与 RPC 恢复**：Pivot 挂载后通过真实 Kubo
   RPC 主动关闭入站 `/x/ipab-pivot/1.0.0` 监听（模拟监听丢失），验证
   `ensurePivotListener` 自动重挂后，Member 通过 `/x/ipab-pivot/1.0.0` 发起真实
   `POST /v1/receipt` 请求恢复成功，且 `p2p/ls` 仅有一条匹配入站监听。
2. **真实 Kubo 重启后的自愈与 RPC 恢复**：对 Pivot 受管 Kubo 执行真实
   `stopNode` + `startNode`（复用相同 `nodeApi`），验证 `p2p/ls` 初始为空、调用
   `ensurePivotListener` 重挂后 Member 真实 RPC 恢复成功，且不误伤同节点出站
   `p2p/forward`。

## 3. 非测试范围（明确排除）

- 不在本次测试中新增或修改 `Peering`、`StaticRelays`、`topologyConfig`
  或 bootstrap 拓扑收敛的断言（归属独立 Idea）；
- 不新增高频心跳或等待真实 30–45 秒墙钟时间的慢速睡眠断言（巡检节奏通过既有假定时器／可控
  `delay` 验证，E2E 层聚焦真实 Kubo 行为）；
- 不测试外部操作系统服务管理器（systemd / launchd / Windows Service）或 `Ctrl-C`
  交互式终端信号编排；
- 不改变 `/x/ipab-pivot/1.0.0` 既有签名协议与业务负载格式测试。

## 4. 质量门禁与通过标准

1. **定向测试全绿**：新增与修改的单元测试及 `swarm-workflow-daemon.test.ts`
   稳定通过；在本机具备 Kubo `0.43.2` 条件下运行 `pivot-service-e2e.test.ts`
   验证通过。
2. **仓库级检查全绿**：按 `AGENTS.md` 要求，提交实现前运行根目录 `check`（含
   `typecheck`、`lint`、`format-check`、`test` / `test-coverage`
   且满足项目既有覆盖率阈值），不得弱化门禁或跳过既有测试。
3. **无并发污染与资源泄漏**：所有新增测试使用独立临时 `stateDir` 并在
   `afterEach`/`finally` 清理临时目录、关闭本地 HTTP server 与受管 Kubo 进程。

# 需求规格：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 问题背景

在 `ipab daemon` 运行期间，当受管 Kubo 进程发生意外退出、重启或内存中的 libp2p
stream 监听被清除后，Kubo 仍可能复用 `node.json` 中相同的 API 端口。现有
`session.pivotServer` 仅比对 `nodeApi`、`epoch` 与
`headId`（而非核实 Kubo 真实的流监听状态），导致 daemon 误以为
`/x/ipab-pivot/1.0.0` 仍处于挂载状态：

- 本地回环 HTTP 服务与 daemon WebUI 显示 `receiptRpc.active: true`，但 Kubo 侧
  `p2p/ls` 为空；
- 远端节点即使能连上该 Pivot，发起
  `POST /v1/receipt`、`GET /v1/search`、`GET /v1/status` 或 `POST /v1/replicate`
  均会被直接 `ECONNRESET` 断开，直至手动重启整个 `ipab daemon`。

## 预期目标

1. `ipab daemon`
   持续维护受管 Kubo 进程的生存状态，在 Kubo 挂掉或重启后自动拉起并恢复服务。
2. 不依赖脆弱的 PID 推测，改为核实 Kubo 实际的 `/api/v0/p2p/ls` 监听记录（协议
   `/x/ipab-pivot/1.0.0`
   及对应目标回环地址），一旦发现监听缺失或目标不匹配即自动重新挂载。
3. 补齐对应单测与回归验证，确保 Kubo 异常退出／重启后 Pivot 服务可自动自愈。

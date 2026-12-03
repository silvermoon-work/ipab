# 实现交付物：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 1. 基线与实现提交

- **前置需求**：[requirements/Spec.md](../requirements/Spec.md)（tree ID
  `b3728ac62fd9fe572c27bffeaf6936b4fef7c741`）
- **前置技术规格**：[technical-spec/Spec.md](../technical-spec/Spec.md)（tree ID
  `4e3868ce1745ab4fb48ede6587994a429d9fb6cf`）
- **前置测试规格**：[test-spec/Spec.md](../test-spec/Spec.md)（tree ID
  `6332f4e2f968dbc26f0d5c705975ea41d48c753e`）
- **实现提交 SHA**：`dafab13799982df7b8fa7bed2ce40ab3490c85f4`（分支
  `agents/idea-pivot-listener-self-heal`）

## 2. 源码改动清单

1. [apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts)
   - 为内部 `ready` 补齐可选 `fetcher` 参数，并导出
     `nodeReady(node, signal?, fetcher?)` 供 daemon 巡检前做轻量存活探活。
   - 为 `p2pList`、`p2pClose`、`p2pListen` 补齐可选 `fetcher`
     参数透传；`p2pListen` 改为返回 `Promise<boolean>`（唯一精确匹配时幂等返回
     `false`；缺失／重复／目标失配时仅按
     `{ protocol, listenAddress: /p2p/<selfPeerId> }`
     清理入站条目并重新挂载，返回 `true`，绝不触碰同节点出站 `p2p/forward`）。
2. [apps/cli/src/pivot-rpc.ts](../../../../apps/cli/src/pivot-rpc.ts)
   - `PivotServer` 接口新增只读 `readonly listening: boolean`（委托给底层
     `http.Server.listening`）。
   - `mountPivotServer` / `mountPivotReceiptServer` 补充可选
     `signal?: AbortSignal`，复用 `kubo.ts` 的 `p2pListen` 与
     `p2pClose`（关闭时精确携带
     `protocol`、`listenAddress=/p2p/<selfPeerId>`、`targetAddress`），修复原未限定
     `listen-address` 的 `p2p/close` 误伤同节点出站 `withPivotP2pForward`
     的隐患。
   - 导出 `ensurePivotListener(node, targetAddress, signal?, fetcher?)`，封装
     `p2pListen(node, PIVOT_PROTOCOL, targetAddress, signal, fetcher)`。
3. [apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)
   - `session.pivotServer` 增加 `listening: boolean`，`buildStatusSnapshot()` 将
     `receiptRpc.active` 改为
     `Boolean(session?.pivotServer?.listening)`，消除假阳性。
   - 在现有 30–45 秒巡检周期内、`probePeer` 之前调用 `nodeReady`
     检测受管 Kubo 存活；若离线则先用当前拓扑调用 `startNode`
     拉起并记录诊断日志，避免误增远端健康候选失败计数。
   - 每轮 `startNode` 完成后，对 Pivot 节点仅在
     `!session.pivotServer`、`!session.pivotServer.server.listening` 或
     `nodeApi`/`epoch`/`headId` 变化时重建；否则调用 `ensurePivotListener`
     基于真实 `p2p/ls`
     核实并在缺失／失配时原地重挂（零端口抖动）并输出诊断日志。
   - 当核实、重挂或本轮前置步骤失败（非 `AbortSignal` 中止）时，立即将
     `session.pivotServer.listening` 置为 `false`，并在下轮巡检恢复后置回
     `true`。

## 3. 新增／修改的测试用例清单

以下测试用例均包含在实现提交 `dafab13799982df7b8fa7bed2ce40ab3490c85f4`
中，无删除既有测试用例：

1. [apps/cli/test/kubo.test.ts](../../../../apps/cli/test/kubo.test.ts)（修改）
   - 覆盖 `nodeReady`（正常 200、500/网络失败返回 `false`、401/PeerID 不匹配抛
     `HostError`、`AbortSignal` 中止及自定义 `fetcher` 透传）。
   - 覆盖 `p2pListen` 唯一精确匹配幂等返回 `false` 且忽略出站
     `p2p/forward`、`Listeners: null` 直接挂载返回 `true`（无冗余
     `p2p/close`）、重复／失配入站条目仅按 `listen-address=/p2p/<selfPeerId>`
     清理并重挂返回 `true`。
2. [apps/cli/test/pivot-search.test.ts](../../../../apps/cli/test/pivot-search.test.ts)（修改）
   - 覆盖 `PivotServer.listening` 状态变化、`mountPivotReceiptServer` /
     `mountPivotServer` 挂载与关闭精确携带
     `listen-address=/p2p/<selfPeerId>`（隔离出站转发）以及 `p2p/listen`
     失败回滚。
   - 覆盖 `ensurePivotListener` 幂等返回 `false`、缺失重挂返回 `true`、500 抛
     `HostError` 与 `AbortSignal` 透传。
3. [apps/cli/test/swarm-workflow-daemon.test.ts](../../../../apps/cli/test/swarm-workflow-daemon.test.ts)（新增用例 + 适配
   `nodeReady`/`p2pListen`/`p2pClose` mock）
   - 新增
     `self-heals lost Pivot P2P listener in place across Kubo restart, restarts offline Kubo before probing, and clears receiptRpc.active on failure`：验证拓扑重启 Kubo 后复用同一本地 HTTP 端口原地重挂（零端口抖动）、正常态幂等、Kubo 离线时在
     `probePeer` 前先 `startNode` 拉起、`p2p/ls` 失败时 `receiptRpc.active`
     准确降至 `false` 以及下轮清理失配入站监听后恢复 `true`。
4. [apps/cli/test/pivot-service-e2e.test.ts](../../../../apps/cli/test/pivot-service-e2e.test.ts)（扩展真实 Kubo
   `0.43.2` E2E 用例）
   - 在双节点真实 Kubo `0.43.2` 测试中追加：① 主动 `p2pClose` 清除入站监听后经
     `ensurePivotListener` 自愈并幂等返回 `false`，Member 真实
     `POST /v1/receipt` 恢复成功；② 真实 `stopNode` + `startNode`
     重启 Kubo（复用相同 `node.api`）后 `p2pList` 为空，经 `ensurePivotListener`
     恢复唯一入站监听，Member 真实 `POST /v1/receipt` 恢复成功。

## 4. 实际验证命令与结果（基于实现提交 `dafab13799982df7b8fa7bed2ce40ab3490c85f4` 对应代码）

- **定向单测与 daemon 工作流测试**：
  - 命令：`pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/kubo.test.ts test/pivot-search.test.ts test/swarm-workflow-daemon.test.ts`
  - 结果：**PASS**（`3 passed (3)`，`108 passed (108)`）
- **真实 Kubo `0.43.2` 双节点 E2E 回归**：
  - 命令：`pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/pivot-service-e2e.test.ts`
  - 结果：**PASS**（`1 passed (1)`，`2 passed (2)`）
- **`@ipab/cli` 全量测试与覆盖率门禁（90% 门槛）**：
  - 命令：`pnpm --filter @ipab/cli run test-coverage`
  - 结果：**PASS**（`58 passed (58)`，`951 passed | 1 skipped (952)`；Statements
    `94%`、Branches `90.53%`、Functions `94.41%`、Lines `94.49%`）
- **根目录全量门禁**：
  - 命令：`pnpm check`（含
    `format-check`、`build`、`check-static`、`lint`、`test-ci`）
  - 结果：**PASS**（exit code `0`）

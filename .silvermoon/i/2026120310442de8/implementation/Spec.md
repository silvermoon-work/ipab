# 实现交付物：Kubo 0.43.2 纯 Bootstrap 热更新与拓扑去重启

## 1. 实现提交与变更文件清单

- **实现 Commit SHA**：`fcf595abd0c8a144e2285f0ec6159169dc719c04`（分支
  `agents/idea-kubo-bootstrap-topology`）
- **前置 `test-spec` Tree ID**：`45a83d1f70795856bf33f7f7187dfab8bac4dd59`

### 源码变更

1. [apps/cli/src/kubo-topology.ts](../../../../apps/cli/src/kubo-topology.ts)
   - 新增导出 `bootstrapAddresses(peers)`（去重并字典序排序
     `<addr>/p2p/<ID>`）与 `withoutBootstrap(config)`（剥离 `Bootstrap`
     键供静态启动配置深度比对）；
   - 更新 `topologyConfig`：`Peering.Peers` 统一收敛为
     `[]`，`Swarm.EnableHolePunching: false`，`Swarm.RelayClient: { Enabled: false, StaticRelays: [] }`，`Swarm.RelayService.Enabled: false`，保留
     `Internal.Libp2pForceReachability`（Pivot `"public"` / 普通
     `"private"`）、`Internal.NonPublicAddrPublishing: true`、`Experimental.Libp2pStreamMounting: true`
     与 `Routing.Type`（`"dhtserver"` / `"dhtclient"`）。
2. [apps/cli/src/kubo.ts](../../../../apps/cli/src/kubo.ts)
   - 新增 `normalizeAddresses`（将 `null`/`undefined` 防御性归一化为 `[]`）与
     `reconcileBootstrap`（调用 `/api/v0/bootstrap/list` 后仅执行差量
     `bootstrap/rm?arg=...` 与 `bootstrap/add?arg=...`，绝不调用
     `all=true`，任一步失败显式抛出 `HostError`）；
   - 更新 `startNode`：拆分静态启动配置比较（`withoutBootstrap`）与动态
     `Bootstrap` 比较；仅 `Bootstrap` 变更且节点在线时先失效 `topology`
     摘要再调用 `reconcileBootstrap`（不调用
     `stopNode`，保持 Kubo 进程 PID 不变）；静态配置、角色或 `epoch`
     变更时仍执行受控停机重启与离线 `/local/temp_bootstrap_peers` 清理。
3. [apps/cli/src/swarm-observations.ts](../../../../apps/cli/src/swarm-observations.ts)
   - `sameAddresses` 兼容 `null`/`undefined` 视作空列表；
   - `readNetworkingSnapshot` 移除对 `Swarm.RelayClient.StaticRelays`
     的解析与比对，仅校验 `Identity.PeerID` 与 `config.Bootstrap`，不一致时报错
     `"Current Bootstrap differs from the observed applied selection."`。
4. [apps/cli/src/swarm.ts](../../../../apps/cli/src/swarm.ts)
   - 更新巡检循环调用 `startNode` 处的注释，准确反映运行期 `Bootstrap`
     RPC 热更新语义。

### 文档变更

5. [docs/swarm-networking.md](../../../../docs/swarm-networking.md)
   - 同步更新 Local Pivot
     visibility、设计原则、4.2 配置映射表、4.3 运行期热更新与受控重启边界，以及新增第 5.6 节记录纯 Bootstrap 边界与 Kubo
     0.43.2 `bootstrap/rm?all=true` 写 `null` 的实测行为。

---

## 2. 测试用例变更清单（均包含于 Commit `fcf595abd0c8a144e2285f0ec6159169dc719c04`）

| 测试文件                                                                                                       | 变更类型              | 用例与覆盖详情                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [apps/cli/test/kubo-topology.test.ts](../../../../apps/cli/test/kubo-topology.test.ts)                         | 修改 + 新增           | 修改 `migrates stale public routing and all-member peering without changing identity or listeners` 断言纯 `Bootstrap` 与中继/打洞静态关闭；新增 `normalizes bootstrap addresses and strips Bootstrap without mutating input` 覆盖 `bootstrapAddresses` 与 `withoutBootstrap`。                                                                                                                         |
| [apps/cli/test/kubo.test.ts](../../../../apps/cli/test/kubo.test.ts)                                           | 修改 + 扩展           | 将原重启测试改造为 `reconciles Bootstrap live via RPC without restarting Kubo, and restarts only on role, epoch or static config change`：覆盖在线增删/清空（绝不调 `all=true`）/恢复热更新时 `ports.spawn` 不递增、`Bootstrap: null` 与 `[]` 等价、`bootstrap/add                                                                                                                                     | rm  | list`失败及非法响应时清除`topology`并显式抛错（不静默重启）、以及`pivot`角色与`epoch`变化仍触发受控重启与离线`diag`清理。保留`kubo-peering.ts` 既有导出单测不删改。 |
| [apps/cli/test/swarm-workflow-membership.test.ts](../../../../apps/cli/test/swarm-workflow-membership.test.ts) | 修改 + 扩展           | 移除观测校验 fixture 中的 `Swarm.RelayClient.StaticRelays` 字段；新增 `Bootstrap: null` 与 `selected: []` 判定 `current`、以及 `Bootstrap` 漂移报 `stale`（`"Current Bootstrap differs from the observed applied selection."`）的断言。                                                                                                                                                                |
| [apps/cli/test/kubo-pivot-e2e.test.ts](../../../../apps/cli/test/kubo-pivot-e2e.test.ts)                       | 删除旧段落 + 重构新增 | 移除依赖 `StaticRelays` 与 circuit-v2 中继反向拨通普通节点的旧段落；重构为 `Kubo private pivot pure-Bootstrap connectivity and live hot-update without restart`：在真实 Kubo 0.43.2 回环三节点（Pivot A + Pivot B + Client）上验证纯 `Bootstrap` 互联与 Bitswap 读写、在线进出 cooldown / 清空 / 恢复期间 `pid` 全程不变且健康 Pivot 读取不中断，以及切换 `pivot` 角色时受控重启（新 `pid`）后仍连通。 |

---

## 3. 实际验证记录（Node `v26.14.0`，基于 Commit `fcf595abd0c8a144e2285f0ec6159169dc719c04` 对应代码树）

1. **定向单测与 Mock 测试**：
   - 命令：`pnpm exec vitest run --root apps/cli --config ../../vitest.config.ts test/kubo-topology.test.ts test/kubo.test.ts test/swarm-workflow-membership.test.ts`
   - 结果：**PASS** — `3 passed (3)`，`132 passed (132)`。
2. **真实 Kubo 0.43.2 E2E 测试**：
   - 命令：`pnpm exec vitest run --root apps/cli --config ../../vitest.config.ts test/kubo-pivot-e2e.test.ts`
   - 结果：**PASS** — `1 passed (1)`，耗时 `47.83s`。
3. **根级全仓质量门禁**：
   - 命令：`pnpm check`（含
     `format-check`、`build`、`typecheck`、`lint`、`test-ci`）
   - 结果：**PASS**（exit code `0`，`@ipab/cli:test-ci`
     `43 passed | 15 skipped (58)`、`582 passed | 370 skipped (952)`）。
4. **`@ipab/cli` 全量覆盖率门禁（90% 门槛）**：
   - 命令：`pnpm --filter @ipab/cli run test-coverage`
   - 结果：**PASS** — `58 passed (58)`，`951 passed | 1 skipped (952)`：
     - Statements：`93.89%`（`9771/10406`）
     - Branches：`90.48%`（`7718/8530`）
     - Functions：`94.42%`（`1371/1452`）
     - Lines：`94.38%`（`9249/9799`）
     - 改动核心文件覆盖：`kubo-topology.ts`（97.14% Stmts / 93.33% Branch / 100%
       Funcs / 100% Lines）、`kubo.ts`（95.01% Stmts / 92.67% Branch / 94.11%
       Funcs / 96.57% Lines）、`swarm-observations.ts`（98.01% Stmts / 95.88%
       Branch / 100% Funcs / 98.9% Lines）。

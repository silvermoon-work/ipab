# 部署交付物：Kubo 0.43.2 纯 Bootstrap 热更新与拓扑去重启

## 1. 部署范围与基线

- **集成基线**：`origin/main` Commit `caacb97`（已合入纯 `Bootstrap` 热更新实现
  `fcf595a`、Pivot 监听自愈 `dafab13` 与 Pivot 就绪检查/`replicate` 机制
  `28b8c8a`）。
- **前置 `implementation` Tree
  ID**：`ca12084108d166c11a2d4d5d826fcc561fde062c`。
- **目标验证 Swarm**：`scott-fleet`（Windows `scott-office-pc` 客户端 + Ubuntu
  `scott-office-ubuntu` Pivot 节点）。
- **运行环境**：Node `v26.14.0` + 托管 Kubo `0.43.2`。

---

## 2. 升级与迁移说明

1. **首次升级（一次性静态配置迁移重启）**：
   - 从旧版本（配置中仍保留动态
     `Peering.Peers`、`Swarm.RelayClient.StaticRelays` 或开启
     `RelayClient`/`RelayService`/`EnableHolePunching`）升级后，首次激活或
     `ipab daemon`
     首次巡检会检测到静态启动配置变化，触发**一次**受控停机重启并离线清空
     `/local/temp_bootstrap_peers`。
   - 重启完成后，受管 Kubo repo `config` 收敛为
     `Peering.Peers: []`、`Swarm.RelayClient: { Enabled: false, StaticRelays: [] }`、`Swarm.RelayService.Enabled: false`、`Swarm.EnableHolePunching: false`。
2. **日常运行态（候选抖动免重启）**：
   - 完成上述一次性迁移后，日常候选 Pivot 增删、地址变更以及探测失败进出 cooldown 均通过 Kubo
     `/api/v0/bootstrap/list|rm|add`
     差量 RPC 热更新，不再重启 Kubo 进程，也不打断既有直连与
     `/x/ipab-pivot/1.0.0` 服务。
   - 若未来发生 Swarm `epoch` / `swarm.key` 轮换、`pivot`
     角色切换或静态配置变更，仍会按预期执行受控停机重启。
3. **回滚说明**：
   - 如需回退到上一版本，只需切回旧版 CLI 并重启
     `ipab daemon`；受控 Kubo 身份、端口、blockstore 与 `swarm.key`
     均未改变，旧版本启动时会自动按旧静态配置重新收敛。

---

## 3. 真实部署自测证据（`scott-fleet`）

已在真实 `scott-fleet` 环境（Windows `scott-office-pc` + Ubuntu
`scott-office-ubuntu`）完成部署与自测，采集到以下一手实证：

1. **Ubuntu 隔离部署运行态**：
   - 状态目录：`~/.local/share/ipab-pivot-ready-3e89e469`（Node `v26.14.0`）；
   - 受管 `ipab daemon` PID：`2963872`；
   - 受管 Kubo 进程 PID：`2963950`。
2. **静态配置收敛核实（读取 Ubuntu 受管 Kubo repo `config`）**：
   - `Peering.Peers`: `[]`
   - `Swarm.RelayClient`: `{ "Enabled": false, "StaticRelays": [] }`
   - `Swarm.RelayService.Enabled`: `false`
   - `Swarm.EnableHolePunching`: `false`
3. **纯 `Bootstrap` 运行态热更新与免重启核实**：
   - 远端候选 `scott-mbp` 因跨子网不可达反复探测失败并进入冷却期间，Ubuntu
     Kubo 通过 `bootstrap` RPC 热更新将 `Bootstrap` 列表清空为 `[]`；
   - 整个冷却与热更新过程中，Ubuntu 受管 Kubo 进程（PID
     `2963950`）持续稳定运行、未发生重启，`/x/ipab-pivot/1.0.0`
     监听保持在线，与 Windows 节点保持 `direct` 直连。
4. **本地观测与远端业务闭环核实**：
   - 在 Windows `scott-office-pc` 执行
     `ipab --swarm scott-fleet swarm status --refresh`：显示
     `Daemon observations: current`，`scott-office-ubuntu` 状态为 `selected` /
     `direct` / `ready`，未出现因移除 `StaticRelays` 导致的 `stale` 误报；
   - 在 Windows 执行
     `ipab --swarm scott-fleet search ipab`：正常通过私网直连命中远端 Ubuntu
     Pivot 索引并返回结果。

---

## 4. 用户亲手验收检查清单

请您在真实 `scott-fleet` 环境中亲手核验以下项目后，再决定是否明确接受本
`deployment` 阶段：

1. **核验本地观测与 Pivot 状态**：
   - 在 Windows 运行 `ipab --swarm scott-fleet swarm status --refresh` 与
     `ipab --swarm scott-fleet swarm members`；
   - 确认 `Daemon observations` 为 `current`，`scott-office-ubuntu` 显示为
     `selected` / `direct` / `ready`，不可达候选进入 `cooldown` 且不触发观测
     `stale` 误报。
2. **核验远端业务可用性**：
   - 在 Windows 运行
     `ipab --swarm scott-fleet search ipab`（或读取已发布内容）；
   - 确认能正常命中远端 Ubuntu Pivot 服务并返回预期结果。
3. **核验候选抖动期间 Kubo 未重启**（可选复核）：
   - 在 Ubuntu 检查受管 Kubo 进程 PID（当前为
     `2963950`）在冷却周期前后保持不变，且 `repo/config` 中 `Peering.Peers` 为
     `[]`、`Swarm.RelayClient.StaticRelays` 为 `[]`。

确认以上真实部署效果满足预期后，请明确告知接受
`deployment`，随后再按 Silvermoon 规范记录 `authority: "user"` 的 `accept`
事件。

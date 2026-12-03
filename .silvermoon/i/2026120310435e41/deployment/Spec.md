# 部署交付物：Kubo 生存状态维护与 Pivot P2P 协议监听自愈

## 1. 基线与部署范围

- **前置实现交付物**：[implementation/Spec.md](../implementation/Spec.md)（tree
  ID `d4fcbb6dbc642acac196c07f78c6dc1c51162fa8`，实现 commit
  `dafab13799982df7b8fa7bed2ce40ab3490c85f4`）
- **部署基线**：`origin/main`（`caacb97`，已合入本 Idea 实现、并行拓扑改进及 Pivot 就绪检查与
  `replicate` 能力）
- **部署范围**：`@ipab/cli`（`ipab daemon` 及受管 Kubo `0.43.2`
  运行时），覆盖真实双端 `scott-fleet` Swarm 环境（Windows `scott-office-pc` +
  Ubuntu `scott-office-ubuntu`
  Pivot 节点）。本次为运行期守护与自愈能力交付，无数据库迁移、无协议版本变更，亦不改动外部系统服务配置。

## 2. 部署方式与重启步骤

### 2.1 本地开发／Windows 节点

1. 切换至 Node `v26.14.0` 并构建 CLI：`pnpm build`（使 `apps/cli/dist` 与最新
   `origin/main` 同步）。
2. 停止旧的 `ipab daemon` 进程（`Ctrl-C`
   或按进程 PID 优雅退出，默认保留既有受管 Kubo 数据与配置）。
3. 重新启动 `ipab daemon`，通过启动日志输出的本地 Status UI
   URL 确认各 Swarm 进入正常巡检。

### 2.2 Ubuntu Pivot 隔离部署

1. 在目标 Ubuntu 主机上使用 Node `v26.14.0` 同步至基线提交并完成 `pnpm build`。
2. 使用独立隔离状态目录（本次实测目录：`~/.local/share/ipab-pivot-ready-3e89e469`）启动受管
   `ipab daemon`，由 daemon 自动拉起并维护对应受管 Kubo 进程及
   `/x/ipab-pivot/1.0.0` 入站监听。
3. 如需平滑升级或回滚，按原有步骤停止当前 `ipab daemon`
   并以目标构建版本重新启动即可；无需清理 Kubo repo 或重建 Swarm 身份。

## 3. 真实环境部署自测证据（`scott-fleet`）

主会话已完成 Windows `scott-office-pc` 与 Ubuntu `scott-office-ubuntu`
的真实联调部署与自测，一手观测结果如下：

1. **Ubuntu 隔离部署运行状态**：
   - 状态目录：`~/.local/share/ipab-pivot-ready-3e89e469`（运行时：Node
     `v26.14.0`）
   - 受管 `ipab daemon` PID：`2963872`（本地 Status
     UI：`http://127.0.0.1:37591/`）
   - 受管 Kubo 进程 PID：`2963950`
2. **Kubo 真实 `p2p/ls` 监听核实**：
   - 查询受管 Kubo
     `/api/v0/p2p/ls`，仅存在唯一匹配的入站监听记录（无重复条目、无错配地址）：
     - `Protocol`: `"/x/ipab-pivot/1.0.0"`
     - `ListenAddress`:
       `"/p2p/12D3KooWEBzsyZ75aZQ4muYYMwdjdtCvNSapkbcaGEQgsmh8AptQ"`
     - `TargetAddress`: `"/ip4/127.0.0.1/tcp/36755"`
3. **跨节点真实业务 RPC 闭环**：
   - `GET /v1/status` 返回就绪态：
     ```json
     {
       "v": 1,
       "ready": true,
       "headCid": "bafybeihjrgwcv4g5kdtmivnflb3jhvk2xltmfx5j3kovydqswtbgp4fqtu",
       "indexedHeadCid": "bafybeihjrgwcv4g5kdtmivnflb3jhvk2xltmfx5j3kovydqswtbgp4fqtu",
       "syncError": null
     }
     ```
   - Windows 侧 `ipab daemon`（PID `49072`）自动触发 `replicate` 点亮成功；
   - 手动执行
     `ipab --json --swarm scott-fleet swarm replicate --pivot scott-office-ubuntu`
     幂等返回 `ready`；
   - 执行 `ipab --swarm scott-fleet search ipab` 正常命中远端 Ubuntu
     Pivot 索引。

## 4. 用户亲手验收检查清单

请按以下步骤亲手操作验证真实部署结果；全部确认无误后，明确回复接受本
`deployment` 交付物，再由流程记录 `authority: "user"` 的 `accept` 事件：

1. **确认基础运行态与 Status UI**：
   - 打开 Ubuntu Pivot 的 Status
     UI（`http://127.0.0.1:37591/`）及 Windows 端 daemon 状态，确认
     `scott-fleet` 下 Pivot 节点 `Receipt RPC` 显示
     `Listening`（`receiptRpc.active: true`）。
2. **验证主动清除监听后的自动自愈**：
   - 在 Ubuntu 受管 Kubo 上通过
     `/api/v0/p2p/close?protocol=%2Fx%2Fipab-pivot%2F1.0.0&listen-address=%2Fp2p%2F12D3KooWEBzsyZ75aZQ4muYYMwdjdtCvNSapkbcaGEQgsmh8AptQ`
     手动关闭入站监听；
   - 等待一个 daemon 巡检周期（约 30–45 秒）后再次查询 `p2p/ls`，确认
     `/x/ipab-pivot/1.0.0`
     已自动重新挂载至同一本地回环目标地址且仅有一条入站记录，daemon 日志中出现
     `Re-mounted Pivot P2P listener` 诊断信息。
3. **验证 Kubo 意外退出后的自动拉起与监听恢复**：
   - 终止 Ubuntu 受管 Kubo 进程（不重启 `ipab daemon`），确认在拉起前 Status
     UI 不会长期误报 `Listening`；
   - 等待一个巡检周期（约 30–45 秒），确认 `ipab daemon`
     自动拉起新的受管 Kubo 进程并重新挂载 `/x/ipab-pivot/1.0.0`。
4. **验证跨端业务 RPC 恢复**：
   - 在 Windows 端执行：
     - `ipab --json --swarm scott-fleet swarm replicate --pivot scott-office-ubuntu`（确认返回
       `ready`）；
     - `ipab --swarm scott-fleet search ipab`（确认正常返回远端 Ubuntu
       Pivot 索引结果，无 `ECONNRESET`）。

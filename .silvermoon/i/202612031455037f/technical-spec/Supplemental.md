# 补充设计：内部锁收口、豁免命令与生态／测试夹具适配

本文档回应 `research-scope/Spec.md`
中未勾选「用户关注」但影响工程落地的补充调研问题（Q5、Q8）。

---

## 1. Q5：既有 `withPrivateLock`（`operation.sqlite`）的收口边界

当前代码库在以下位置使用了基于目录级 `operation.sqlite` 的 `withPrivateLock`：

| 位置                                                                        | 原用途                                                 | 改造后策略                                                               | 原因                                                                                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/daemon.ts` (`swarm-daemon/launch`)                            | 并发按需拉起 Daemon 时的启动防重                       | **保留跨进程锁**                                                         | 多个 CLI 进程在 Daemon 尚未就绪时并发拉起，必须跨进程互斥                                                  |
| `apps/cli/src/swarm.ts` (`swarm-daemon`)                                    | Daemon 单实例生命周期锁                                | **保留跨进程锁**                                                         | 防止同一 `state-dir` 启动第二个 Daemon 进程                                                                |
| `apps/cli/src/swarm.ts` (per-Swarm 操作锁、`pivot-index-*` 锁、成员/缓存锁) | 防止多 CLI 与 Daemon 并发改写同一 Swarm 本地文件或索引 | **收归 Daemon 进程内 Keyed Async Mutex**                                 | 全部 Swarm 业务操作已收归 Daemon 单进程，进程内按 key 串行即可，零 `operation.sqlite` 开闭开销与锁文件争用 |
| `apps/cli/src/kubo.ts` / `kubo-install.ts`                                  | Kubo 安装与节点启动互斥                                | **收归 Daemon 进程内 Keyed Mutex，仅在 `doctor` 可触发路径保留跨进程锁** | 常规启动全在 Daemon 内完成；`doctor` 可能独立检查或修复安装目录，安装锁保留跨进程安全边界                  |
| `apps/cli/src/skills.ts`                                                    | 全局 Skills 安装 ledger 锁                             | **保留跨进程锁**                                                         | Skills 全局 ledger 位于用户 `HOME` 下，可能被不同 `state-dir` 的 Daemon 或 `doctor --fix` 并发访问         |

**总结**：高频的 per-Swarm 与索引锁全部转为进程内 Keyed Async Mutex；涉及跨
`state-dir` 共享资源（HOME Skills
ledger）或 Daemon 自身启停/单实例边界的锁继续保留跨进程互斥，兼顾性能与安全。

---

## 2. Q8：豁免命令（`doctor`）与内部调用方／测试夹具适配

### 2.1 `ipab doctor` 的隔离与安全边界

- **只读诊断（`ipab doctor`）**：
  - 绝不触发
    `ensureDaemon`（即使 Daemon 未运行或崩溃，仍能正常报告全部检查项）；
  - 检查 `state.sqlite`
    完整性与权限时延续现有只读快照复制机制，不与运行中 Daemon 争抢写锁；
  - 额外可只读探测 `daemonEndpoint(stateDir)`
    并展示当前 Daemon 运行状态与 UI 地址。
- **授权修复（`ipab doctor --fix`）**：
  - 仅在需要修改共享状态目录权限或修复受保护文件时，若检测到目标 `state-dir`
    存在活跃 Daemon，优先提示用户或通过受鉴权 `/v1/daemon/shutdown`
    优雅暂停后再执行修复，避免修复过程与活跃写入冲突。

### 2.2 仓库内其他调用方适配

1. **`silvermoon/cli`（以及 `silvermoon/check-*`）**：
   - `silvermoon/cli/src/ipab-bridge.ts` 通过子进程调用 `@ipab/cli`（传
     `--state-dir`）；薄 CLI 自动按需拉起本机 Daemon 对其完全透明，且因纯
     `local`
     Swarm 的 Daemon 不启动 Kubo、冷启动毫秒级，连续调用复用热 Daemon 反而显著降低耗时。
   - `silvermoon/check-project/test/bundle.test.ts` 等通过
     `import { runCli } from "@ipab/cli"`
     在进程内运行单测：需确保单测结束后能优雅清理临时 `--state-dir`
     的 Daemon，不留孤儿进程。
2. **自动化测试夹具（`apps/cli/test`、`bundles/variables-worker/test` 等）**：
   - 为避免数百个使用独立临时 `--state-dir`
     的 Vitest 单元测试各自留下常驻后台 Daemon 进程，提供两层保障：
     1. **测试环境可控模式**：在 `runCli` 的可选测试依赖／环境变量层面支持：
        - 真实端到端／守护进程集成测试使用真实按需拉起 + 夹具 `afterEach`
          调用受鉴权 `/v1/daemon/shutdown` 显式关闭，并设置兜底
          `IPAB_DAEMON_IDLE_TIMEOUT_MS`；
        - 纯命令行行为单元测试支持在进程内挂载同套 Daemon
          Server（真实走回环 HTTP + NDJSON + 单所有者
          `State`/`Retention`，但与测试生命周期绑定，测试结束自动
          `close()`），既真实覆盖薄 CLI ↔
          Daemon 完整链路，又零孤儿进程、零端口/文件句柄泄漏，且不拖慢日常 CI。
     2. **Windows 文件占用清理**：测试夹具在删除临时 `--state-dir`
        前，先等待对应 Daemon 完全退出并关闭 SQLite 句柄，遵守既有 Windows 文件句柄释放约束。

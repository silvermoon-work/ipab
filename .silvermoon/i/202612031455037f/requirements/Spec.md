# 需求规格：CLI 薄包装层化与 Daemon 统一执行、存储协调及观测

## 1. 问题背景与核心痛点

### 1.1 跨进程 SQLite 锁冲突与前台阻塞

当前架构下，`ipab daemon` 与前台独立启动的 `ipab` CLI 进程会并发直接访问同一
`state-dir` 下的多个 SQLite 数据库（主状态库 `state.sqlite`、内容保留协调库
`retention.sqlite` 及其跨进程互斥库 `mutex.sqlite`，以及各类目录级
`operation.sqlite`）。

当本机后台 `ipab daemon`
正在执行 Swarm 同步（例如跨公网／Tailscale 中继拉取新发布的 App
Bundle 或同步 HEAD 闭包）时，同一设备上前台执行
`ipab open`（甚至读取本地已有内容）会长时间卡在等锁状态，超过 30 秒后直接失败：

```text
Error: Retention coordination is unavailable.
```

典型根因包括：

1. **跨进程粗粒度持锁与长耗时 I/O 耦合**：`packages/ipfs-store/src/retention.ts`
   中 `retain`、`retainDirect`、`reconcile` 等操作在持有跨进程 SQLite
   `BEGIN IMMEDIATE`
   互斥锁期间直接执行全树网络拉块与 DAG 遍历（`ensure`），导致后台同步长时间独占互斥锁。
2. **多进程分散访问导致协调困难**：每个前台 CLI 进程都独立打开 `State` 与
   `IpfsStore`、执行
   `recoverInactive`、申请临时保留与写状态库，与后台 Daemon 形成多进程竞争。

### 1.2 缺乏统一的访问记录与慢操作可观测性

由于各个 CLI 命令与 Daemon 分别直连本地 SQLite 与 Store，目前缺少统一的访问日志与慢 SQL／慢操作记录，难以系统性排查哪些请求、哪些 SQL 或哪些内容读取存在不必要的耗时或重复执行。

---

## 2. 预期目标

1. **CLI 演进为 Daemon 的薄包装层**
   - 前台 `ipab`
     CLI 进程不再直接执行实质性的业务操作、状态库读写、Store 保留协调或 Swarm 网络逻辑，而是作为客户端连接当前
     `state-dir` 对应的本机 Daemon，将命令执行交由 Daemon 统一协调与执行。
   - CLI 仅保留轻量前台职责：命令行参数解析、按需拉起／连接本机 Daemon、终端 I/O 与交互确认桥接（stdin/stdout/stderr、TTY 确认、退出码传递与
     `SIGINT`/`SIGTERM` 取消转发），以及必要的本地 App 进程交互配合（确保 `open`
     / `exec` 与 Open App 会话体验无损）。

2. **统一按需拉起与彻底收口（仅诊断／自举命令豁免）**
   - 除极少数离线自举或故障诊断命令（`--help`、`--version`、`doctor`、`daemon`
     自身启动入口）外，所有业务命令——包括 `local` Swarm、纯本地
     `open`/`exec`/`pin`/`history`/`config`/`store`/`build`/`bundle` 以及
     `daemon ui`——统一按需自动拉起并连接当前 `state-dir` 的本机 Daemon。
   - 不再长期维护“无 Daemon 时 CLI 直连业务库、有 Daemon 时多进程竞争”的双轨业务路径；保留不安装系统服务／登录自启的既有原则。

3. **Daemon 单一所有者协调，消除锁争用阻塞**
   - 本机 Daemon 成为 `state-dir` 下 `state.sqlite` 与 `retention.sqlite`
     等核心存储的唯一活跃所有者，消除多进程争抢 SQLite 跨进程锁的问题。
   - Daemon 内部对并发请求进行合理调度，将“短临界区元数据读写”与“长耗时网络／磁盘内容获取、后台同步”解耦，确保后台同步或慢速拉块不会阻塞前台高优先级操作（如
     `ipab open` 本地已有 Bundle、`config`/`pin`/`history`
     查询等），同时完整保留 GC 安全性、durable intent 与崩溃恢复语义。

4. **由 Daemon 统一记录访问与慢操作观测，并直接融入 Daemon 自带 UI**
   - 借助 Daemon 单一执行入口，由 Daemon 统一记录所有业务命令请求、关键 Store/协调操作以及 SQLite 访问的耗时与异常（含队列等待、临界区耗时、慢 SQL、慢内容获取及失败原因）。
   - 默认记录慢操作与异常，并支持按需开启更细粒度的访问追踪，便于后续识别和定向优化不必要的慢 SQL 或重复操作；日志严格脱敏且不写回被观测的业务数据库。
   - 既然 Daemon 作为长期常驻进程存在，直接复用并增强 Daemon 内置的本机回环 WebUI（Daemon 自带 UI）：将命令访问记录、活跃任务状态、慢 SQL／慢操作观测与现有 Swarm／Pivot／Kubo 诊断视图统一合并展示在同一只读界面中，无需额外部署或拉起独立观测界面。

---

## 3. 范围与非目标

### 3.1 本次范围

- **CLI →
  Daemon 统一代理与命令执行模型**：定义本机 Daemon 通信与会话协议（支持流式输出、交互确认、取消信号与退出码），将业务命令的实质逻辑收归 Daemon。
- **按需拉起与生命周期管理**：统一所有非豁免 CLI 命令按需拉起当前 `state-dir`
  单例 Daemon，明确优雅退出、崩溃自愈与单实例互斥机制。
- **Daemon 内部存储与并发协调重构**：消除多进程竞争 `state.sqlite` /
  `retention.sqlite`
  的必要性；拆分长耗时 I/O 与元数据临界区，解决后台同步阻塞前台 `open` 的问题。
- **统一观测与 Daemon 自带 UI 合并增强**：在 Daemon 侧统一采集请求级、协调级与 SQL 级耗时与诊断记录，直接合并进 Daemon 内置回环只读 WebUI（统一展示 Swarm 状态、活跃/历史命令请求、慢 SQL／慢操作与脱敏诊断日志）。
- **文档与测试同步更新**：更新 `README.md`、`docs/`
  中关于 Daemon 职责、按需拉起范围（含 `local`
  Swarm）与存储架构的说明，并补齐自动化与端到端验证用例。

### 3.2 必须保持的既有约束

- **跨平台兼容**：在 macOS、Linux、Windows 上一致工作，保持现有文件权限与 Windows
  ACL 安全模型。
- **安全边界**：Daemon 通信仅限本机回环隔离与强鉴权，不暴露任何私钥、`swarm.key`、API
  Key、Kubo token 或 Daemon token；不引入系统级自启。
- **故障可诊断**：`ipab doctor`
  在 Daemon 未启动、端口异常或状态损坏时仍可独立执行只读诊断与授权修复，不受 Daemon 不可用拖累。
- **数据安全不退化**：不破坏 Store
  GC 保护、未完成导入清理、进程异常退出后的残留持有（hold）回收语义，也不隐式迁移既有 Swarm
  State。

### 3.3 非目标

- 不引入外部独立数据库服务（仍基于本机 SQLite 与文件系统 Store）。
- 不修改远程 Swarm 组网协议、Pivot RPC 协议或 Cloudflare Variables
  Worker 线上接口。
- 不支持跨机器远程控制本机 Daemon。
- 不在本次需求中夹带与 Daemon 接管及观测无关的业务功能变更。

---

## 4. 验收标准

1. **消除后台同步阻塞前台 `open`**
   - 当后台 Daemon 正在执行慢速 Swarm 同步或跨中继大块拉取（持续超过 30 秒）时，并发执行前台
     `ipab open`（本地已有内容或 `local` Swarm）及其他轻量命令（如
     `config get`、`pin list`、`history list`）能快速响应，不再卡在等锁或报
     `Retention coordination is unavailable.`。
2. **CLI 薄包装层与彻底收口**
   - 除显式豁免命令（`--help`、`--version`、`doctor`、`daemon`
     自身启动入口）外，所有 CLI 业务命令及 `daemon ui`
     均通过按需拉起的本机 Daemon 执行实质逻辑或访问自带 UI，不再由多个独立业务进程并发争抢
     `state.sqlite` / `retention.sqlite` 跨进程锁。
   - 包括 `local`
     Swarm 与纯本地命令在内，均可无缝自动拉起并使用本机 Daemon，且不安装系统／登录自启。
3. **终端交互与 App 执行完整兼容**
   - 需要标准输入输出、交互确认（`--yes` / TTY confirm）、`Ctrl-C`/`SIGTERM`
     中断取消、真实退出码传递以及 `open` / `exec` 运行 App（含 Open App
     Web/MCP 会话与本地目录快照）的场景保持原有行为与用户体验。
4. **统一访问记录、慢 SQL 观测与 Daemon 自带 UI 可用**
   - Daemon 能统一记录每次命令请求及底层 SQL/Store 关键操作的耗时、慢阈值告警与错误诊断；
   - 观测数据经过脱敏（不含密钥、token 或敏感参数原文），不写回被观测的业务 SQLite，且在排查慢操作时可直接关联到具体命令、阶段与 SQL 语句指纹；
   - Daemon 自带的本机回环只读 WebUI 直接整合展示上述访问记录、慢操作观测与现有 Swarm 状态，保持原有回环安全与只读约束。
5. **质量门禁与无回归**
   - 跨平台行为与安全检查保持通过；`pnpm check`、完整测试及覆盖率门禁全部通过；GC、崩溃恢复与既有 Swarm/本地工作流无功能退化。

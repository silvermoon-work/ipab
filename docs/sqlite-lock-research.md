# SQLite 锁阻塞与本地 Store / `pre-push` 性能调研及架构设计报告

> 初始调研：2026-12-04  
> 最新同步复核：2026-12-07（已 rebase 到 `origin/main` `254c42a` /
> `@ipab/cli@0.1.0-rc.17`）  
> 分支：`agents/sqlite-lock-issue-research`  
> 状态：
>
> - **日常 SQLite 锁阻塞主因**：主线 `24fc5e1`
>   已通过薄 CLI + 单实例 Daemon + 无锁两阶段 Retention 基本解决；
> - **测试与宿主机全局环境隔离**：本分支已完成并 rebase 到最新主线（`fc59e39`）；
> - **`pre-push`（`pnpm check`）超时与 `EBUSY` 阻塞**：已完成定向修复，全仓
>   `pnpm check`（48/48 tasks，含 `@ipab/cli#test-ci` 716 passed / 0
>   failed）已完整通过；
> - **后续增量优化**：`IpfsStore.localClosure` 跨 root 去重、`owners`
>   空行/索引治理、Daemon 按 HEAD 幂等跳过等项将单开 Silvermoon Idea 持续跟踪。

---

## 2026-12-15：I39 Windows SQLite 文件清理竞态

本次报告的准确失败为 `apps/cli/test/cli-redesign.test.ts` 的 I39 Daemon
完整生命周期测试，在 `rm` 清理 `state.sqlite-shm` 时收到文件系统 `EBUSY`；
不是执行 SQL 时的 `SQLITE_BUSY`／`SQLITE_LOCKED`。原运行没有保留堆栈或
占用进程信息，因此不能据此认定原占用者或数据库连接泄漏。

源码中正常的 Daemon 退出会等待请求、Session、Store 和 State 清理；
`stopDaemon` 则轮询 PID 存活及 endpoint。Windows Node 26.14.0 受控实验中，
子进程打开 WAL 数据库、不显式关库便退出，父进程在 PID 探测返回已退出后立即
删除目录，100 次中有 78 次文件系统 `EBUSY`（此前两轮为 83/100、88/100）。
同轮实验中，显式关库、等待子进程 `close`、使用既有的有界 `rm` 重试，
三组各 100 次均无删除失败。这证明 PID 已退出不等于父进程已观察到完整的
子进程关闭，但不等于稳定复现了原 I39。

I39 的清理应保留真实 CLI／Daemon 操作，收集该测试实际启动的 Daemon
子进程的 `close` Promise，在停止 Daemon 后等待这些 Promise，再删除目录。
观察 `spawn` 时必须透传到真实实现，不模拟进程或 HTTP 服务；失败不能吞掉。
测试保持原有时限与 release-e2e 分类，不修改 SQLite 锁策略、协商退出协议、
覆盖率门槛或测试重试配置。

---

## 0. 2026-12-07 同步最新主线后的进展复核

2026-12-05 至 2026-12-07 期间，`origin/main`
合入了 120+ 次提交，最关键的架构演进包括：

- `24fc5e1`：**薄 CLI 包装层 + Daemon 五域回环 HTTP API + 无锁两阶段 Retention +
  `DaemonTelemetry`**；
- `3028c82`：唤醒 Daemon 同步循环并支持 ephemeral Daemon 晋升；
- `e87d5c5`：核心仓瘦身与生态拆仓（`silvermoon`、Slides、孵化 Apps 独立出仓）；
- `70351e1` / `322fdde` / `fb04230` / `254c42a`：自托管 Hub
  v1 服务端、零 Kubo 客户端、Owner Web UI 及 90%+ 覆盖率补齐（发布候选
  `rc.17`）。

### 0.1 逐项核对：已解决 vs 仍未解决

| 原调研发现的问题                                                                                         | 最新 `origin/main`（`254c42a`）状态                   | 现状代码与实测依据                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. `Retention` 跨异步块 I/O 霸占 `mutex.sqlite`（日常卡顿头号根因）**                                  | **已解决**                                            | `packages/ipfs-store/src/retention.ts` 已将 `pin` / `retain` / `stage` / `finish` / `importBatch` / `reconcile` 改为**无锁两阶段 prepare**（锁外异步 `runPrepare`，锁内仅短事务改元数据）；Daemon 内启用 `singleProcessCoordination: true` 与 `KeyedMutex`（`apps/cli/src/daemon-api.ts`）；常规 CLI 命令经薄客户端复用同 `state-dir` 单实例 Daemon（`apps/cli/src/cli-daemon.ts`）。 |
| **2. `reconcile()` 重扫全库所有已 `pinned` root 的磁盘块**                                               | **核心读盘放大已解决；表结构与空行未清理**            | `reconcileInTable` 仅对 `phase !== "pinned" && phase !== "stage-pending"` 的 root 调用 `runPrepare`，不再重读全库已 `pinned` root。但 `allRoots()` 仍全表读取并 `JSON.parse` 所有 `owners(id, roots)` 行，且 `roots='[]'` 僵尸空行仍未删除。                                                                                                                                          |
| **3. `gc()` / `usage()` 跨 root 5.83× 重复读盘**                                                         | **未解决**                                            | `packages/ipfs-store/src/store.ts` 的 `localClosure()` 仍对每个 root 独立创建 `new Map()`；`Retention.maintain()` 仍全程持协调锁执行全量标记。                                                                                                                                                                                                                                        |
| **4. `daemon` 每 60s 无条件全量同步 + `retainDaemonRoots` 4 次抢锁**                                     | **未解决（冲击已大幅缓解）**                          | `apps/cli/src/skills.ts` 的 `syncDaemonSwarm` 仍无 HEAD 幂等跳过；`apps/cli/src/swarm.ts` 的 `retainDaemonRoots` 仍串行执行 `recoverOwner([]) -> retain -> confirmRetained -> reconcile`。因无锁 prepare 与跳过已 pin 块，单次持锁冲击显著下降，但空转写入与短暂清空窗口仍在。                                                                                                        |
| **5. `new State()` 只读也执行 WAL + 15 条 DDL + `BEGIN IMMEDIATE` + 同步 `busy_timeout=5000`**           | **未解决（日常冲突被薄 CLI 缓解，但冷启动开销仍在）** | `apps/cli/src/state.ts` 尚未引入 `PRAGMA user_version` 门控。虽然日常多命令收敛到单 Daemon，但在 `doctor`、免 Daemon 命令及测试中每次 `new State()` 仍需走完 `enableWal` + 全套 DDL + 写事务。                                                                                                                                                                                        |
| **6. 测试与宿主机全局 Store / State 隔离**                                                               | **主线仅局部修补；本分支已补齐全局兜底（`fc59e39`）** | 主线已为 `skills-cli.test.ts` 与 `variables-worker/test/mvp.test.ts` 补了 `TASK_CONTENT_CONFIG`，但未做 `env` 全链路透传（`packages/ipfs-store/src/node.ts`、`apps/cli/src/config.ts`、`apps/cli/src/daemon-api.ts`、`apps/cli/src/skills.ts` `officialSkillsPortFor`）与 `vitest.setup.ts` 全局兜底隔离。                                                                            |
| **7. Windows NTFS 串行 `file.sync()` + 测试中薄 CLI 临时 Daemon 反复冷启动（当前 `pre-push` 失败主因）** | **未解决，且新测试集暴露面扩大**                      | 见 0.2 实测结果。                                                                                                                                                                                                                                                                                                                                                                     |

### 0.2 最新代码下 `pnpm check` / `@ipab/cli#test-ci` 实测（2026-12-07）

- **静态与构建门禁全部通过**：`format-check`、`build`（24/24）、`lint-package`（14/14）、`typecheck`（34/34）、`lint`（0
  warnings / 0 errors）。
- **此前失败的 3 个 CLI 测试文件已全部转绿**：`commands-on-unixfs.test.ts`、`swarm-fs.test.ts`、`skills-cli.test.ts`
  全部通过。
- **但 `@ipab/cli#test-ci` 仍失败 12 项（691 通过 / 12 失败 /
  383 跳过），全部为 5,000 ms 超时**（外加 1 处超时未收尾导致的 Windows
  `EBUSY: unlink state.sqlite`）：
  1. `apps/cli/test/daemon-api.test.ts`：**5 项超时**（`TC-API-03`、`TC-API-04`
     及 3 条综合覆盖用例）+ 1 处 `EBUSY: unlink .../pin-state/state.sqlite`；
  2. `apps/cli/test/hub-mvp.test.ts`：**4 项超时**（`TC-11`
     及 3 条综合覆盖用例）；
  3. `apps/cli/test/fs-cli.test.ts`：**3 项超时**（`TC-C3`、`TC-C4`、`TC-C5`）。
- 并行 `pnpm check` 期间，`@ipab/bundle-viewer-sdk` 的
  `browser.test.ts`（`jsdom`）还偶发过 1 次 Vitest worker 启动超时（单独重跑 8.3
  s 全部通过）。

### 0.3 当前 `pre-push` 超时的直接诱因假设（待逐项实测验证）

1. **`ensureLocalSwarm` 逐块串行 `file.sync()`**：`apps/cli/src/swarm.ts` 中
   `ensureLocalSwarm` 仍使用 `for (...) await context.store.put(...)`
   串行落盘内置模板与 Skill 的全部内容块，NTFS 上单次初始化消耗 1–2 秒以上（直接拖慢
   `daemon-api.test.ts` `TC-API-03` 与 `fs-cli.test.ts`）。
2. **`State` 每次构造重复跑 `enableWal` + 15 条 DDL +
   `BEGIN IMMEDIATE`**：在没有 `PRAGMA user_version` 门控的情况下，每次新建
   `State` 都要执行完整 schema 初始化和写事务。
3. **薄 CLI 在 Vitest 中每次 `cli()`
   调用都临时冷启动/销毁一次进程内 Daemon**：`apps/cli/src/cli-daemon.ts` 的
   `useEphemeral` 路径每次 `cli(stateDir, ...)` 都重新构建 `DaemonService` +
   `new State()` + `serveDaemon()`（含 `writePrivate` `endpoint.json`
   `fsync`）+ 回环 HTTP + 清理；而 `fs-cli.test.ts` 单条用例串行调用了 10–15 次
   `cli()`，叠加在 5,000 ms 内必然超时。
4. **`hub-mvp.test.ts` 与 `daemon-api.test.ts` 中的超长复合用例**：部分单条
   `it(...)`
   串联了多轮完整端到端流程（Ed25519 鉴权、多份 CAR/Bundle 构建落盘、`hub serve`
   / `hub ui` / `openCliClient` / 多个独立 `State` 目录的 Windows PowerShell
   ACL 初始化），在 5,000 ms 默认超时下几乎没有余量；且超时时若进程内 `State` /
   `DaemonService` 未及时关闭，Windows 清理钩子会立刻触发 `EBUSY`。

### 0.4 更新后的收敛计划与落地结果

1. **优先项（已完成）——消除 `pre-push`（`pnpm check`）全部超时与 `EBUSY`**：
   - `State`（`apps/cli/src/state.ts`）引入 `PRAGMA user_version = 1`
     快速打开门控，已迁移 WAL 库零写锁跳过 `enableWal`、DDL 与迁移事务；
   - `ensureLocalSwarm`、`createSwarm`、`jsonBundle`（`apps/cli/src/swarm.ts`）与
     `hub-server.ts` / `hub-client.ts` 改为有界并发写块（并发 16）+ 批量 UnixFS
     变更（`ensureLocalSwarm` 冷启 **12,309 ms → 1,513 ms**）；
   - `serveDaemon` /
     `openCliClient`（`apps/cli/src/daemon.ts`、`cli-daemon.ts`）为进程内
     ephemeral 会话省去冗余 `endpoint.json` `fsync` 与 `/health` 往返（冷/热启
     **941 / 99 ms → 69 / 5.4 ms**）；
   - 新增 `private-parent-cache.ts`，在已验证私有父目录（按
     `dev:ino:birthtimeMs`）下复用 Windows ACL 继承，减少冗余 PowerShell 进程；
   - 完善测试句柄释放清理并拆分单条过重复合用例（100% 保留断言与 90%+
     覆盖率门槛），全仓 `pnpm check` 48/48 tasks 全部通过。
2. **次优先项（转入后续 Silvermoon Idea 跟踪）**：
   - `IpfsStore.localClosure` 跨 root 共享 visited 去重（6× 加速 `gc()` /
     `usage()`）；
   - `Retention` `owners` 清理僵尸空行并评估关系化 `owner_roots`；
   - `daemon` 按 `headCid` 幂等跳过未变化 Swarm 的周期同步，并将
     `retainDaemonRoots` 合并为原子替换。

---

> 以下第 1–5 节保留 2026-12-04 初始调研时的原始取证数据、架构对比与设计推演，作为历史基线参考。

## 1. 结论前置（2026-12-04 初始基线）

用户反馈的两类痛点——**日常使用 `ipab` 经常因 SQLite 锁卡很久**，以及
**`pre-push`
hook 被大量超时和 SQLite 占用阻塞**——并不是单一的“SQLite 并发能力不够”，而是
**四个独立结构性问题叠加放大** 的结果：

1. **测试环境与宿主机全局 Store 串扰（已通过 `305419c` 隔离）**：此前部分 CLI /
   Bundle / Silvermoon 测试未隔离 `TASK_CONTENT_CONFIG` 与
   `HOME`，直接打进开发者本机全局 Store（`~/.silvermoon.work/content`）与宿主机
   `ipab daemon` 争抢
   `retention/mutex.sqlite`，并往宿主库里泄漏了数百个孤儿 owner。
2. **日常卡顿头号根因：`Retention.reconcile()` 是全局 $O(\text{全库所有 Owner}
   \times \text{所有 DAG 块})$ 且全程霸占跨进程排他锁
   `mutex.sqlite`**：改一个 owner 会重扫全库所有 owner 的全部 598 个 root、5.83 倍重复读盘校验、并做 1,196 次无事务
   `synchronous=FULL` 写入；同时 `ipab daemon`
   每 60 秒无论 HEAD 是否变化都会触发 5–6 次全库 `reconcile()`，导致单次持锁
   **>12.2 秒**，且随历史记录与发布次数单调恶化，存在逼近 30 秒抢锁超时的 $O(N)$ 悬崖。
3. **`state.sqlite` 与 `operation.sqlite` 的隐性阻塞**：每次 `new State()`
   哪怕执行只读命令都会抢写锁（`enableWal` + 15 条 DDL +
   `BEGIN IMMEDIATE`）；`DatabaseSync` 的同步 `busy_timeout=5000`
   会直接冻结 Node.js 事件循环；`withPrivateLock`（`operation.sqlite`）把 100ms 轮询锁跨在网络请求、子进程和
   `reconcile` 外面。
4. **隔离后 `pre-push` 仍存在的非锁慢点**：Windows NTFS 上
   `SharedContent.publish()` 对每个内容块串行调用
   `file.sync()`（`FlushFileBuffers`），配合新建 `stateDir` 时的同步 PowerShell
   ACL 初始化，使部分 `local` Swarm 单元测试在 0 次 `SQLITE_BUSY` 下仍耗时
   **5.5 秒**，在 `turbo --concurrency=2` × `vitest maxWorkers=2`
   下频繁击穿 5 秒默认超时，进而因超时未收敛引发 Windows
   `state.sqlite-shm`/`-wal` 的 `EBUSY`。

---

## 2. 量化诊断与实测证据

### 2.1 宿主机真实全局 Store 规模与持锁观测（只读采样）

只读检查本机全局内容库（`C:\Users\...\ .silvermoon.work\content\retention\retention.sqlite`）与状态库（`state.sqlite`）：

| 观测维度                               |                    实测值 | 根因说明                                                                                       |
| -------------------------------------- | ------------------------: | ---------------------------------------------------------------------------------------------- |
| `retention.sqlite` `owners` 总行数     |                   **895** | 其中 **455 行是 `roots='[]'` 僵尸空行**（从未 `DELETE`）；340 行来自其他/测试 `state-dir` 泄漏 |
| 当前活跃 `state.sqlite` `holds`        |                   **207** | 170 条运行历史 + 29 条 pin + 8 个活进程                                                        |
| 非空永久 `publication:*` owners        |                    **41** | 发布时创建的 `publication:<cid>` 从未回收（合计 268 条 root 引用）                             |
| 残留 `intents` 行数                    |                    **34** | 全为未清理的 `publication:*` intent（总 count=36）                                             |
| 唯一受保护 root 总数                   |                   **598** | 520 个合法 root + 78 个仅由泄漏测试 owner 持有的孤儿 root                                      |
| 物理内容块                             |   **2,767 块 / 52.99 MB** | `blocks/` 目录                                                                                 |
| 闲置时 `mutex.sqlite-journal` 被动观测 | **单次连续持锁 >12.2 秒** | 20 秒窗口内占 **61%**（零前台 `ipab` 命令，纯后台 `daemon` 触发）                              |

### 2.2 单次 `reconcile()` 耗时拆解实测

对照 `packages/ipfs-store/src/retention.ts`（`reconcile` / `ensure` /
`allRoots`）与
`packages/ipfs-store/src/store.ts`（`coordinator`），在宿主机真实 598 个 root 上做只读遍历基准，并在临时库上测试 SQLite 写入模式：

| 环节                                  | 现状实现                                                                             | 优化参照                                                                    |                  倍率 / 差距 |
| ------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------: |
| 598 个 root 的磁盘读取与 SHA-256 校验 | 每 root 新建 `retainedBlocks = new Map()`：**9,081 次块读取 / 244.16 MB / 4,764 ms** | 跨 root 共享一次 visited 集合：**1,557 次块读取 / 35.93 MB / 783 ms**       | **5.83× 读放大 / 6.1× 耗时** |
| 598 × 2 = 1,196 次 `pins` 状态写入    | 无事务包裹 + `synchronous=FULL`：**824 ms**                                          | 合并为 1 个事务 + `synchronous=FULL`：**3 ms**（`NORMAL` 自动提交为 69 ms） |                **275× 差距** |
| 单次 `reconcile()` 估算总耗时         | **~5.6 s（热缓存）至 >12 s（实际并发/冷负载）**                                      | 增量 $O(\Delta)$ 无变化：**0 读盘 / <1 ms**                                 |                  **>5,000×** |

叠加 `ipab daemon` 的调用模式：

- `apps/cli/src/skills.ts` 的 `syncDaemonSwarm` 每
  `syncInterval`（默认 60 秒）**不管远端 HEAD 是否变化**，依次运行
  `pivot-index`、`skills`、`typeSkills`、`templates`、`registry`，外加
  `syncPivotPublications`，每轮触发 **5–6 次全库 `reconcile()`**。
- `apps/cli/src/swarm.ts` 的 `retainDaemonRoots` 每次内部连续抢 **4 次**
  `mutex.sqlite`：`recoverOwner(owner, [])`（先清空 owner！）→ `retain` →
  `confirmRetained` → `reconcile`。
- 前台 `ipab` 命令本身在
  `Ownership.release()`、`retainPin()`、`localSwarmPointer.write()`
  结束时，也会各自触发一次 5–12 秒的全库 `reconcile()`。

### 2.3 `State`、`DatabaseSync` 与 `withPrivateLock` 实测

- **`new State()` 启动写锁**（`apps/cli/src/state.ts`）：每次构造都运行
  `enableWal`（`PRAGMA journal_mode=WAL` + `Atomics.wait`
  忙等最多 5 秒）、15+ 条 DDL、以及无条件的
  `this.transaction(...)`（`BEGIN IMMEDIATE`）。隔离实验测得：当另一连接持有写事务时，连新建只读
  `State` 实例都会卡住 **5,413 ms** 后以 `SQLITE_BUSY`（`errcode=5`）失败。
- **同步 `busy_timeout` 冻结事件循环**：隔离实验验证 `DatabaseSync` 设置
  `PRAGMA busy_timeout=500` 时，一次冲突等待冻结整个 JS 事件循环 **638 ms**（20
  ms 定时器全程无法触发）。线上 `state.sqlite` 配置为
  `busy_timeout=5000`，意味着 `daemon` 遇到一次写锁冲突就会同步卡死
  `/health`、WebUI、Pivot P2P 请求与所有取消信号最多 5 秒。
- **同进程排队不受 30 秒抢锁预算约束**：`packages/ipfs-store/src/retention.ts`
  中的 `coordinationQueues` 在入队等待时不计算后面的 `30_000 ms`
  抢锁截止时间。隔离实验证实：若队头持锁超过 30 秒，后续未传 `AbortSignal`
  的同进程调用会无限等待（实测 30,155 ms 后才进入抢锁阶段）。
- **`withPrivateLock`（`operation.sqlite`）粒度过粗**（`apps/cli/src/swarm-files.ts`）：使用 100
  ms 固定轮询、无进程内排队，且覆盖大量异步 I/O：
  - `manageSkills` 持 `~/.ipab/skills/operation.sqlite` 跨 `retain` +
    `reconcile` + `npx skills@1.9.1` 子进程；
  - `inspection` 所有 Swarm 共享一把 `swarm-inspections/operation.sqlite`
    跨多次网络请求；
  - `syncPivotReplicationAndIndex` 跨 Kubo `pinAdd` +
    `retainDaemonRoots` + 搜索索引写入。

### 2.4 `pre-push` 隔离前后对照与非锁慢点证据

对此前 `pre-push`
失败的 4 个 CLI 测试文件（28 条用例，单 worker，原始时限）做对照实验：

| 条件                               | 结果                                                          | `skills-cli`（60s 用例）                  | Worker `SQLITE_BUSY` 次数 |
| ---------------------------------- | ------------------------------------------------------------- | ----------------------------------------- | ------------------------: |
| 隔离前（隐式落入宿主机全局 Store） | **16 通过 / 12 失败**（含 `state.sqlite-wal`/`-shm` `EBUSY`） | **60,011 ms 超时**（18,379 次 `fs.open`） |                 **1,083** |
| 显式隔离 Store 后                  | **27 通过 / 1 失败**（仅 `TC-T2` 5s 超时）                    | **7,202 ms 通过**                         |                     **0** |

对隔离后唯一仍超 5 秒的 `commands-on-unixfs.test.ts` `TC-T2`
做底层性能采样（临时诊断预算下完成耗时 **5,538 ms**，**0 次 `SQLITE_BUSY`**）：

- `SharedContent.publish` 执行 **122 次串行 `file.sync()`（NTFS
  `FlushFileBuffers`）**：**1,548 ms**（主要来自 `ensureLocalSwarm`
  逐块串行导入 4 个内置模板 + 1 个 Skill）。
- 首次初始化 `stateDir` 调用 1 次同步 `powershell.exe` 校验/设置 ACL：**438
  ms**。
- SQLite `PRAGMA synchronous=FULL` 建表与写入：**422 ms**（`sql.exec` 386 ms +
  `statement.run` 36 ms）。
- 其余为 CAR 组装、Bundle 校验与多次 `local` Swarm 读写开销。

由此可见，在 `pre-push`（`turbo --concurrency=2` ×
`vitest maxWorkers=2`）并发刷盘下，即使零 SQLite 锁竞争，串行 NTFS `fsync`
也会把 4–5 秒边缘用例推过超时线；超时后异步任务尚未释放 `State`，`afterEach`
在 Windows 上删目录时便会抛出 `EBUSY: unlink state.sqlite-shm/-wal`（与 SQL 层
`SQLITE_BUSY` 属于不同机制）。

---

## 3. 重审五个固有技术假设

在讨论具体改动前，建议把当前实现里被默许成立、但实际值得推翻的五个假设摆到桌面上重新审视：

### 假设 A：_“`reconcile(owner)` 必须重扫并校验全库所有 owner 的全部 DAG 块，且必须持有全局排他锁”_

**为什么不成立**：

- `blocks/<cid>`
  是**不可变内容寻址文件**。读取、校验、新增块之间天然无写-写冲突，也无读-写冲突。
- 整个 Store 里**唯一会删除块文件的操作只有 `gc()`**。`reconcile()`
  本身从不删磁盘块，只增删 `pins` 表中的元数据行；而 `gc()`
  自己在删块前本来就会重新执行全量 mark-and-sweep。
- 把所有 owner 的 root 序列化成 JSON 存在 `owners(id, roots)`
  一列里，导致连回答“root
  X 是否还有其他 owner 引用”这种 O(1) 索引查询，都退化成了全表扫描 + 全量
  `JSON.parse` + 全库重验证。

**推翻后的设计空间**：

- 把 `owners.roots` 关系化为带 `(cid)` 索引的关联表
  `owner_roots(owner_id, cid)`（空 owner 直接删除行，不再留 455 行 `'[]'`）。
- `reconcile(owner, newRoots)` 变为 **$O(\Delta)$ 增量操作**：
  1. 若 `newRoots === oldRoots`：直接 no-op（<1 ms，0 磁盘块读取）。
  2. 对新增且不在 `pins(phase='pinned')`
     的 root：在**不持有全局排他锁**（仅持共享保护）的情况下校验并写入。
  3. 对本次移除的 `oldRoots \ newRoots`：在单次 **<1 ms** SQLite 事务中通过索引
     `SELECT 1 FROM owner_roots / intents / stages WHERE cid=? LIMIT 1`
     检查是否已无任何引用；若无引用则直接从 `pins` 删除该行。
- 即使在 `gc()` / `usage()`
  必须全量校验的场景，也可以在同一次调用内跨所有 root 共享一个
  `verifiedBlocks: Set<string>`（只读基准证明可立刻把 9,081 次读盘降至 1,557 次，提速
  **6 倍**）。

---

### 假设 B：_“多进程 Retention 协调需要独立 `mutex.sqlite` 对所有操作做全局排他，并跨异步块校验持锁”_

**为什么值得推翻**：

- 当前设计把 `mutex.sqlite`
  当成了“整个内容库的粗粒度全局互斥锁”，而且把耗时的异步磁盘读、网络拉取（gateway/Kubo
  read-through）、SHA-256 校验全部包在锁里面。
- 实际上，多进程协调真正需要保证的不变量只有一条：**`gc()`
  扫除阶段不能删掉任何正在被其他进程 `stage` / `retain` / `pin` 保护的块**。
- 换言之，操作之间天然是 **RWLock（多读/多保留并发，仅 `gc()` 排他）**，甚至是
  **无阻塞写入 + `gc()` 安全窗口** 关系：
  - `retain` / `confirm` / `stage` / `reconcile` 彼此修改的只是自己 `owner` 或
    `session` 的行，完全可以在亚毫秒级 `retention.sqlite`
    事务内完成元数据登记，**异步块下载与校验在锁外进行**！
  - `gc()` 是低频显式运维操作，只有 `gc()` 需要避免与并发中的 `stage`/`retain`
    冲突。

**进一步思考：本地 Store 里的 `pins` 表到底扮演什么角色？**

- 历史上 `pins` 表源自对接 Kubo RPC `pin/add` / `pin/rm`
  时的双状态协调机制。现在 Store 已经是纯本地内容寻址目录，`gc()`
  标记阶段也是直接从 `owners ∪ intents ∪ stages` 出发（加上 `pins` 兼容直接
  `store.pin()` 的无 owner pin）。
- 如果区分清楚：
  - **显式无 owner pin**（`store.pin(cid)`）单独存一张 `explicit_pins(cid)`；
  - **owner 引用** 存于带索引的 `owner_roots(owner_id, cid)`；
  - `pins` 视图（或已验证状态表）只做增量维护而不再全库重算，
    就能从根上消除“改一个 owner 牵动全库所有 pin”的耦合。

---

### 假设 C：_“`daemon` 需要每 60 秒无条件全量同步并 `recoverOwner([]) -> retain -> confirm -> reconcile`，且 `publication:*` owner 永久保留”_

**为什么不成立**：

- 当 Swarm 远端 HEAD 没变且上次同步已成功时，重复跑 `pivot-index` / `typeSkills`
  / `templates` / `registry` / `skills` / `pivot-publications`
  没有任何增量价值，却在每分钟制造 5–6 次全库 `reconcile`。
- `retainDaemonRoots` 先调 `recoverOwner(owner, [])` 把旧根清空，再重新
  `retain` + `confirmRetained` +
  `reconcile`，不仅多抢 3 次锁，还在清空与重填之间人为制造了短暂的无保护窗口。
- `publication:<cid>`
  是每次发布时为候选根建的 owner，但发布成功后（已被 Pivot 复制、HEAD 指向或本地 pin 保护）以及失败/被取代后，这些 owner 和 34 个残留
  `intents` **永远没有回收路径**，导致 `retention.sqlite` 只增不减。

**推翻后的设计**：

- `daemon` 对每个 Swarm 按子任务记录
  `lastSyncedHeadCid`；HEAD 未变且上次成功则直接跳过（仍保留连接探活与 Pivot 就绪观测）。
- 新增原子的
  `replaceOwner(owner, nextRoots)`（单次操作完成“追加新根保护 → 校验新增 → 原子替换 owner 集合 → 增量释放无引用旧 pin”），取代 4 步串行调用。
- 明确 `publication:*`
  owner 的生命周期（例如改为有界作用域 owner、发布确认后清理，或提供明确的清理/回收机制与
  `doctor` 诊断）。

---

### 假设 D：_“每次 `new State()` 都要跑 WAL 切换、15 条 DDL 和 `BEGIN IMMEDIATE`，且用同步 `busy_timeout=5000`”_

**为什么不成立**：

- 每次 CLI 启动（包括 `swarm list`、`pin list`、`search`、`history list`
  等纯读命令）都要经历完整 schema 初始化流程和写事务，在已有活跃写者（如
  `daemon` 更新搜索索引或写 header 缓存）时会平白撞锁。
- 在长期运行的 `daemon` 里，同步 `DatabaseSync` + `busy_timeout=5000`
  等于把 SQLite 锁竞争直接升级为整进程事件循环冻结。

**推翻后的设计**：

- 引入 `PRAGMA user_version` schema 版本号：
  - 打开数据库后先执行只读 `PRAGMA user_version`；若已等于最新版本号，**跳过
    `enableWal`、全部 15 条 DDL 和 legacy 表迁移事务**，只读命令全程零写锁！
  - 仅在版本落后或首次建库时执行迁移并写入 `PRAGMA user_version = N`。
- 缩短同步 `busy_timeout`（例如
  `50–200ms`）并在异步写入点提供非阻塞退避重试，避免 `daemon`
  事件循环被单次 SQL 冲突卡死 5 秒。
- 缩窄 `withPrivateLock` 临界区：网络拉取、Kubo RPC、外部 `npx skills`
  安装不应与本地 JSON 账本读写共用同一把长持锁；按 Swarm URL 拆分
  `swarm-inspections` 锁，避免不同 Swarm 互相阻塞。

---

### 假设 E：_“每个不可变内容块写入必须串行执行 NTFS `file.sync()`”_

**现状与权衡**：

- `SharedContent.publish()`
  当前对每个新块执行：`open(tmp, "wx") -> writeFile -> file.sync() -> close -> link(tmp, dst) -> rm(tmp)`。
- 在 `ensureLocalSwarm`、CAR 导入等场景，调用方使用
  `for (...) await store.put(...)` 逐块串行等待，NTFS 上每块一次
  `FlushFileBuffers` 耗时 ~12–15 ms，120 个小块光 `fsync` 就串行耗掉
  **1.5 秒以上**，多 worker 并发测试时放大到 3–5 秒。

这里有两个不同保守程度的选择，需要明确权衡：

1. **不改变耐久性假设（推荐首选）**：
   - 将 `ensureLocalSwarm`
     及批量导入路径改为**有界并发写入**（如并发度 8–16）或批量
     `importBlocks`，让 OS/NVMe 队列并发落盘，实测可大幅压缩串行墙钟时间，同时保持单块
     `file.sync()` 语义不变。
   - 检查 `SharedContent.publish()`
     在“块已存在”路径是否可避免冗余全量校验或在同批次去重。
2. **重新评估耐久性边界（需审慎讨论）**：
   - 问一个底层问题：内容块本身是内容寻址且读取必校验 SHA-256 的不可变文件——在本地缓存/Store 场景下，如果仅在
     `retention.sqlite`
     提交前对本批新块并发 flush，或者在操作系统崩溃极小概率丢最后几十毫秒未落盘块时，是否能接受“块缺失被 SHA-256/ENOENT 显式检出、绝不静默损坏”？
   - 同样地，SQLite WAL 模式下官方保证 `PRAGMA synchronous=NORMAL`
     绝不损坏数据库结构（仅掉电可能回滚尚未 checkpoint 的最后提交）；但因为把
     `pins` 写入合并为单事务后，**哪怕维持 `synchronous=FULL` 也只需要 3
     ms**，所以 SQLite 层面完全没有必要为了性能牺牲
     `FULL`，真正值得讨论的重点是**块文件 `fsync` 并发化 vs 批处理**。

---

## 4. 综合架构路线对比

为了不陷入局部修补，以下对比四条不同程度的架构路线：

| 路线                                                                                | 核心做法                                                                                                                                                                                                                                            | 能否解决日常卡顿                                                                | 能否解决 `pre-push` 边缘超时                                                   | 与 IPAB 现有约束兼容性                                                                         | 实现复杂度与风险                                                       |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **路线 1：增量 Retention + 读写分离 + `daemon` 幂等 + `State` 版本门控 + 并发写块** | 保留 `node:sqlite`（零外部 native 依赖），将 `Retention` 改为 `owner_roots` 关系索引 + $O(\Delta)$ `reconcile` + 仅 `gc()` 排他（或轻量共享租约）；`daemon` 按 HEAD 跳过 + `replaceOwner`；`State` 用 `user_version` 零写锁打开；批量写块有界并发。 | **彻底解决**（单次 `reconcile` 5–12s → <5ms，消除 $O(N)$ 悬崖与事件循环长冻结） | **彻底解决**（消除串行 `fsync` 墙钟堆积，不改超时阈值）                        | **100% 兼容**（零 daemon 离线可用、纯 Node 内置 SQLite、现有公开 API 兼容）                    | **中**（核心在 Retention schema 迁移与 GC 并发正确性验证）             |
| **路线 2：彻底取消 `mutex.sqlite` 跨 I/O 锁 + 无阻塞 GC 模型**                      | 在路线 1 基础上更进一步：完全移除 `mutex.sqlite`，`retention.sqlite` 仅存短事务元数据；`stage`/`retain` 先写短生命期时间戳/PID 租约或直接按“仅回收早于安全宽限期（如 60s）且无引用的块”执行 GC，使 `gc()` 与普通读写也几乎互不阻塞。                | **彻底解决**（连运行 `store gc` 时前台命令几乎无感）                            | **彻底解决**（需配合并发写块）                                                 | **高**（需调整 `store.test.ts` 中断言 `mutex.sqlite` 跨进程阻塞行为的少数实现耦合测试）        | **中-高**（需严格证明宽限期/租约在时钟回拨、慢导入和崩溃下的安全边界） |
| **路线 3：单 Writer 守护进程代理（Local IPC Server）**                              | 所有进程对 Store 与 State 的写入都经本地 Named Pipe / Unix Socket 发给单进程队列执行，彻底消除跨进程 SQLite 争用。                                                                                                                                  | **能解决跨进程锁**，但若不改 $O(N)$ `reconcile`，单进程队列照样会堵 12 秒！     | **不解决**（测试隔离与 NTFS `fsync` 仍在，且增加测试起停代理开销）             | **冲突较大**（破坏 `local` Swarm 与离线命令零 daemon 原则，Windows IPC 权限/生命周期复杂度高） | **高**（架构大改，且治标不治本）                                       |
| **路线 4：替换 SQLite 为其他嵌入式引擎（LMDB / RocksDB / 纯 JSON 文件）**           | 更换底层 KV 或文件存储，放弃 `node:sqlite`。                                                                                                                                                                                                        | **不能单独解决**（瓶颈是跨异步块校验持全局锁与 $O(N)$ 全库重扫，换引擎一样卡）  | **不解决**（还引入 C++ native addon 跨平台预编译与 npm 分发包体积/兼容性风险） | **低**（违背零 native 依赖与现有 SQL 索引查询优势）                                            | **极高且收益低**                                                       |

**综合判断**：

- **路线 1** 性价比最高、风险最可控，且直击已量化的全部四个根因。
- **路线 2** 在路线 1 基础上对“取消 `mutex.sqlite`
  跨 I/O 排他锁”更彻底——如果决定不再依赖“运行 `gc()`
  时强阻塞全部前台写入”这一旧假设，可以直接吸收路线 2 的核心思想（尤其是把
  `retain`/`reconcile` 移出跨 I/O 排他锁）。
- **路线 3 / 路线 4** 都不能替代对 $O(N)$ `reconcile` 与 `daemon`
  同步频率的根本修复，不建议作为本轮主方案。

---

## 5. 待共同拍板的关键设计问题

建议我们在动手改代码前，重点对齐以下 **6 个设计决策**：

### Q1：`reconcile(owner, roots)` 的职责与 `pins` 语义边界

- **现状**：每次 `reconcile`
  对全库所有 owner 的全部 root 重新读盘并校验 SHA-256。
- **提议**：
  - `owners` 拆出索引表
    `owner_roots(owner_id, cid)`（自动删除空 owner 行，并在首次打开时自动从旧
    `owners` JSON 幂等迁移，向后兼容）。
  - `reconcile(owner, nextRoots)` 改为纯增量 $O(\Delta)$：只校验**新增且尚未
    `pinned`** 的 root，只移除**本次失去最后一个引用**的 pin；若
    `nextRoots === oldRoots` 直接 no-op。
  - 全库所有块完整性复核由显式 `gc()` / `usage()`（配合跨 root 共享
    `verifiedBlocks` 去重）或 `doctor` 承担。
- **待确认**：是否认可 `reconcile` 不再重新验证**其他未变化 owner** 已标为
  `pinned` 的块？

### Q2：跨进程协调锁模型（RWLock / 租约 vs 保留 `mutex.sqlite`）

- **选项 A（稳健，最小语义变化）**：保留 `mutex.sqlite` 仅保护元数据变更和
  `gc()`，但**严禁在持有 `mutex.sqlite` 期间执行任何异步块读取/网络拉取/校验**：
  - `retain`：短锁写 `intents`（<1 ms）→ **放锁** → 异步 `prepare`
    校验块 → 短锁写 `pins='pinned'` + `owner_roots`（<1 ms）。
  - `gc()`：持 `mutex.sqlite` 独占期间，读取所有
    `owner_roots ∪ intents ∪ stages` 标记块并删除未标记块（配合共享
    `verifiedBlocks` 去重，本机全库 GC 标记从 ~5s 降至 <0.8s）；同时 `intents`
    在放锁期间已经持久保护了正在导入/拉取的块，崩溃后也不丢。
  - _额外好处_：彻底消灭“一个慢下载/慢校验阻塞全机所有命令 30 秒”的问题，也自然修复了“同进程队列无限等待超过 30 秒”的隐患。
- **选项 B（进一步无阻塞 GC）**：甚至 `gc()` 标记阶段也不锁
  `mutex.sqlite`，只对早于宽限期的孤儿块执行删除。
- **待确认**：是否优先采纳
  **选项 A**（实现简洁、崩溃语义最清晰、普通写入零长时间持锁，仅 `gc()`
  短暂排他）？

### Q3：`daemon` 同步策略与历史 `publication:*` owner 治理

- **提议**：
  1. `syncDaemonSwarm` 与 `syncPivotPublications` 记录各子任务已成功的
     `headCid`，HEAD 未变时跳过 Store retain/reconcile。
  2. 新增 `replaceOwner(owner, nextRoots)`，把 `retainDaemonRoots`
     的 4 次持锁和清空窗口合并为单次增量操作。
  3. 审查并清理 `publication:<cid>` 永久 owner 与残留 `intents`：
     - 普通发布完成后，内容已由 Pivot / Swarm HEAD
       / 本地 pin 接管，是否应在发布提交成功后释放临时
       `publication:<cid>`（失败/未确认时保留以便重试）？
     - 对本机已积累的 340 个泄漏测试 owner 和 41 个旧 `publication:*`
       owner，是否需要提供显式检查/清理入口（而非隐式静默删除）？

### Q4：`state.sqlite` 与 `withPrivateLock` 的改造范围

- **提议**：
  1. `State` 引入 `PRAGMA user_version`：版本匹配时跳过
     `enableWal`、DDL 和迁移写事务，使所有只读 CLI 命令零写锁启动。
  2. 将 `State` 单次同步 `busy_timeout` 降到
     `100–200 ms`，并在需要等待的异步路径使用非阻塞重试，避免冻结 `daemon`
     事件循环。
  3. `withPrivateLock`：将 `swarm-inspections` 锁按 `sha256(configUrl)`
     分片；评估 `manageSkills` / `syncPivotReplicationAndIndex`
     是否将网络/子进程步骤移出锁外，仅在读写本地账本时持锁。

### Q5：Windows NTFS 写块性能（解决 `pre-push` 剩余 5s 边缘超时）

- **提议**：
  - 先做**零耐久性妥协**的优化：把 `ensureLocalSwarm`
    等批量写块路径改为有界并发（如并发度 8–16），并复用批量写入避免重复读盘，实测
    `TC-T2` / `fs-cli` / `swarm-fs` 在并发 `pnpm check` 下的真实耗时。
  - 若并发 `file.sync()`
    后仍然贴近 5 秒，再共同讨论是否需要拆分过重的单体单元测试（例如单条测试串联 10+ 轮完整本地 Swarm 生命周期）或重新评估内容块
    `fsync` 策略——**不通过放宽测试超时阈值掩盖问题**。

### Q6：建议分阶段实施节奏

1. **阶段 1（已完成并提交 `305419c`）**：测试与宿主机全局环境彻底隔离。
2. **阶段 2（最大日常收益）**：`packages/ipfs-store`
   增量 Retention（`owner_roots` 索引 + 删空行 + 锁外异步校验 + 增量
   `reconcile` + `gc/usage` 共享去重）+ `replaceOwner`。
3. **阶段 3（消除后台空转）**：`daemon` 按 HEAD 幂等跳过 + `retainDaemonRoots`
   切换 `replaceOwner` + `publication:*` 生命周期治理。
4. **阶段 4（状态库与 `pre-push` 彻底稳绿）**：`State` `user_version`
   零写锁只读启动 + 缩短事件循环阻塞 + `withPrivateLock` 细化 +
   `ensureLocalSwarm` 并发写块，并以全仓 `pnpm check` 稳定通过作为验收标准。

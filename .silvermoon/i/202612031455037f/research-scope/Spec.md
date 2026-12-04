# 调研范围

| 用户关注 | 编号 | 待调研关键问题                                                                                                                                                                                                                                                                     |
| :------: | :--: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   [x]    |  Q1  | **CLI 与 Daemon 的本机通信协议及流式交互模型**：CLI 作为薄包装层通过本机回环与 Daemon 通信时，如何统一支持命令转发、流式 stdout/stderr、TTY 交互确认、`stdin` 输入、`SIGINT`/`SIGTERM` 取消传播与退出码透传？                                                                      |
|   [x]    |  Q2  | **`open` / `exec` 与 App 子进程的职责切分**：CLI 薄包装化后，App 子进程（含终端 `stdio: inherit`、本地 `cwd`／相对路径、本地目录快照、Open App Web/MCP 会话及输出回收）应由 Daemon 直接拉起，还是由 CLI 本地拉起并由 Daemon 托管状态、保留与 IPC？                                 |
|   [x]    |  Q3  | **Daemon 按需拉起、离线语义与生命周期管理**：所有非豁免命令（含 `local` Swarm、纯本地命令与 `daemon ui`）统一按需拉起本机 Daemon 后，冷启动与并发拉起如何处理，且如何确保纯本地／离线命令拉起 Daemon 时不会意外触发远程 Swarm／Kubo 网络激活？                                     |
|   [x]    |  Q4  | **Daemon 单所有者存储与长耗时 I/O 解耦**：Daemon 独占 `state.sqlite` 与 `retention.sqlite` 后，如何将 `Retention` 中的短临界区元数据操作与长耗时网络拉块／DAG 遍历（`retain`、`retainDirect`、`reconcile`）彻底解耦，在保证 GC 安全与崩溃恢复的前提下消除后台同步阻塞前台 `open`？ |
|   [ ]    |  Q5  | **既有 `withPrivateLock`（`operation.sqlite`）的收口边界**：当前分散在 `swarm.ts`、`kubo.ts`、`kubo-install.ts`、`skills.ts`、`daemon.ts` 中的跨进程 SQLite 锁，哪些可收归 Daemon 进程内协调，哪些（如 Daemon 单实例锁、独立 `doctor` 修复）仍需保留跨进程互斥？                   |
|   [x]    |  Q6  | **统一访问记录与慢 SQL / 慢操作采集机制**：在 Daemon 侧如何对命令请求、Store 协调与 SQLite 查询做低开销统一插桩（请求关联 ID、排队／持锁／执行耗时、SQL 指纹与慢阈值），且保证严格脱敏、不写回业务 SQLite 并可按需开启全量追踪？                                                   |
|   [x]    |  Q7  | **Daemon 自带回环 WebUI 的观测整合**：如何在现有 `daemon-ui.ts` 与 `/api/status` 中整合命令访问记录、活跃任务队列、慢 SQL／慢操作面板与现有 Swarm／Kubo 状态，同时维持只读、零外部依赖与回环安全边界？                                                                             |
|   [ ]    |  Q8  | **豁免命令（`doctor`）与内部调用方／测试夹具适配**：`ipab doctor` 在 Daemon 运行或异常时的安全访问策略，以及依赖 `@ipab/cli` 的成员（如 `silvermoon/cli`、独立 `--state-dir` 测试夹具）如何适配统一 Daemon 模型并避免测试进程泄漏？                                                |

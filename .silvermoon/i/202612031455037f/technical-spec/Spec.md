# 技术规格（核心设计）：CLI 薄包装层化与 Daemon 统一执行、存储协调及观测

本文档回应 `research-scope/Spec.md`
中标记为「用户关注」的核心调研问题（Q1、Q2、Q3、Q4、Q6、Q7），并给出可落地的架构与模块边界设计。未勾选的补充问题（Q5、Q8）见同目录
[Supplemental.md](./Supplemental.md)。

---

## 1. 总体架构概览

```text
┌────────────────────────────────────────────────────────────────────┐
│  前台 ipab CLI（薄包装层）                                            │
│  - 参数解析与语法校验（--help / --version / doctor / daemon 豁免直连） │
│  - ensureDaemon(stateDir) 按需拉起并校验本机 Daemon                   │
│  - 本地交互职责：TTY 确认、stdin 秘密/路径读取、人类可读/JSON 排版     │
│  - 按子命令调用 Daemon 对应强类型 HTTP 回环 API（Bearer Token 鉴权）   │
│  - open/exec 时在本地终端 spawn App 子进程并桥接 IPC → /v1/runs/:id   │
└───────────────────────────────┬────────────────────────────────────┘
                                │ 127.0.0.1 (强类型 HTTP 回环 API)
                                ▼
┌────────────────────────────────────────────────────────────────────┐
│  本机 IPAB Daemon（state-dir 单例长期进程）                           │
│  ┌──────────────────────┐  ┌────────────────────────────────────┐  │
│  │ 按业务域划分的 HTTP   │  │ 后台 Swarm / Pivot / Sync 调度器    │  │
│  │ 回环 API 与 Run 托管  │  │ (仅对已激活外部 Swarm 运行)          │  │
│  └──────────┬───────────┘  └─────────────────┬──────────────────┘  │
│             └──────────────┬─────────────────┘                     │
│                            ▼                                       │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │ 统一存储协调层（单一活跃所有者 + 两阶段无锁 I/O）               │  │
│  │ - 唯一 State 实例 (state.sqlite, WAL)                         │  │
│  │ - 共享 Retention 协调器 (retention.sqlite, 短临界区 + 锁外拉块) │  │
│  └─────────────────────────┬────────────────────────────────────┘  │
│                            ▼                                       │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │ 统一观测采集与内置只读 WebUI (Daemon 自带 UI)                   │  │
│  │ - AsyncLocalStorage 关联 requestId 与具体 API 路由             │  │
│  │ - 请求 / 协调 / SQL 三层耗时与慢阈值统计（脱敏、环形缓冲）       │  │
│  │ - / 与 /api/status 合并展示 Swarm 状态、活跃任务与慢 SQL 面板   │  │
│  └──────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────┘
```

---

## 2. Q1：CLI 与 Daemon 的本机通信协议及流式交互模型

### 2.1 传输、Bearer Token 存储与获取机制

- **监听与传输**：复用现有 `apps/cli/src/daemon.ts` 的回环 HTTP 监听（强制绑定
  `127.0.0.1:<port>`，绝不绑 `0.0.0.0`），零外部依赖且天然跨 macOS / Linux /
  Windows，避免 Windows Named Pipe 与 POSIX Unix Domain Socket 的权限模型分叉。
- **Bearer Token 生成与存储**：
  - Daemon 每次启动时通过 `crypto.randomBytes(32).toString("hex")`
    生成一次性 64 字符随机十六进制 Token（仅存于当前进程生命周期，重启即轮换，不写入 SQLite）。
  - Daemon 绑定端口成功后，通过 `writePrivate`（原子临时文件 + `fsync` +
    `rename`）将 `{ pid, port, token }` 写入
    **`<state-dir>/swarm-daemon/endpoint.json`**。
  - 该文件受既有私有权限保护：POSIX 上为目录 `0o700`、文件 `0o600`
    并校验属主且拒绝符号链接；Windows 上校验并继承当前账号独占的 FullControl
    DACL。Daemon 优雅退出时删除 `endpoint.json`。
- **CLI 获取与验证流程**：
  1. CLI 按当前生效的 `stateDir`（默认目录、`--state-dir` 或
     `IPAB_STATE_DIR`）调用内部专用函数 `daemonClientEndpoint(stateDir)`，通过
     `readPrivate` 校验权限与属主后读取 `<state-dir>/swarm-daemon/endpoint.json`
     中的 `{ pid, port, token }`（面向 `daemon ui` 输出的公开 `daemonEndpoint()`
     继续不返回 `token`）。
  2. CLI 携带 `Authorization: Bearer <token>` 请求
     `GET http://127.0.0.1:<port>/health`，严格核对返回的 `{ pid, stateDir }`
     与本地一致，防止连接陈旧端口或误连其他进程。
  3. 若 `endpoint.json` 缺失或 `/health` 失败，CLI 调用 `ensureDaemon(stateDir)`
     按需拉起本机 Daemon，待其写入新 `endpoint.json` 并通过 `/health`
     校验后，再读取新 Token 发起会话请求。
- **防泄漏约束**：
  - Token 永不通过命令行参数、子进程环境变量、`stdout`/`stderr`、`daemon ui`、`daemon.log`
    或 `telemetry.log` 暴露，且所有状态响应与日志强制经过 `redactDaemonText`
    脱敏。
  - 所有新增 CLI 代理端点均强制校验
    `Authorization: Bearer <token>`，拒绝未鉴权请求与非法 Host/Origin，且不返回 CORS 头。

### 2.2 按顶级业务领域归约的强类型 HTTP 回环 API（取代单一通用 Session）

不采用“单一通用 `/v1/cli/sessions` 传原始
`argv` + 反向回调终端确认”的黑盒代理，也不为 40+ 条子命令机械堆砌碎片端点，而是按核心业务领域归约为
**5 个顶级领域 API**，让上层薄封装子命令通过组合原语实现：

- **CLI 与 Daemon 职责清晰解耦**：
  - **CLI 侧负责**：命令语法解析与参数校验、相对路径基于本地 `cwd`
    规范化、薄封装子命令对领域原语 API 的组合编排、本地 TTY 确认（先查询预检信息 → 本地
    `io.confirm()` → 确认后再发写请求，无需服务端反向回调）、非 TTY `stdin`
    秘密读取（如 `pointers.apiKey -`
    读完直接通过受鉴权回环 Body 提交）、终端人类可读排版与 `--json` 序列化，以及
    `open`/`exec` 的本地 App 子进程宿主。
  - **Daemon 侧负责**：全部 `State` / `IpfsStore` / `Retention` / Swarm / Kubo /
    Pivot / Search /
    Run 生命周期的实质业务逻辑与统一观测；所有 API 直接返回结构化 JSON 与标准错误对象（`{ code, message, exitCode, phase }`）。
- **5 大顶级业务领域 API 与子命令归并映射**：

| 顶级领域                                                 | HTTP 回环 API 端点                                                                                                                                                                                                                                             | 归并承载的 CLI 子命令                                                                                                                                                                    | 归并逻辑与原子性说明                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. `/v1/store/*`（本地内容与存储域）**                 | `POST /v1/store/inspect`、`POST /v1/store/import`、`POST /v1/store/export`、`GET/POST/DELETE /v1/store/pins[/:ref]`、`GET /v1/store/usage`、`POST /v1/store/gc`                                                                                                | `bundle inspect/import/build`、`build`、`get`、`templates render`、`pin`、`pin list/show`、`unpin`、`store usage/gc`                                                                     | 将原 Content、Bundle、Pin、Store 全部统一到 `/v1/store/*`：`build` 与 `bundle build` 归并；`bundle inspect` 与 `skills show` 复用 `store/inspect`；`get` 与 `templates render` 复用 `store/export`；`bundle import` 与本地目录快照复用 `store/import`；保留与空间回收统一在 `store/pins`、`store/usage`、`store/gc`                                                                                                                                                   |
| **2. `/v1/swarms/*`（共享空间域）**                      | `GET /v1/swarms`、`GET /v1/swarms/identity`、`GET /v1/swarms/:ref/meta`、`POST /v1/swarms/set\|remove`、`POST /v1/swarms/fs/ls\|stat\|set\|rm`、`POST /v1/swarms/search`、`POST /v1/swarms/members\|status\|update\|replicate`、`POST /v1/swarms/governance/*` | `profile`、`swarm *`（不含 `use`）、`fs ls/stat/set/rm`、**`publish`**、**`register list/set/remove`**、**`templates list/set/remove`**、**`skills list/show/set/remove`**、**`search`** | FS 与 Search 均为 Swarm（含 `local` Swarm）内操作，统一收归 `/v1/swarms/*`；**Daemon 不感知“当前 Swarm”概念**，所有涉及 Swarm 的接口均要求 CLI 显式传入目标 `swarm`；Registry、Templates、Skills 与普通发布均由 CLI 查 `meta` 后组合 `store/inspect` + `swarms/fs/*`；`swarms/fs/set\|rm` 支持 `expect` CAS、可选 `wrapArtifact` 与类型校验，确保写前校验与 HEAD CAS 在 Daemon 内原子完成；`profile` 归入 `swarms/identity`；私钥签名与拓扑变更集中在 `/governance/*` |
| **3. `/v1/runs/*`（应用运行与历史域）**                  | **实时态**：`POST /v1/runs/prepare`、`POST /v1/runs/:runId/ipc`、`POST /v1/runs/:runId/finish`、`POST /v1/runs/:runId/cancel`<br>**历史态**：`POST /v1/runs/list`、`GET /v1/runs/:runId`、`POST /v1/runs/remove`                                               | **`open`**、**`exec`**、**`history list/show/remove`**                                                                                                                                   | 一次 `open`/`exec` 运行结束后即持久化为 `RunRecord`，将实时运行态与历史查询/清理合并进同一 `/v1/runs/*` 领域；`history remove` 由 CLI 先查待删记录并本地确认后提交删除                                                                                                                                                                                                                                                                                                |
| **4. `/v1/host/*`（本机宿主与配置域）**                  | `GET /v1/host/config`、`PUT /v1/host/config/:key`、`DELETE /v1/host/config/:key`、`POST /v1/host/skills/sync`                                                                                                                                                  | `config get/set/reset`、**`swarm use`**、`skills sync`                                                                                                                                   | 统一承载本机设备级配置与宿主 `HOME` 环境动作；`swarm use` 属于 CLI 的默认目标配置（`swarm.default`），由 CLI 校验别名后直接通过 `PUT /v1/host/config/swarm.default` 保存，Daemon 不维护隐式当前 Swarm 状态；`skills sync` 涉及 `HOME` 级 `npx skills` 安装与跨 `state-dir` ledger 锁，与 Swarm 内的 Skill 文件管理清晰解耦                                                                                                                                            |
| **5. `/v1/daemon/*`（Daemon 生命周期与自带观测 UI 域）** | `GET /health`、`GET /`、`GET /api/status`、`POST /v1/daemon/shutdown`                                                                                                                                                                                          | `daemon ui`、内部生命周期管理                                                                                                                                                            | 保留既有的 `/health`、`/`、`/api/status` 路径向后兼容；`daemon ui` 按需拉起后输出/打开 UI URL；`/v1/daemon/shutdown` 供受鉴权优雅停机                                                                                                                                                                                                                                                                                                                                 |

- **统一诊断流与取消机制**：
  - 短请求直接返回标准 `application/json`；对可能产生多阶段进度提示的长操作（如
    `swarms/fs/set`、`store/export`、`swarms/governance/create`、`host/skills/sync`、`store/gc`），客户端可带
    `Accept: application/x-ndjson`，Daemon 流式推送
    `{ type: "diagnostic", text, progress?: boolean }`，末尾以
    `{ type: "result", data }` 或 `{ type: "error", code, message, exitCode }`
    结束。
  - **取消传播**：CLI 捕获 `SIGINT`/`SIGTERM` 时直接 `abort()` 正在进行的
    `fetch`；Daemon 监听请求连接关闭事件自动中止对应的
    `AbortController`（多步运行的 `open`/`exec` 另配合
    `/v1/runs/:runId/cancel`）。

### 2.3 连接与超时隔离

- 现有 `server.requestTimeout = 5000`
  仅对短端点（`/health`、`/`、`/api/status`）生效，**不应用于**可能耗时较长的业务 API（如
  `/v1/swarms/fs/*`、`/v1/store/*`、`/v1/runs/*`、`/v1/host/skills/sync`），避免慢网络同步或大包导入在 5 秒后被误断。
- 将 `server.maxConnections` 调高至合理上限（如 `128`），防止多终端并发 CLI、App
  IPC 与 UI 轮询触顶。

---

## 3. Q2：`open` / `exec` 与 App 子进程的职责切分

### 3.1 设计决策：Daemon 编排与存储托管 + CLI 本地宿主子进程

`apps/cli/src/runtime.ts`
中的 App 运行时强依赖用户的终端上下文（`stdio: ["inherit", ...]`、真实 TTY、用户当前
`cwd`、终端 `SIGINT`/`SIGTERM`、Open
App 的 stdout 单行发现 JSON 与管道重定向）。若由后台 detached Daemon 直接
`spawn` App，会破坏 TTY 交互与终端信号体验。

因此采用**职责切分、体验无损**模型，通过 `/v1/runs/*` 明确协作：

1. **准备阶段（`POST /v1/runs/prepare`）**：
   - Daemon 解析目标引用（CID / Swarm Name
     / 本地目录快照绝对路径）与 Registry 关联；
   - 创建唯一 `Ownership`（`run:<id>`）与 `OutputSpace` 会话，校验 Content
     Bundle、App Bundle 与 `supportedSchemas`；
   - 将已校验的 `app.cjs` 写入受保护运行时目录，生成 `runId`，向 CLI 返回
     `{ runId, appCid, entryPath, argv, logConfig }`。
2. **本地执行与 IPC 桥接阶段（`POST /v1/runs/:runId/ipc`）**：
   - CLI 在本地用户终端中
     `spawn(process.execPath, [child.js, entryPath, ...argv])`，完整保留
     `stdio: inherit`（若开启 `--log`
     则本地分流并写入 Daemon 指定的日志路径）、本地 `cwd` 与 `SIGINT`/`SIGTERM`
     处理；
   - CLI 监听 `child` 的 Node
     IPC 消息（`readBlock`、`writeOutputBlock`、`resolveBundleReference`、`submitBundleResult`、`checkpoint`
     等），透明转发至 `POST /v1/runs/:runId/ipc`；
   - Daemon 在单进程内使用共享 `State` / `IpfsStore` / `Ownership` /
     `OutputSpace` 处理这些 IPC 请求并统一计入观测。
3. **收尾与取消阶段（`POST /v1/runs/:runId/finish` / `cancel`）**：
   - 子进程退出后，CLI 上报 `{ code, signal, logStatus }` 至
     `/v1/runs/:runId/finish`（若 CLI 异常中断或被取消，调用
     `/v1/runs/:runId/cancel`）；
   - Daemon 执行 `output.finalize()`、保存 `RunRecord` 历史、释放临时
     `Ownership`、清理 `runtime/<id>` 临时文件，并返回最终运行结果与退出码。
4. **本地目录快照（`open ./dir` / `exec ./dir`）**：
   - CLI 将相对路径基于本地 `cwd` 规范化为绝对路径后传给
     `POST /v1/runs/prepare`；因同机同用户运行，Daemon 直接按绝对路径读取并打包快照入 Store，无额外拷贝。

---

## 4. Q3：Daemon 按需拉起、离线语义与生命周期管理

### 4.1 统一收口边界

- **豁免本地直连命令（仅 4 类）**：
  1. `--help` / `-h`
  2. `--version` / `-v`
  3. `doctor`（含 `doctor --fix`，确保 Daemon 异常或状态损坏时仍可独立诊断修复）
  4. `daemon`（前台守护进程自身启动入口）
- **全部其余命令统一走 Daemon**：包括 `local` Swarm、纯本地
  `open`/`exec`/`pin`/`unpin`/`history`/`config`/`store`/`build`/`bundle`/`templates`/`skills`/`register`/`search`/`fs`/`publish`/`get`/`swarm *`
  以及 `daemon ui`。
- `ipab daemon ui [--open]` 同样先 `ensureDaemon(stateDir)`
  确保本机 Daemon 运行，再输出或打开其回环 UI 地址。

### 4.2 冷启动优化与纯离线无副作用保证

- **毫秒级就绪顺序**：Daemon 启动后立即获取单实例锁、打开唯一 `State` 与共享
  `IpfsStore`、启动回环 HTTP Server 并写入
  `endpoint.json`（不等待任何网络探测或 Kubo 启动）。随后再异步启动后台外部 Swarm 调度循环。
- **严格保持离线语义**：若当前 `state-dir` 仅使用 `local`
  Swarm 或未激活任何远程 Swarm 节点，Daemon 后台循环不触发任何网络请求、不下载/启动 Kubo、不读取 HOME 身份，保持零网络副作用。
- **并发拉起与自愈**：复用 `swarm-daemon/launch` 的 `withPrivateLock`
  串行化并发拉起；若 `endpoint.json` 对应进程已退出（`/health`
  失败），自动清理陈旧端点并重新拉起。
- **不引入系统自启**：严格保留“按需拉起、不注册系统服务或登录自启”的既有原则。日常使用中 Daemon 常驻；测试环境可通过
  `IPAB_DAEMON_IDLE_TIMEOUT_MS` 或 `/v1/daemon/shutdown` 保证隔离退出无残留。

---

## 5. Q4：Daemon 单所有者存储与长耗时 I/O 解耦

### 5.1 消除多进程竞争

- Daemon 进程内对每个 `state-dir` 维护**唯一的 `State` 实例**与**单一共享
  `Retention` 协调器**。
- 各 Swarm 会话通过 `store.withLocalSource(kuboClient)`
  挂载各自 Kubo 读源时，**共享同一个基础 `Retention` 实例**（修改
  `IpfsStore.withLocalSource` 使派生 Store 复用父 Store 的
  `retentionStore`），消除同进程内多 `Retention` 实例重复竞争 `mutex.sqlite`。

### 5.2 两阶段无锁 I/O 协议（根治 30 秒卡顿）

重构
`packages/ipfs-store/src/retention.ts`，将“元数据写入（毫秒级）”与“内容拉取/DAG 遍历（秒级~分钟级）”彻底解耦：

1. **`retain(owner, roots)` / `retainDirect(owner, roots)`**：
   - **Phase 1（短临界区，< 5ms）**：持短锁单事务写入 `owners` 与 `intents`（或
     `direct_owners` 与 `direct_intents`），对尚未为 `pinned` 的 root 写入
     `pin-pending`，**立即释放锁**。
   - **Phase 2（无锁并发执行）**：在锁外并发/依次调用
     `port.prepare(root, signal)` 或 `port.prepareDirect(root, signal)`。因为
     `owners` 与 `intents` 已持久化，此时即便并发触发 `store gc`（`maintain()`
     读取
     `owners + intents + stages`），所有目标根及已落盘块仍受完整 GC 保护；若中途崩溃，durable
     intent 保留可供恢复。
   - **Phase 3（短临界区，<
     5ms）**：准备完成后重新获取短锁，确认该 root 仍被有效引用后将其 `pins`
     状态更新为 `pinned`，立即释放锁。
2. **`reconcile(owner, roots)` / `reconcileDirect(owner, roots)`**：
   - **不再在持锁期间对所有其他 owner 已 `pinned` 的根重复全树 `ensure()`**。
   - 短锁内先更新当前 `owner` 的 roots 并计算需要新准备的 roots（尚未 `pinned`
     的子集）；释放锁后仅对这些未就绪 roots 执行 `prepare`；完成后再持短锁标记
     `pinned` 并清理不再被任何 `owners` / `intents` / `stages` 引用的孤立 `pins`
     记录。
3. **`stageBatch` / `importBatch`**：
   - 同样将块写入磁盘与校验（`entry.write()`）与 `ensure()` 移出长锁：Phase
     1 短锁登记 `stages`（受 GC 保护）→ 锁外写块与验证 → Phase
     3 短锁更新阶段状态与清理 `stages`。
4. **单所有者快速路径与独立包兼容**：
   - `@ipab/ipfs-store` 作为独立发布的 npm 包仍保留跨进程 `mutex.sqlite`
     安全语义（且因临界区缩短至毫秒级，跨进程等待几乎为零）；
   - 当 Daemon 以单所有者模式运行（显式配置
     `singleProcessCoordination: true`）时，直接使用进程内微锁 +
     `retention.sqlite` WAL 事务，省去每次临界区重复开关 `mutex.sqlite`
     的文件系统开销。

---

## 6. Q6：统一访问记录与慢 SQL / 慢操作采集机制

### 6.1 三层采集模型

在 Daemon 进程内新增统一的 `DaemonTelemetry` 模块，通过 Node.js 原生
`AsyncLocalStorage<RequestTraceContext>` 自动串联三层耗时：

1. **请求／任务层（Request & Background Task）**：
   - 来源分为 `cli`（带 `command` 如 `open`、`publish`）、`daemon-bg`（如
     `swarm-sync`、`pivot-index`）、`pivot-rpc`（如
     `/v1/receipt`、`/v1/search`）；
   - 记录 `requestId`、开始时间、总耗时 `durationMs`、状态（`ok` / `error` /
     `cancelled`）、累计 SQL 次数与耗时、累计 Store prepare 耗时。
2. **协调与存储层（Retention & Store）**：
   - 记录 `Retention`
     临界区排队等待耗时（`waitMs`）、持锁耗时（`holdMs`）、锁外内容准备耗时（`prepareMs`）及 GC 回收耗时。
3. **SQL 层（SQLite Proxy）**：
   - 对 Daemon 持有的 `state.sqlite` 与 `retention.sqlite` 的 `DatabaseSync`
     提供轻量包装（拦截 `exec`、`prepare(sql)` 返回语句的 `get` / `all` / `run`
     以及 `transaction`）；
   - 仅提取规范化的
     **SQL 语句指纹**（固定 SQL 模板，折叠多余空白，**严禁记录绑定参数、行数据或凭据**），记录
     `db`（`state` /
     `retention`）、`op`（`get`/`all`/`run`/`exec`/`tx`）、`durationMs`、关联
     `requestId` 与错误码（如 `SQLITE_BUSY`）。

### 6.2 阈值、脱敏与零反压存储

- **默认慢阈值**（均可通过 `IPAB_DAEMON_SLOW_*_MS` 环境变量调整）：
  - 慢 SQL：`>= 50ms`
  - 慢协调等待／持锁：`>= 100ms`
  - 慢内容准备／慢请求：`>= 2000ms`
- **内存聚合**：
  - `activeTasks`：当前在途请求与后台任务；
  - `recentRequests`：最近 200 条请求摘要（环形缓冲）；
  - `slowEvents`：最近 200 条慢 SQL／慢协调／异常事件（环形缓冲）；
  - `sqlStats`：按 SQL 指纹汇总的 Top 统计（`count`、`totalMs`、`maxMs`、`slowCount`、`errorCount`）。
- **落盘日志**：
  - 慢事件、异常事件（以及开启 `IPAB_DAEMON_TRACE_SQL=1`
    时的全量 SQL 事件）异步追加写入独立脱敏 NDJSON 文件
    `swarm-daemon/telemetry.log`（受保护权限，单文件上限如 5
    MiB 简单轮转 1 份），**绝不写回 `state.sqlite` 或
    `retention.sqlite`**，避免观测反压业务库。
  - 所有错误与文本字段强制经过 `redactDaemonText` 脱敏。

---

## 7. Q7：Daemon 自带回环 WebUI 的观测整合

在现有 `apps/cli/src/daemon-ui.ts` 与 `GET /api/status`
的基础上平滑扩展，不引入外部前端依赖，保持原有回环安全与只读边界：

1. **`DaemonStatusSnapshot` 扩展（保持 `v: 1` 兼容）**：
   - 新增 `observability` 字段，包含
     `activeTasks`、`recentRequests`、`slowEvents`、`sqlStats`
     及当前生效的慢阈值配置。
2. **UI 视图整合**：
   - 在左侧导航顶部增加「总览与观测」入口（包含「活跃任务」「最近命令访问」「慢 SQL 与慢操作」「SQL 指纹统计 Top」子卡片），与现有各 Swarm 详情视图及脱敏诊断日志共享同一 3 秒轮询与暂停／手动刷新控制条。
   - 支持按来源（CLI / 后台同步 / Pivot
     RPC）和是否仅看慢操作／错误进行前端筛选。

---

## 8. 拟改动模块与分阶段实施顺序

1. **阶段 1（`packages/ipfs-store`）**：
   - 重构 `Retention` 两阶段无锁 `prepare` / 瘦身 `reconcile`、`withLocalSource`
     共享 `retentionStore`、增加可选 `singleProcessCoordination`
     与观测钩子回调；补齐并发与 GC/崩溃恢复单元测试。
2. **阶段 2（`apps/cli` 观测与 SQLite 包装）**：
   - 实现 `DaemonTelemetry`、`AsyncLocalStorage`
     上下文、SQLite 耗时/指纹包装与脱敏 `telemetry.log` 轮转。
3. **阶段 3（`apps/cli` Daemon 结构化回环 API 与薄 CLI 包装）**：
   - 将原 `performCli`
     拆分为“豁免本地入口（`--help`/`--version`/`doctor`/`daemon`）”与“按业务域划分的 Daemon
     HTTP 回环 API + 薄 CLI 客户端”；
   - 实现各业务域强类型 HTTP API（含可选 NDJSON 诊断流）与 `/v1/runs/*`
     本地子进程宿主／App IPC 桥接；
   - 让 Daemon 持有唯一 `State` / 共享 `IpfsStore` 并先于网络循环立即就绪；更新
     `daemon ui` 为统一按需拉起。
4. **阶段 4（`apps/cli` Daemon 自带 UI 整合与文档更新）**：
   - 扩展 `daemon-ui.ts` 展示活跃任务、命令访问、慢 SQL 与 SQL 指纹统计；
   - 更新
     `README.md`、`docs/local-swarm.md`、`docs/design-overview.md`、`docs/agent-project.md`
     中关于 Daemon 按需拉起与统一观测的说明。

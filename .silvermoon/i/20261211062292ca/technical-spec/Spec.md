# 核心设计：IPAB Daemon 统一管理 Local 与 Remote Hub Swarms

本文档针对 `research-scope`
中用户关注的 6 个核心问题（Q1、Q2、Q4、Q5、Q6、Q7）给出架构与接口设计方案；其余补充调研问题（Q3、Q8）见
[Supplemental.md](./Supplemental.md)。

## Q1：Daemon Swarm 中立化与 CLI 默认 Swarm 解析契约

### 现状问题

- 当前存在两套相互独立的默认 Swarm 存储：`state.sqlite` 中的 `swarm.default` 与
  `hub-swarms.json` 中的 `defaultAlias`（`hub-store.ts`）。
- `DaemonService.resolveDefaultSwarm`（`daemon-api.ts`）在 Daemon 服务端读取
  `state.sqlite` 的 `swarm.default`
  并向请求隐式注入默认 Swarm，导致 Daemon 与 CLI 的默认选择语义耦合。

### 设计方案

1. **Daemon 回环 API 保持完全 Swarm 中立**：
   - Daemon 本身不维护、不推断“当前默认 Swarm”。
   - 所有 Swarm 作用域的回环 API（`/v1/swarms/*`、`/v1/sessions/open`
     等）仅根据请求体中的显式 `swarm` 字段或 `target` 中的完整
     `ipab://<swarm>/...` URI 路由；若目标为纯路径且未显式提供
     `swarm`，Daemon 明确返回
     `400 INVALID_ARGUMENT`（要求调用方显式指定 Swarm）。
   - `GET /v1/swarms` 仅返回 Daemon 管理的全部 Swarm 清单（内置
     `local` + 已注册的 Remote Hub Swarms），不再由 Daemon 决定
     `effectiveCurrent`。
2. **CLI 独占“默认 Swarm”语义与解析链**：
   - CLI 在发往 Daemon 前按固定优先级解析目标 Swarm：
     `target URI 中的 <swarm>` > `--swarm <ref>` > CLI 本地保存的默认 Swarm >
     `"local"`。
   - 统一默认 Swarm 持久源：CLI 执行 `ipab swarm use <ref>` 时，先向 Daemon
     `GET /v1/swarms` 校验目标存在性，再统一写入单一本地默认配置（优先复用
     `state.sqlite` 的 `swarm.default`；若存在历史 `hub-swarms.json` 中的
     `defaultAlias`，读取时做一次兼容回退并在下次 `swarm use` / `swarm remove`
     时收敛清理，消除双默认源冲突）。
   - `ipab swarm list`
     从 Daemon 获取多 Swarm 清单后，由 CLI 叠加自身默认配置计算
     `savedCurrent`、`effectiveCurrent`、`source` 及列表前的 `*` 标记。
3. **MCP Server 保持确定性、不随 CLI 默认漂移**：
   - MCP 工具（`swarm_*`、`fs_*`、`session_open` 等）优先从
     `target`（`ipab://<swarm>/...`）或显式 `swarm` 参数解析目标 Swarm；
   - 当调用方未传 `swarm` 且 `target` 不含 Swarm 段时，MCP 层显式回退为
     `"local"`（不读取 CLI 的可变
     `swarm.default`），确保多 Agent 会话行为稳定、可预测。

## Q2：Remote Hub 注册表与元数据存储收敛

### 现状问题

- `hub-swarms.json` 目前由 CLI 进程直接通过 `hub-store.ts`
  读写，`swarm join`/`connect`/`remove` 以及每次 `onVerifiedHead`
  均在独立 CLI 进程内执行无跨进程锁的 read-modify-write，存在并发覆盖风险；同时 Daemon 的
  `/v1/swarms` 不包含 Remote Hub 注册项。

### 设计方案

1. **Daemon 成为 `hub-swarms.json` 的唯一读写协调者**：
   - 在 Daemon 内新增
     `DaemonHubManager`（`apps/cli/src/daemon-hub.ts`），统一封装 `hub-store.ts`
     的读写、`HubClient` 创建、`onVerifiedHead` 元数据刷新与诊断事件记录。
   - 所有对 `hub-swarms.json` 的修改均经 Daemon 进程内 `KeyedMutex`（键
     `"hub-registry"`）串行化并沿用临时文件原子 `rename`。
2. **统一 Swarm 解析器与 API 扩展**：
   - Daemon 内部统一通过 `resolveRegisteredSwarm(ref)` 解析目标：
     1. 命中 `"local"` 或 `LOCAL_SWARM_URL` → 路由至本地 Swarm（`IpfsStore` +
        `state.sqlite`）；
     2. 命中已注册 Remote Hub（按 `alias`、归一化 `url` 或 `swarmId`
        匹配）→ 路由至 `DaemonHubManager`；
     3. 命中历史旧 Scope/Pivot 条目 → 抛出 `LEGACY_COMMAND_RETIRED` 明确指引；
     4. 未命中 → 抛出 `SWARM_NOT_FOUND`。
   - 扩展 Daemon 回环 API：
     - `GET /v1/swarms`：统一返回内置 `local` 与所有已注册 Remote Hub 条目（含
       `kind: "local" | "hub"`、`alias`、`url`、`owner`、`swarmId`、`knownAuthorityEpoch`、`lastSeq`、`lastHeadCid`）。
     - `POST /v1/swarms/hub/join`：执行 alias 冲突检查（不同 owner 报
       `ALIAS_CONFLICT`），调用 `HubClient.join` 提交签名入群申请并登记。
     - `POST /v1/swarms/hub/connect`：执行 alias 冲突检查，调用
       `HubClient.fetchVerifiedInfo` 验证权威签名链并持久化
       `swarmId`、`knownAuthorityEpoch`、`lastSeq`、`lastHeadCid`。
     - `POST /v1/swarms/hub/profile`：更新成员在指定 Remote Hub 上的 profile。
     - `POST /v1/swarms/remove`：支持移除已注册 Remote
       Hub（仅删除本地登记，不删除远端数据；禁止移除 `local`）。
3. **单调元数据持久化**：
   - 任何通过 Daemon 完成的 Remote Hub 已验证读/写操作触发 `onVerifiedHead`
     时，均在 `hub-registry` 互斥锁内单调更新
     `knownAuthorityEpoch = Math.max(prev, next)`，并刷新
     `swarmId`、`lastSeq`、`lastHeadCid`。

## Q4：CLI 命令统一路由与免 Daemon 边界划分

### 收敛至 Daemon API 的命令（消除 `cli.ts` 白名单分叉）

移除 `cli.ts` 中对 `runHubSwarmOperation` 的 10 命令白名单拦截以及
`swarm join`/`connect`/`remove`/`list`
的双路径拼接，以下所有命令统一走 Daemon 回环 API：

- **Swarm 管理与查询**：`swarm list`、`swarm join`、`swarm connect`、`swarm remove`、`swarm status`、`swarm members`、`swarm profile`、`swarm meta`、`swarm sync`（`swarm use`
  经 Daemon 校验存在性后更新 CLI 侧默认配置）。
- **文件系统与内容**：`fs ls`、`fs stat`、`fs cat`、`fs set`、`fs rm`、`publish`、`get`。
- **App 与扩展生态**：`open`、`exec`、`apps`、`templates`、`skills`（对 Remote
  Hub 暂不支持的 `fs search` 等服务端检索能力，由 Daemon 返回明确结构化错误码
  `UNSUPPORTED_OPERATION`，而非静默回退）。

### 明确保留免 Daemon 边界（永不隐式启动 Daemon 或 Kubo）

| 命令 / 场景                                                                              | 保留免 Daemon 的原因                                                                                                                                                  |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--help` / `--version`                                                                   | 纯本地静态信息输出。                                                                                                                                                  |
| `doctor`                                                                                 | 诊断本机与 Daemon 健康状态，不能依赖 Daemon 自启动。                                                                                                                  |
| `daemon`                                                                                 | 前台 Daemon 宿主进程自身。                                                                                                                                            |
| `config reset store.rpc`                                                                 | 故障恢复路径，避免被受损配置阻塞 Daemon 启动。                                                                                                                        |
| `build --no-import`、`bundle build --no-import`、`bundle inspect <local.car>`            | 纯无状态本地打包与 CAR 校验。                                                                                                                                         |
| `hub ui`                                                                                 | 独立的本地 Owner Web UI 进程，支持 `--hub-dir` 同机只读观测。                                                                                                         |
| 显式携带 `--url` 与 `--owner` 的 `hub request *`、`hub member *`、`hub authority update` | 无状态 Owner 远程运维命令，不依赖本地注册表或常驻 Daemon；当改为使用 `--swarm <alias>` 时，CLI 可先通过 Daemon 解析出注册的 `url`/`owner`（或由 Daemon 代理）再执行。 |

## Q5：`ipab open` / App Session 对 Remote Hub 的统一读取与写回链路

### 现状缺口

- `POST /v1/sessions/open` 与 `ExplorerHost` 目前仅通过 `state.resolveSwarm`
  和本地 `IpfsStore` 解析目标；`createSessionRunHost.publishOutput` 直接调用
  `handleSwarmFsSet`，而 `handleSwarmFsSet` 尚未接入 Remote Hub。

### 设计方案

1. **统一读取与块桥接（Read Path）**：
   - 当 `POST /v1/sessions/open`（以及
     `resolveReference`、`getBundle`）的目标命中 Remote Hub Swarm 时：
     1. 通过 `DaemonHubManager` 解析
        `ipab://<hub>/<path>`，调用经签名验证的 HEAD / `fsRootCid`
        与路径解析（网络不可达且存在已验证缓存时自动走离线只读回退），得到目标
        `cid` 与基线 `headCid`/`seq`；
     2. 通过 `HubClient`
        拉取目标 Bundle 或文件所需的 DAG 块（逐块校验 CID 哈希完整性），并将已验证块导入 Daemon 的本地
        `IpfsStore`（非破坏性块缓存导入，不修改本地 Swarm HEAD）；
     3. 后续的 `validatedBundle`、`loadApp`、`openBundle`、`ExplorerHost`
        以及 App 进程内只读输入读取完全复用既有本地路径，零分叉。
   - **App 解析策略**：与本地保持一致——显式
     `--app` > 目标 Bundle/Schema 关联（支持读取 Remote
     Hub 或本地关联配置）> 内置 App（如
     `builtin:app.open-note`、`builtin:app.swarm-explorer`）。
2. **统一保存与写回（Write-back Path）**：
   - 严格保留 `SessionRegistry` 既有的显式保存边界（可编辑会话关闭或保存时需显式
     `save: true` 且具备 `publishTarget` 与 `outputCid`）。
   - `createSessionRunHost.publishOutput(publishTarget, outputCid, swarm)`
     继续统一委托给 `handleSwarmFsSet`：
     - 当 `publishTarget` 指向 Remote Hub 时，`handleSwarmFsSet` 从 Daemon
       `IpfsStore` 读取 `outputCid` 对应的完整 DAG 块，打包为 CAR 块批次并通过
       `DaemonHubManager` 执行 `HubClient.mutateFs`（按与本地一致的 `expectCid`
       / `replace` 语义携带并发检查前提）；
     - 提交成功后验证 Hub 返回的 `HubHeadReceipt`，更新本地
       `lastSeq`/`lastHeadCid` 与诊断日志，返回统一的写入结果；
     - 若远端返回 `409 PATH_CONFLICT`，透传冲突路径与最新
       `headCid`/`seq`，保留会话输出不丢数据，与本地并发冲突体验一致。

## Q6：Daemon MCP Server 打通 Remote Hub 与新增 Swarm MCP 工具设计

### 1. 既有 MCP 工具全量打通 Remote Hub

由于
`createMcpBackend()`（`daemon-api.ts`）直接复用 Daemon 内部 handler，统一路由落地后以下既有工具自动/全面支持 Remote
Hub：

- **Swarms 域**：
  - `swarm_list`：返回 `local` 与所有已注册 Remote Hub（附带
    `kind`、`alias`、`url`、`owner`、`swarmId`、`lastSeq`、`lastHeadCid`）。
  - `swarm_status`、`swarm_members`、`swarm_meta`、`swarm_sync`：按显式
    `swarm`（缺省为 `"local"`）透明路由至 `local` 或 Remote Hub；其中
    `swarm_sync` 对 Remote Hub 执行强制在线 `fetchVerifiedInfo` 并返回
    `previousHeadCid`、`headCid`、`updated`。
- **File System 域**：
  - `fs_ls`、`fs_stat`、`fs_cat`、`fs_get`、`fs_set`、`fs_rm`
    全部无缝支持 Remote Hub（含 `ipab://<hub>/...` URI 或 `swarm`
    参数、本地 CID 校验与离线只读回退）。
- **Sessions 域**：
  - `session_open`（含编辑后经 `session_close(save: true, publishTarget)`
    写回 Remote Hub）与本地行为一致。
- **Apps / Templates / Skills 域**：
  - 凡基于 `resolveReference` / `handleSwarmFsSet` / `handleSwarmFsRm`
    的工具（`app_list`/`app_resolve`/`app_associate`、`template_list`/`template_inspect`/`template_set`、`skill_list`/`skill_get`/`skill_set`/`skill_sync`）均自动复用统一路由。

### 2. 新增 4 个 Swarm 管理 MCP 工具

| 工具名                 | 参数                                                                                | 语义与安全边界                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `swarm_join`           | `url`（必填）、`owner`（必填）、`name?`、`note?`、`joinCode?`、`alias?`、`swarmId?` | 向远端 Hub 提交带账户签名的入群申请并在本地登记；校验 `alias` 冲突；不修改任何默认 Swarm，不授予远端权限。                    |
| `swarm_connect`        | `url`（必填）、`owner`（必填）、`alias?`、`swarmId?`                                | 只读拉取并验证远端 Hub 权威签名链（`HubAuthority` + `HubHead`），验证通过后登记本地注册表；不执行任何远端写入，不推断写权限。 |
| `swarm_remove`         | `swarm`（必填）                                                                     | 移除本地已注册的 Remote Hub 记录；**仅删除本地登记，绝不删除远端 Hub 数据**；禁止移除内置 `local`。                           |
| `swarm_profile_update` | `swarm`（必填）、`displayName?`、`bio?`                                             | 更新当前账户在指定 Remote Hub 中的成员展示资料；仅操作自身 profile，不涉及权威密钥或他人权限变更。                            |

## Q7：Daemon 状态面板（System Console）与可观测性

### 现状问题

- `SystemConsoleHost` 目前在 `daemon-api.ts` 中通过独立 `probeHub` 回调临时构造
  `HubClient`，与 CLI 侧 `hub-cli.ts` 各自写入
  `console-diagnostics.sqlite`，缺乏统一口径。

### 设计方案

1. **统一连接清单与探测路径**：
   - `SystemConsoleHost` 直接复用 `DaemonHubManager` 获取已注册 Remote
     Hub 列表与执行健康探测，移除重复的裸 `HubClient` 构造代码。
2. **统一诊断事件与四维健康观测**：
   - Daemon 内所有 Remote Hub 读写、同步与探测操作均经同一 `onObservation` /
     `onVerifiedHead` 钩子写入 `console-diagnostics.sqlite`（事件 `source` 区分
     `"daemon-hub"` 与 `"daemon-probe"`）。
   - 保持既有的严谨健康语义：只读探测成功仅置
     `reachability: "ok"`、`trust: "ok"`、`read: "ok"`，保持
     `write: "unknown"`（不凭只读探测臆断写权限）；实际写操作成功/鉴权拒绝/冲突时才更新
     `write` 维度。
3. **离线只读回退可观测性**：
   - 当远端 Hub 不可达但命中本地已验证缓存完成只读回退时，诊断事件与状态面板明确展示
     `reachability: "error"` 与缓存回退标记（含
     `lastSeq`、`lastHeadCid`、`lastSuccessAt`、`errorCode`），避免把离线缓存误报为实时在线。

# 核心设计：System Console 回归普通 App（移除 `builtin://console` 与 `builtin://<app>`，支持裸 `<name>` 解析）

> Idea：`202612171222c1f3`；alias：`console-as-normal-app`。
> 基线提交：`4d859b14`。本文档逐条回答
> [research-scope/Spec.md](../research-scope/Spec.md) 中标记为 `[x]`
> 的 Q1–Q4 核心架构问题；Q5–Q6 补充设计见 [Supplemental.md](./Supplemental.md)。

## 用户关注的问题（调研结果）

### Q1：统一 App 引用解析顺序与 CLI/Daemon 传参边界

#### 现状问题定位（基于 `4d859b14`）

1. **CLI 提前 `lstat` 劫持裸短名**：
   - `apps/cli/src/cli-daemon.ts` 中的 `resolveLocalPathIfPresent`（被 `cli.ts`
     的 `app inspect`、`binding set` 调用）和 `resolveOpenOrExecTarget`（被
     `cli.ts` 的 `exec`、`open --app` 调用）在未匹配 `ipab://` / `ipfs://` /
     `builtin://` / CID 时，会直接对 `resolve(input)` 执行 `lstat`。
   - 若 CLI 当前工作目录恰好存在同名目录（例如
     `./console`），CLI 会在发请求前就把裸短名改写为绝对路径，导致 Daemon 根本无法检查
     `ipab/apps/console`。
2. **`SessionRegistry` 二次 `lstat` 劫持**：
   - `apps/cli/src/daemon-session-registry.ts` 构造函数默认
     `this.resolveTarget = options.resolveTarget ?? resolveLocalPathIfPresent`，`DaemonService`
     未覆写该选项。
   - `SessionRegistry.openSession`（对
     `params.app`）、`SessionRegistry.execSession`（对
     `params.app`）及嵌入打开路径都会在进入 `DaemonService` 之前调用
     `this.resolveTarget(...)`，导致 Daemon 进程自身工作目录中的同名目录也会劫持裸短名。
3. **Daemon 侧各入口解析逻辑分裂且顺序颠倒**：
   - `handleSwarmAppsInspect` 与 `handleSwarmFsSet(kind="register")` 均先调用
     `tryResolveLocalBundleInput(raw)`，再查 `ipab/apps/<name>`；当 Daemon
     cwd 存在同名路径时，本地路径反而优先于 `ipab/apps/<name>`。
   - `resolveExecAppReference`、`handleRunPrepare` 与
     `resolveOpenTargetForReuse` 完全不支持裸 App 短名（仅识别
     `builtin://`、`ipab://`、CID 或通过 `resolveLocalBundleInput`
     识别本地路径）。

#### 设计方案

##### 1. 共享 App 引用分类器（`apps/cli/src/app-reference.ts`）

新建纯函数分类模块
`apps/cli/src/app-reference.ts`，供 CLI、SessionRegistry 与 DaemonService 共同复用，定义统一的词法分类优先级（从高到低）：

| 优先级 | 分类 `kind`           | 判定条件                                                                                                                                                                                                                                                                | 规范化结果                                                                                  |
| ------ | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1      | `builtin`             | `isBuiltinReference(trimmed)`（`/^builtin:/i`）                                                                                                                                                                                                                         | 交 `parseBuiltinUri` 立即拒绝非 schema URI，抛出 `HostError(..., 2, "INVALID_BUILTIN_URI")` |
| 2      | `ipab-uri`            | `/^name:/i`（保持语法报错）或 `parseNameReference(trimmed)`                                                                                                                                                                                                             | 保留 `ipab://...` 及解析出的 `{ swarm?, name }`                                             |
| 3      | `ipfs-cid`            | `/^ipfs:\/\//i.test(trimmed)`                                                                                                                                                                                                                                           | 仅允许 `ipfs://<CID>`（无子路径），规范化为 CIDv1；其余抛语法错误                           |
| 4      | `cid`                 | `CID.parse(trimmed)` 成功                                                                                                                                                                                                                                               | 规范化为 CIDv1（`exactCid`）                                                                |
| 5      | `explicit-local-path` | 满足以下任一条件：<br>• `trimmed === "."` 或 `trimmed === ".."`<br>• 以 `./`、`../`、`.\`、`..\` 开头<br>• `isAbsolute(trimmed)`、Windows 盘符 `/^[A-Za-z]:[\\/]/` 或 UNC `//` / `\\`<br>• 包含 `/` 或 `\`<br>• 大小写不敏感以 `.car` 结尾（`/\.car$/i.test(trimmed)`） | 显式本地路径，**永不**当作裸 App 短名                                                       |
| 6      | `bare-app-name`       | 通过 `validateAppName(trimmed)`（`1..64` 小写字母/数字/`.`/`_`/`-`，首尾为字母或数字，不含 `..`，非 CID，且已由优先级 5 排除 `*.car`）                                                                                                                                  | 合法裸 App 短名 `name`                                                                      |
| 7      | `invalid`             | 其余形式（如非法字符、大写字母短名等）                                                                                                                                                                                                                                  | 拒绝并给出清晰报错（提示使用合法短名、`ipab://`、CID 或显式 `./<path>`）                    |

> 关键边界：`app.console.car` 虽符合 `APP_NAME_PATTERN`，但在优先级 5 被
> `/\.car$/i` 归类为 `explicit-local-path`，不会误判为
> `ipab/apps/app.console.car`。

##### 2. CLI 与 Daemon 传参边界（零劫持协议）

在 `apps/cli/src/cli-daemon.ts` 中新增
`prepareCliAppReference(input: string): Promise<{ app: string; appLocalFallbackPath?: string }>`，替换所有 CLI
App 引用入口（`exec`、`open --app`、`app inspect`、`binding set`）中对
`resolveLocalPathIfPresent` / `resolveOpenOrExecTarget` 的调用：

- `builtin`：调用 `parseBuiltinUri(trimmed)` 直接以 `INVALID_BUILTIN_URI`
  失败（与 Daemon 错误码和引导完全一致）。
- `ipab-uri` / `ipfs-cid` / `cid`：原样透传 `{ app: trimmed }`。
- `explicit-local-path`：解析
  `candidate = resolve(trimmed)`；对需要即时校验的入口（如
  `exec`、`open --app`）执行 `lstat` 确认存在（否则报 `ENOENT`），传
  `{ app: candidate }`。
- `bare-app-name`：**绝不覆写 `app`**，原样传递 `app: trimmed`；仅当
  `lstat(resolve(trimmed))`
  成功且为普通目录（`stat.isDirectory() && !stat.isSymbolicLink()`）时，附加可选字段
  `appLocalFallbackPath: resolve(trimmed)`。

Loopback HTTP / Client / SessionRegistry 接口同步扩展可选字段
`appLocalFallbackPath?: string`：

- `POST /v1/sessions/exec`（`SessionExecParams`、`client.sessions.exec`）
- `POST /v1/sessions/open`（`SessionOpenParams`、`client.sessions.open`）
- `POST /v1/swarms/apps/inspect`（`client.swarms.appsInspect`）
- `POST /v1/swarms/fs/set` 当 `kind === "register"` 时（`client.swarms.fsSet`）

`SessionRegistry` 改造：

- `openSession` 与 `execSession` **不再**对 `params.app` 调用
  `this.resolveTarget(params.app)`（`this.resolveTarget` 仅作用于内容目标
  `params.target`）。
- `SessionExecParams` 与 `SessionOpenParams` 透传 `app`、`appLocalFallbackPath`
  及 Q2 的 `swarmExplicit` 至
  `SessionRunHost.resolveExecAppReference`、`resolveOpenTarget` 与
  `prepareRun`。

##### 3. Daemon 统一 App 解析流程（`DaemonService.resolveAppReference`）

在 `apps/cli/src/daemon-api.ts` 中抽离统一的
`resolveAppReference`（覆盖全部 8 个 App 引用入口：`ipab exec`、`session_exec`、`ipab open --app`、`session_open(app)`、`ipab app inspect`、`app_inspect`、`ipab binding set`、`binding_set`；注：`4d859b14`
中 MCP 绑定工具名已为 `binding_set`，原 `app_associate` 仅残留于
`mcp-bridge.ts:58`）：

1. 调用 `classifyAppReference(rawApp)`：
   - `builtin` → 立即抛出 `INVALID_BUILTIN_URI`。
   - `cid` / `ipfs-cid` → 返回规范 CIDv1（无需查目录）。
   - `ipab-uri` → 按现有 Hub / 本地 Swarm URI 解析并桥接 CID（Hub 场景经
     `hubManager.bridgeCidToStore` 同步至本地 Store）。
   - `explicit-local-path` → 走 `resolveLocalBundleInput(rawApp)` +
     `snapshotLocalBundle`（由调用方 `Ownership` 管理临时快照生命周期）。
2. 若为 `bare-app-name`：
   - **第一步（最高优先级）**：按 Q2 的 Swarm 作用域规则查询目标 Swarm 的
     `<meta.appPath>/<name>`（默认 `ipab/apps/<name>`）。
     - Hub Swarm：通过 `hubManager.resolveSwarmPaths` 获取 `paths.appPath`，调用
       `hubManager.resolvePath(alias, `${paths.appPath}/${name}`)`，命中后按需经
       `hubManager.bridgeCidToStore` 桥接至本地 Store。
     - 本地 / 直连 Swarm：读取快照与 `swarmMeta` 获取 `meta.appPath`，经
       `statSwarmFsPath` 解析 `<meta.appPath>/<name>` 的 CID（`app inspect` 通过
       `swarmDirectory.inspectApp` 命中并直接返回完整目录详情）。
   - **第二步（仅当 `ipab/apps/<name>` 未命中）**：
     - 若请求携带
       `appLocalFallbackPath`（仅 CLI 在其 cwd 存在同名普通目录时提供），对该绝对路径调用
       `resolveLocalBundleInput` + `snapshotLocalBundle`；
     - Daemon **绝不再**对裸短名调用 `lstat(resolve(raw))`
       探测 Daemon 自身进程 cwd（彻底消除 MCP 调用或后台守护进程工作目录的隐式污染）。
   - **第三步（仍未命中）**：
     - 抛出 `HostError(..., 1, "NOT_FOUND", "validation")`，消息包含未找到的
       `<name>`、实际查询过的 Swarm（含 `ipab/apps/<name>`
       路径），并提示：可通过 `ipab app list`
       查看已安装 App、`ipab app set <name> <source>`
       安装，或若意图使用当前目录本地文件夹请传入 `./<name>`。

##### 4. 非 App 短名入口的边界

- **`ipab open TARGET` / `session_open(target)`**：`target`
  是内容 Bundle 目标而非 App 短名，保持原有内容目标解析不变，仅删除
  `builtin://<app>` 分支。
- **`ipab app set NAME SOURCE_OR_CID` / `app_set`**：`SOURCE_OR_CID` / `appRef`
  是待安装的 Bundle 来源（CID、`ipab://`、`.car`
  或本地目录），不按裸 App 短名解析，仅移除 `builtin://<app>` 支持（遇到
  `builtin://...` 报 `INVALID_BUILTIN_URI`）。
- **`ipab fs get` / `bundle export` / `bundle inspect` / `bundle build`**：移除
  `builtin://<app>` 特殊分支（详见 Q4 与 Supplemental Q6）。

---

### Q2：默认 Swarm 非 `local` 时的作用域与回退策略

#### 现状实查（关键发现）

- 在
  `apps/cli/src/cli.ts:1631`：`selectedSwarm = selection().effectiveCurrent ?? undefined`
  由 `effectiveConfig` 计算得出，总是将 `swarm.default`（如已切换至远程 Hub
  Swarm）填充到 `selectedSwarm`。
- 在 `cli.ts:4191-4196`（`open`）与 `cli.ts:4276`（`exec`），CLI **无条件发送
  `swarm: selectedSwarm`**。因此 Daemon 目前无法分辨该 `swarm`
  是来自用户显式传入的 `--swarm`，还是来自 `swarm.default` 默认配置。
- 在 `apps/cli/src/daemon-mcp.ts:2515,2562`，MCP `session_open` / `session_exec`
  仅在调用方显式传入 `args.swarm` 时传递 `swarm`；而
  `apps/cli/src/daemon-api.ts:9674` 中的 `resolveMcpSwarmRef(explicit)`
  未读取配置项 `swarm.default`，而是直接回退 `LOCAL_SWARM_ALIAS`。

#### 作用域与回退规则

| 入口类别               | 包含入口                                                                                                                 | 显式指定 Swarm（`--swarm` / MCP `swarm`）                              | 未显式指定 Swarm                                                                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **目录／绑定管理入口** | `ipab app inspect`、`app_inspect`、`ipab app set`、`app_set`、`ipab app rm`、`app_rm`、`ipab binding set`、`binding_set` | 严格仅查询指定 Swarm 的 `ipab/apps/<name>`，**绝不跨 Swarm 回退**      | 严格仅查询当前有效默认 Swarm（`swarm.default`，默认 `local`）的 `ipab/apps/<name>`，**绝不跨 Swarm 回退**                                                                                                                                                                                        |
| **启动入口**           | `ipab exec`、`session_exec`、`ipab open --app`、`session_open(app)`                                                      | 严格仅查询指定 Swarm 的 `ipab/apps/<name>`，**绝不回退 `local` Swarm** | 1. 先查询当前有效默认 Swarm（`swarm.default`）的 `ipab/apps/<name>`；<br>2. 若默认 Swarm 非 `local` 且返回 `NOT_FOUND`，回退查询 `local` Swarm 的 `ipab/apps/<name>`；<br>3. 若仍未命中且 CLI 提供了 `appLocalFallbackPath`，回退本地目录快照；<br>4. 仍未命中则报 `NOT_FOUND`（列出已查 Swarm） |

> 故障隔离约定：当默认 Swarm 为远程 Hub 且查询失败原因是鉴权失败、配置损坏或网络故障（非
> `NOT_FOUND` /
> `PATH_NOT_FOUND`）时，不静默吞掉异常，而是向上报错并提示用户可使用
> `--swarm local` 显式运行本机 App；仅在目标 Swarm 明确无该 `ipab/apps/<name>`
> 条目时回退 `local` Swarm。

#### CLI ↔ Daemon 显式性传递契约

为兼容 `/v1/sessions/open` 的 Swarm-neutral 校验（`daemon-api.ts:3386`
对无内嵌 Swarm 的路径要求携带
`swarm`）并精准表达调用意图，在启动接口中引入可选布尔字段
**`swarmExplicit?: boolean`**：

- **CLI 侧（`cli.ts`）**：
  - `const swarmExplicit = parsed.flags.swarm !== undefined;`
  - `exec`：`client.sessions.exec({ app, ...(appLocalFallbackPath ? { appLocalFallbackPath } : {}), ...(selectedSwarm ? { swarm: selectedSwarm } : {}), swarmExplicit, ... })`。
  - `open`：`client.sessions.open({ target, ...(app ? { app } : {}), ...(appLocalFallbackPath ? { appLocalFallbackPath } : {}), ...(selectedSwarm && ... ? { swarm: selectedSwarm } : {}), swarmExplicit, ... })`。
  - 注：`open ipab://hub-a/doc --app console` 中 `target` 内嵌了 `hub-a`，但
    `--swarm` 未显式指定；裸 `--app console` 的 App 作用域以 `swarmExplicit`
    判定（优先查 `selectedSwarm` / target 所在 Swarm，未命中时因未显式 `--swarm`
    允许回退 `local`
    Swarm，使用户在打开远端文档时可直接覆写使用本机安装的通用 App）。若用户传入
    `ipab open ipab://hub-a/doc --swarm hub-a --app console`，则
    `swarmExplicit = true`，严格仅查 `hub-a`。
- **MCP 侧（`daemon-mcp.ts`）**：
  - `session_exec` / `session_open`：调用方传了非空 `swarm` 时
    `swarmExplicit: true`；未传 `swarm` 时不传 `swarm` 且
    `swarmExplicit: false`。
  - 同时将 `DaemonService.resolveMcpSwarmRef(explicit)` 修正为：未显式传
    `explicit` 时读取 Daemon 当前有效配置 `swarm.default`（无配置时回退
    `LOCAL_SWARM_ALIAS`），使 MCP 目录工具与 CLI 在默认 Swarm 语义上保持一致。
- **直接调用 HTTP API 的默认语义**：
  - `/v1/sessions/exec` 与 `/v1/sessions/open` 若请求体提供了 `swarm` 但省略了
    `swarmExplicit`，按保守默认视为 `swarmExplicit = true`；若请求体未提供
    `swarm`，视为 `swarmExplicit = false` 并由 Daemon 读取 `swarm.default`。
- **单例会话复用一致性**：
  - `SessionRegistry.resolveExecSingletonApp` 必须把
    `app`、`swarm`、`swarmExplicit`、`appLocalFallbackPath`、`refresh`
    完整透传给 `runHost.resolveExecAppReference`，确保当 `swarm.default`
    为远程 Hub Swarm 时，`ipab exec console` 回退命中 `local` 的
    `ipab/apps/console` 后，同样能在启动前解析出规范 CID 并正确复用
    `session.singleton` 活跃会话。

---

### Q3：`console.cid` 特权信任锚与去哨兵嵌入图防护

#### 1. `console.cid` / `IPAB_CONSOLE_CID` 职责收敛与防提权边界

- **唯一职责**：本地宿主配置 `console.cid`（环境变量 `IPAB_CONSOLE_CID`，定义于
  `apps/cli/src/config.ts:51,65`）仅作为**本地宿主控制面特权信任锚**，不再承担任何 URI 解析（如原
  `builtin://console`）或自动安装职责。
- **严格 CID 级授权**：
  - `createConsoleGrant`（`system-console.ts:1125`）与
    `SystemConsoleHost.assertAuthorized`（`system-console.ts:1413`）仅当运行中 App 的规范 CIDv1 精确等于规范
    `console.cid` 时，授予
    `daemon.observe`、`session.close`、`session.note.edit` 与
    `privileged-console` 级 `session.embed`。
  - 当 `console.cid` 未配置（`null`）时，`createConsoleGrant` 返回
    `null`；此时用户仍可通过 `ipab exec console`
    正常启动已安装的普通 App，但该会话绝不获得任何 Console 控制面能力或
    `privileged-console` 嵌入权限。
- **防提权不变量**：
  - `ipab/apps/console` 名称或路径**永不**作为特权依据。
  - 若远程 Swarm 成员或 MCP Agent 调用
    `app_set({ name: "console", appRef: maliciousCid })` 篡改
    `ipab/apps/console`，用户执行 `ipab exec console` 时，Daemon 解析出
    `maliciousCid !== console.cid`，`createConsoleGrant` 返回
    `null`，`isConsoleSession` 为
    `false`，该 App 仅按普通沙箱 App 运行，无法调用任何 System
    Console 控制面或特权嵌入 API。
  - 反之，若同一合法 Console Bundle 以其他短名（如
    `ipab/apps/sys-console`）或直接按 CID 启动，只要规范 CIDv1 精确匹配
    `console.cid`，即正常获得授权（信任锚定于不可变内容哈希而非可变路径）。
- **错误文案对齐（`SystemConsoleHost.assertAuthorized`）**：
  - 未配置
    `console.cid`：`"Configured System Console CID (console.cid) is not set."`
  - CID 格式无效：`"Invalid System Console grant or configured console.cid."`
  - CID 不匹配：`"System Console grant appCid does not match the configured System Console CID (console.cid)."`

#### 2. 去除 `BUILTIN_CONSOLE_URI` 哨兵后的嵌入图防护设计

移除 `apps/cli/src/daemon-embed-session.ts` 中的 `BUILTIN_CONSOLE_URI`
导出常量后，嵌入图防护完全切换为**规范 CID + 私有内部身份标识**：

1. **命名去 builtin 化**：
   - `EmbedRegistryHost.getBuiltinConsoleCid()` →
     `getConfiguredConsoleCid(): string | null`
   - `SessionRegistryOptions.getBuiltinConsoleCid` /
     `SessionRegistry.getBuiltinConsoleCid()` → `getConfiguredConsoleCid`
   - `SystemConsolePorts.currentBuiltinConsoleCid` /
     `createConsoleGrant({ currentBuiltinConsoleCid })` →
     `currentConfiguredConsoleCid`
2. **`normalizeAppRef`（`daemon-embed-session.ts:883`）**：
   - 移除
     `if (trimmed === BUILTIN_CONSOLE_URI) return BUILTIN_CONSOLE_URI;`，统一仅做
     `CID.parse(trimmed).toV1().toString()`（无法解析则保留 trimmed 字符串）。
3. **Console 身份判定**：
   - `SessionRegistry.isConsoleSession(sessionId)`（`daemon-session-registry.ts:7925`）：移除
     `if (session.appCid === BUILTIN_CONSOLE_URI) return true;`，纯粹比较
     `canonicalizeCid(session.appCid) === canonicalizeCid(configuredCid)`（且要求
     `configuredCid !== null`）。
   - `EmbedSessionManager.isConsoleRef(appRef)`（`daemon-embed-session.ts:1050`）：移除
     `normalized === BUILTIN_CONSOLE_URI`，仅检查
     `configuredConsoleCid !== null && normalized === configuredConsoleCid`。
   - `EmbedSessionManager.isConsoleSessionRecord(session)`：维持
     `this.host.isConsoleSession(session.sessionId) || this.isConsoleRef(session.appCid)`。
4. **防自嵌入与防成环（私有 Symbol 身份）**：
   - 在 `daemon-embed-session.ts`
     模块内部定义不可导出、不可伪造的私有 Symbol：`const CONFIGURED_CONSOLE_IDENTITY = Symbol("ipab.configuredConsole");`。
   - `ancestorApps(parent)` 返回 `Set<string | symbol>`；抽取辅助函数
     `embedAppIdentity(record: EmbedHostSessionRecord): string | symbol | null`：
     - 若 `this.isConsoleSessionRecord(record)` 为真，返回
       `CONFIGURED_CONSOLE_IDENTITY`；
     - 否则返回 `normalizeAppRef(record.appCid)`。
   - `validateAttachGraph(parent, child)` 对 `child`
     及其所有已挂载后代节点使用同一 `embedAppIdentity(current)` 检查是否命中
     `ancestorApps(parent)`：
     - 若命中则抛出
       `EmbedSessionError("EMBED_SELF_APP_FORBIDDEN", "The same App cannot recur on an embed path.")`。
   - 使用私有 `Symbol`
     相比字符串哨兵的优势：彻底杜绝与任何外部 URI/CID 冲突，且不再依赖历史 URI 概念，同时在
     `console.cid` 存在时严格阻断 `Console → Console` 与
     `Console → AppA → Console` 递归。
5. **普通 App 禁止嵌入 Console（`DaemonService.resolveScopedTarget`）**：
   - `apps/cli/src/daemon-api.ts:7667` 中移除
     `|| appCid === this.builtins.appCids.get("console")`，保留并规范化检查：
     ```ts
     const configuredConsole = this.configuredConsoleCid();
     const canonicalConsole = configuredConsole
       ? CID.parse(configuredConsole).toV1().toString()
       : null;
     if (canonicalConsole !== null && appCid === canonicalConsole) {
       throw denied; // EMBED_FORBIDDEN
     }
     ```

---

### Q4：`builtin://` URI 与内置基础设施的彻底瘦身范围

#### 必须保留的 `builtin://schema/*` 能力

- `apps/cli/src/builtin-uri.ts`：`BUILTIN_NODE_APP_SCHEMA_URI`（`builtin://schema/node-app.v1`）、`BUILTIN_NODE_APP_SCHEMA_CID`、`BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI`（`builtin://schema/project-template.v1`）、`BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID`、`BUILTIN_SCHEMA_CIDS`、`formatBuiltinSchemaUri`、`isBuiltinReference`。
- `apps/cli/src/builtins.ts`：加载随包分发的两个内核 Schema 块（`builtinAppSchema()`、`builtinTemplateSchema()`），导出
  `builtinContent(): Promise<BuiltinContentSnapshot>`（仅含
  `blocks: ReadonlyMap<string, Uint8Array>`）。
- `apps/cli/src/daemon-api.ts`：`resolveCidWithBuiltins` 与 `builtinBaseStore`
  对 `this.builtins.blocks`（内核 Schema 块）的只读回退解析。
- 随包分发的 `dist/builtins/skill.ipab.car`（`skill-source.ts`）与
  `dist/builtins/template.*.car`（`template-source.ts`）不受影响。
- `apps/cli/src/system-console.ts` 中 Local Swarm 的
  `identityKey: "local:builtin"` 与 `classifyOwner` 的 `builtin:`
  归类保持原语义不变（与 `builtin://<app>` 无关）。

#### 彻底删除与重构清单

| 文件                                                                        | 变更类型     | 具体删除／重构项                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/builtin-apps.ts`                                              | **删除文件** | 移除空数组 `builtinApps` 及 `BuiltinAppDefinition`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/cli/src/builtin-uri.ts`                                               | **重构**     | `BuiltinUri` 收敛为 `{ readonly kind: "schema"; readonly name: string; readonly uri: string }`；删除 `BUILTIN_APP_RE`、`RESERVED_BUILTIN_APP_NAMES`、`formatBuiltinAppUri`；`isBuiltinUri` 仅匹配 `BUILTIN_SCHEMA_RE`；`parseBuiltinUri` 对任何非 `builtin://schema/<name>` 的 `builtin:` URI（含 `builtin://console`）统一抛出 `HostError(..., 2, "INVALID_BUILTIN_URI")`，提示改用裸 `<name>`（`ipab/apps/<name>`）、`ipab://` URI、CID 或本地路径                                                                                                                                                                                              |
| `apps/cli/src/builtins.ts`                                                  | **重构**     | 删除 `BuiltinAppEntry`、`loadBuiltinApps`、`resolveReservedBuiltinApp` 及所有无用导入；`BuiltinContentSnapshot` 仅保留 `readonly blocks: ReadonlyMap<string, Uint8Array>`（删除 `apps`、`defaults`、`appCids`、`reservedAppNames`）                                                                                                                                                                                                                                                                                                                                                                                                               |
| `apps/cli/src/state.ts`                                                     | **重构**     | `State` 构造器移除 `builtins: readonly BuiltinAppEntry[] = []` 参数；删除 `builtinApps()` 与 `builtinApp()`；`State.resolve` 移除 `parsed.kind === "app"` 分支，仅解析精确 CID 或 `BUILTIN_SCHEMA_CIDS`，更新错误文案去掉 `builtin://<app>`                                                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/cli/src/cli.ts`、`apps/cli/src/swarm.ts`                              | **重构**     | 移除构造 `State` 时传入的 `builtins.apps` / `builtins?.apps ?? []` 参数；`cli.ts` 删除 `inspected.builtinDefault`、`resolved.builtinDefault` 与 `error.code === "CONSOLE_NOT_CONFIGURED"` 特判                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/cli/src/cli-daemon.ts`                                                | **重构**     | `resolveLocalPathIfPresent`、`resolveLocalBindingTarget`、`resolveOpenOrExecTarget` 中 `isBuiltinReference` 仅经 `parseBuiltinUri` 放行 `builtin://schema/<name>`（非 schema 自动抛 `INVALID_BUILTIN_URI`）；新增 `prepareCliAppReference` 供全部 App 引用入口使用                                                                                                                                                                                                                                                                                                                                                                                |
| `apps/cli/src/daemon-api.ts`                                                | **重构**     | 删除 `resolveConsoleBuiltinApp` 与 `CONSOLE_NOT_CONFIGURED`；删除 `resolveReservedBuiltinApp` 全部引用；`resolveLocalRef` 简化为直接调用 `this.state.resolve`；移除 `handleBindingResolve` 与 `handleSwarmBindingsInspect` 中的 `this.builtins.defaults` 与 `builtinDefault`；移除 `handleStoreInspect`、`handleStoreImport(mode="build")`、`handleStoreExport` 中 `this.state.builtinApp(...)` 与 `parsed.kind === "app"` 分支；移除 `handleRunsList` 中 `this.state.builtinApps()` 循环；更新 `handleRunPrepare` 缺省绑定报错文案（移除 built-in App 措辞）；`builtinSummary` 仅返回 `{ names: [], totalBlockBytes }` 并移除 `builtinApps` port |
| `apps/cli/src/daemon-session-registry.ts`                                   | **重构**     | 删除 `BUILTIN_CONSOLE_URI` 导入与分支、`execSession` 中 `isBuiltinReference` 特例；重命名 `getBuiltinConsoleCid` → `getConfiguredConsoleCid`；去除对 `params.app` 的 `this.resolveTarget` 提前本地路径改写                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/cli/src/daemon-embed-session.ts`                                      | **重构**     | 删除 `BUILTIN_CONSOLE_URI`；重命名 `getBuiltinConsoleCid` → `getConfiguredConsoleCid`；`ancestorApps` / `validateAttachGraph` 改用私有 `CONFIGURED_CONSOLE_IDENTITY` Symbol                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/cli/src/system-console.ts`、`apps/cli/src/system-console-sessions.ts` | **重构**     | 删除 `BuiltinAppEntry`、`builtinApps` port 与 `LocalBundleMetaResolver.findBuiltinApp`；重命名 `currentBuiltinConsoleCid` → `currentConfiguredConsoleCid` 并更新 `assertAuthorized` 错误文案                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `apps/cli/src/swarm-directory.ts`、`apps/cli/src/daemon-client.ts`          | **重构**     | 移除 `BindingInspectResult.builtinDefault`、`inspectBinding` / `inspectBindingDirectory` 的 `builtinDefault` 选项，以及 `daemon-client.ts` `resolveBinding` 返回类型的 `builtinDefault` 字段                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

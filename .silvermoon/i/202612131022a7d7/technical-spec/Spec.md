# 核心设计：US-02 方便地切换 Swarm

> **Idea ID**：`202612131022a7d7`
>
> **配套补充设计**：[Supplemental.md](./Supplemental.md)

## 用户关注的问题（调研结果）

### 问题 1：Swarm 登记目录与 CLI 默认值解析契约

#### 1.1 代码库现状调研

- **登记来源（两处独立注册表）**：
  1. `State.allSwarms()`（`apps/cli/src/state.ts`）：返回内置
     `local`（`{ cid: LOCAL_SWARM_URL, alias: "local", local: true }`）与 SQLite
     `swarms(cid, alias)` 表中的既有登记记录（`alias` 可为 `null`，`cid`
     实为规范化后的配置 URL）。
  2. `HubManager.list()` /
     `listHubSwarms(stateDir)`（`apps/cli/src/hub-store.ts`、`daemon-hub.ts`）：读取
     `hub-swarms.json`，返回 `HubSwarmEntry[]`（包含
     `alias`、`url`、`owner`、`swarmId?`、`knownAuthorityEpoch`、`lastSeq?`、`lastHeadCid?`）。
  - 两处注册表彼此独立，因此不同来源之间允许出现**同名 alias**，且 legacy 记录允许**无 alias（`null`）**。
- **CLI 默认值来源（两级读取）**：
  1. 主来源：`state.config({ includeSecrets: false })["swarm.default"]`（`apps/cli/src/state.ts`、`daemon-api.ts`、`cli.ts`）。注意
     `config.ts` 中 `defaults["swarm.default"] = LOCAL_SWARM_URL` 仅用于
     `effectiveConfig()`
     计算；当用户未显式保存时，`state.config()["swarm.default"]` 为
     `undefined`（或 `null`）。`ipab swarm use` 写入的是解析后的 URL（或
     `LOCAL_SWARM_URL`）。
  2. 兼容回退：`hub-swarms.json` 中的
     `defaultAlias`（`apps/cli/src/hub-store.ts`、`hub-cli.ts`）。注意现有
     `getDefaultHubSwarmAlias()` 在 `defaultAlias` 悬空时会静默返回
     `null`；为区分「未设置」与「悬空失效」，需新增只读辅助函数（如
     `readRawDefaultHubSwarmAlias(stateDir)`）读取原始 `defaultAlias`。
- **现有连接观测**：`SystemConsoleHost.buildConnections()`（`apps/cli/src/system-console.ts`）已将上述来源合并为
  `ConsoleConnectionEntry[]`，并叠加本地 `diagnostics-journal` 中的
  `HubHealthObservation`（零网络请求）。其 `identityKey` 规则为：
  - 内置本机：`local:builtin`
  - 既有登记：`legacy:${swarm.cid}`
  - Hub Swarm：`hub:${hub.url}:${hub.owner}:${hub.swarmId ?? "pending"}`

#### 1.2 目标宿主接口设计

在 `SystemConsoleHost.query()` 中新增只读查询类型 `kind: "swarms"`（仅需
`observe` 权限），并在 `bundles/system-console/src/server/app.ts`
暴露对应的 MCP 工具 `console_swarms`。

选择独立 `kind: "swarms"` 而非复用 `connections` 或 `overview` 的原因：

- `connections`
  带分页参数（默认 25 条），若已登记 Swarm 超过单页会导致切换器漏项；
- `overview` 会触发 `observeStorage()`、Runs 与 Diagnostics 全量聚合，且会吞掉
  `buildConnections` 异常转为卡片局部错误，不适合用于高频切换与目录校验；
- `swarms`
  为纯本地只读查询（无网络 I/O），一次返回完整目录、CLI 默认值解析结果及各空间最新健康观测，既满足初始化，也可在每次切换/刷新时顺带完成登记变动核验（AC-06）。

**请求参数（严格白名单校验）**：

```ts
// SystemConsoleHost.query
{
  kind: "swarms";
} // 允许字段仅 ["kind"]；无任何写配置参数
```

**响应契约（`SwarmsResponse`）**：

```ts
export type SwarmAvailability =
  | "available" // local 或 Hub 观测正常且未过期
  | "stale" // Hub 最近观测正常但超过 CONSOLE_FRESHNESS_MS (60s)
  | "unobserved" // Hub 尚未探测过（observedAt === null）
  | "offline" // Hub 不可达 / 超时（reachability === "error"）
  | "unauthorized" // 权限不足或信任校验失败（trust/read 为 denied 或 trust 为 error）
  | "error" // 其他探测失败（read === "error"）
  | "unsupported"; // legacy 登记来源（不支持 Hub 探测协议）

export interface SwarmCatalogEntry {
  readonly identityKey: string; // 与 ConsoleConnectionEntry.identityKey 严格一致
  readonly transport: "local" | "hub" | "legacy";
  readonly alias: string | null;
  readonly displayName: string; // local -> "local"；有 alias 用 alias；无 alias 用规范化 host/URL
  readonly disambiguator: string; // local -> "本机空间"；hub -> url + 短 owner/swarmId；legacy -> url
  readonly url: string | null;
  readonly owner: string | null;
  readonly swarmId: string | null;
  readonly availability: SwarmAvailability;
  readonly reachability: HealthLevel;
  readonly trust: HealthLevel;
  readonly read: HealthLevel;
  readonly write: HealthLevel;
  readonly lastSeq: number | null;
  readonly lastHeadCid: string | null;
  readonly observedAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
  readonly stale: boolean;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export type DefaultSwarmResolution =
  | {
      readonly status: "resolved";
      readonly source: "config" | "legacy-hub-default";
      readonly rawValue: string;
      readonly identityKey: string;
      readonly reason: null;
    }
  | {
      readonly status: "unset";
      readonly source: "none";
      readonly rawValue: null;
      readonly identityKey: "local:builtin";
      readonly reason: string; // e.g. "CLI default Swarm is not set; defaulting viewport to local."
    }
  | {
      readonly status: "invalid";
      readonly source: "config" | "legacy-hub-default";
      readonly rawValue: string;
      readonly identityKey: null;
      readonly reason: string; // 说明未命中已登记空间或存在歧义
    };

export interface SwarmsResponse {
  readonly snapshotVersion: number;
  readonly sampledAt: string;
  readonly observedAt: string | null;
  readonly items: readonly SwarmCatalogEntry[];
  readonly defaultResolution: DefaultSwarmResolution;
}
```

#### 1.3 四态规则与安全细节

1. **`resolved`**：`swarm.default`（或仅当 `swarm.default` 未设置时的 legacy
   `hub-swarms.json` `defaultAlias`）唯一命中目录中某一项（匹配顺序：`"local"` /
   `LOCAL_SWARM_URL` → `local:builtin`；规范化 URL 匹配 `legacy` 或 `hub`；精确
   `alias` 或 `swarmId` 匹配）。若同时命中多个不同
   `identityKey`（例如不同来源同名 alias 或同 URL 不同 owner），不猜测，直接归入
   `invalid`（`AMBIGUOUS_DEFAULT`）。
2. **`unset`**：`state.config({ includeSecrets: false })["swarm.default"]` 为
   `undefined`/`null`/空串，且 `hub-swarms.json` 无 `defaultAlias`。返回
   `status: "unset"`、`identityKey: "local:builtin"`，前端默认进入 `local`
   并展示明确提示条（可关闭）。
3. **`invalid`**：存在已保存的默认值，但无法解析到唯一已登记项（如外部移除、配置损坏或歧义）。返回
   `status: "invalid"`、`identityKey: null` 及可读原因；前端**不静默回退到
   `local`**，保持「未选择有效空间」状态并展示原因与选择入口。
4. **`catalog-error`**：若 `listSwarms()`、`listHubSwarms()`、读取
   `swarm.default` 或解析 `hub-swarms.json`
   抛错，`SystemConsoleHost.query({ kind: "swarms" })`
   直接抛出带错误码的结构化异常（如
   `CONSOLE_UNAVAILABLE`），**绝不吞错并返回仅含 `local`
   的降级列表**。前端进入明确的 `catalog-error`
   状态，展示错误详情并提供「重试加载目录」按钮。
5. **脱敏保证**：`SwarmCatalogEntry` 仅暴露 `url`、公开的 `owner`
   公钥、`swarmId`、`alias` 与健康摘要，绝不读取或返回私钥、Daemon
   token 或认证头。

---

### 问题 2：所选 Swarm 状态展示与定向刷新机制

#### 2.1 所选 Swarm 状态呈现（AC-03 / AC-05）

切换目标后，界面立即展示所选空间的身份与状态（无须等待 US-01 内容浏览上线）：

- **身份信息**：`displayName`、来源标签（`本机 local` / `Hub` /
  `Legacy`）、`disambiguator`（完整 URL / 短 `owner` / `swarmId`）。
- **状态与原因**：
  - `local:builtin`：始终为
    `available`（「本机空间 · 可用」），`read: ok / write: ok`，不显示远端离线或过期告警。
  - `hub:*`：按 `availability` 显示对应徽章与清晰说明（`available` 显示
    `lastSeq`、`lastHeadCid`、`observedAt`；`stale`
    保留上次观测值并醒目标注「已过期」；`unobserved`
    说明被动视图不自动连网并引导点击「探测连接」；`offline` / `unauthorized` /
    `error` 保留当前选中目标、显示 `errorCode` 与
    `errorMessage`，绝不以空数据冒充成功，也不静默切回 `local` 或上一空间）。
  - `legacy:*`：状态为
    `unsupported`，明确说明属于既有配置 URL 登记来源、当前不支持 Hub 主动探测，并提供「另选空间」入口。

#### 2.2 定向刷新 / 重试机制

现有 `SystemConsoleHost.refresh()` 仅支持按
`targets?: string[]`（alias 列表）探测 Hub，存在两个局限：按 alias 过滤在别名变更或重名时不够精确；无法明确针对
`identityKey` 重试。

**向后兼容扩展**：

- `console_refresh` / `SystemConsoleHost.refresh()` 保留原有
  `targets?: string[]`（按 alias），新增可选字段
  `identityKeys?: string[]`（最多 64 项，严格校验）。
- 当传入 `identityKeys` 时，仅探测 `identityKey` 命中的 Hub Swarm；若目标为
  `local:builtin` 或 `legacy:*`，不发起网络请求并原样返回最新本地快照。
- 前端针对当前选中空间的「重试 / 探测连接」按钮调用：
  - 若当前为 `hub:*`：`client.refresh({ identityKeys: [selected.identityKey] })`
    → 随后（或直接用返回的最新观测叠加
    `client.swarms()`）更新当前空间状态，同时检查登记是否变动。
  - 若当前为 `local:builtin` 或 `legacy:*`：调用 `client.swarms()`
    刷新目录快照即可。
- **全域 Connections 保持完整**：`Connections`
  Tab 继续展示全部已登记来源的四层健康矩阵（Reach / Trust / Read /
  Write），仅对匹配 `selectedIdentityKey`
  的行叠加「当前选中」徽章，不做列表过滤。

#### 2.3 视口隔离与非破坏性约束（AC-07）

- **不修改 CLI 默认值**：全链路均为 `observe` 只读权限，不暴露任何写入
  `swarm.default` 或 `hub-swarms.json` 的接口。
- **视口内独立记忆**：`selectedIdentityKey`
  仅保存在当前 React 组件树内存状态中，不写入 `localStorage` / `sessionStorage`
  / `BroadcastChannel` / URL 参数；多个已打开的 Console 视口互不影响。
- **初始化单次读取默认值**：仅在视口首次成功加载 `swarms`
  目录（`initializedRef.current === false`）时应用
  `defaultResolution`；后续轮询或手动刷新不再覆盖用户当前选择，即使外部执行了
  `ipab swarm use` 也不会抢走当前视口焦点。
- **不干扰 Session 生命周期**：切换 Swarm 不调用任何 `closePreview` /
  `closeCommit` 或 Session 控制接口，也不改变 Runs &
  Sessions 列表中任何正在运行 Session 的状态或关闭目标判定。

---

### 问题 3：无竞态异步切换与刷新控制

#### 3.1 根因分析

检查 `bundles/system-console/src/web/mcp-view.tsx`
可知：`createMcpConsoleClient()` 底层通过 `viewClient.callTool(name, args)`
发起 MCP JSON-RPC 调用，**`McpAppViewClient.callTool` 不支持传入
`AbortSignal`**。因此，仅依赖 `AbortController` 无法在 MCP
Apps 通道下阻止旧请求的延迟返回。

#### 3.2 单调递增轮次守卫（Monotonic Generation Guard）

在 Swarm 状态管理器中维护两个独立的单调递增计数与引用（不依赖 `AbortController`
取消能力，同时在 Web 侧仍可叠加 `AbortController` 作为优化）：

1. **`selectionGenRef`（用户切换/定向操作轮次）**：每次用户主动切换目标（`selectSwarm(targetKey)`）、点击重试探测（`retrySelectedSwarm()`）或重试加载目录（`reloadCatalog()`）时，`const gen = ++selectionGenRef.current`。
2. **`selectedKeyRef`（当前有效目标的同步引用）**：与 React
   state 同步，供异步回调实时比对。

**关键状态流转规则**：

- **切换瞬间（同步）**：调用 `selectSwarm(targetKey)` 时：
  1. `const gen = ++selectionGenRef.current`；
  2. 立即更新
     `selectedIdentityKey = targetKey`，清除上一空间的报错与定向探测状态，将
     `switchStatus` 置为
     `"loading"`（若目录中已有该项基础身份，可立即展示新空间的身份骨架与「加载状态中…」，**绝不保留旧空间的健康数据或错误贴在新空间名下**）；
  3. 发起异步刷新（`client.swarms()`）。
- **异步完成 / 失败 / `finally` 守卫**：
  - 成功回调：仅当 `mounted.current && gen === selectionGenRef.current`
    时，才写入最新的 `catalog`、`selectedEntry` 并置 `switchStatus = "ready"`。
  - 失败回调：仅当 `mounted.current && gen === selectionGenRef.current`
    时，才写入错误态并保留 `selectedIdentityKey = targetKey`（不回滚到旧目标）。
  - `finally`：仅当 `mounted.current && gen === selectionGenRef.current`
    时，才将 `isSwitching` / `isProbing` 置为
    `false`，确保旧请求结束不会过早关闭新请求的 loading 指示器。
- **场景验证**：
  - **`A → B`**：A 请求持有 `gen=1`，B 请求持有 `gen=2`。无论 A 的成功、失败或
    `finally` 在 B 之前还是之后返回，`1 !== 2` 全部丢弃。
  - **`A → B → A`**：第一次 A 持有 `gen=1`，B 持有 `gen=2`，第二次 A 持有
    `gen=3`。即使第一次 A（同为 A！）的旧结果在最后到达，`1 !== 3`
    依然被严格丢弃，不会用旧快照覆盖第三次请求的结果。
- **后台周期轮询协调**：后台静默轮询捕获发起前的
  `capturedGen = selectionGenRef.current`，返回时若
  `capturedGen !== selectionGenRef.current`
  则直接丢弃本次轮询结果，防止轮询覆盖刚刚发生的手动切换。

---

### 问题 4：外部登记变动处理策略

每次成功获取新的 `SwarmsResponse.items` 后，按 `selectedIdentityKey`
进行精确对账（绝不按 `alias` 匹配）：

| 对账情形                                          | 判定条件                                                                                                                 | 系统行为（满足 AC-06）                                                                                                                                                             |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **正常保持**                                      | `items` 中存在相同 `identityKey`，且 `alias` 未变                                                                        | 保持选中，静默更新观测状态与 `displayName`。                                                                                                                                       |
| **仅别名变化**                                    | `items` 中存在相同 `identityKey`，但 `alias` 与上次不同                                                                  | **保持选中同一 `identityKey`**，立即更新切换栏与卡片上的 `displayName` / `alias`；记录轻量提示（如「空间别名已更新为 X」），不中断浏览、不混淆目标。                               |
| **目标消失**                                      | `items` 中不再存在 `selectedIdentityKey`，且无同名新记录                                                                 | 不静默切回 `local` 或 CLI 默认值；进入 `selectionIssue = "removed"` 状态，保留原目标展示名称用于提示（「此前选中的空间 X 已从本机登记中移除，请重新选择空间」），高亮切换入口。    |
| **身份变化（同名替换或 `swarmId`/`owner` 变更）** | `items` 中不再存在 `selectedIdentityKey`，但存在其他 `identityKey` 使用了相同 `alias`（或同 URL 不同 `owner`/`swarmId`） | **严禁按别名静默绑定到新记录**；进入 `selectionIssue = "identity-changed"` 状态，明确提示「空间 X 的登记身份已变更，为避免误操作请手动重新选择」，用户可在切换器中主动点选新记录。 |

> **关于 `hub-swarms.json` 中 `swarmId` 从缺失到写入的边界**：`identityKey` 延续
> `SystemConsoleHost.buildConnections()` 的
> `hub:${url}:${owner}:${swarmId ?? "pending"}` 定义。若 Hub 在
> `hub-swarms.json` 中从未持久化 `swarmId`（仅在探测日志 `diagnostics-journal`
> 中记录），`identityKey` 始终保持 `pending` 不变；若外部命令将
> `hub-swarms.json` 中的 `swarmId` 改为不同值，则 `identityKey`
> 变化并触发上述「身份变化」显式提示，确保身份强一致。

---

### 问题 5：跨页面 UI/UX、无障碍交互与 US-01 可复用上下文

#### 5.1 顶层持久 Swarm 切换栏（AC-01 / AC-02）

在 `ConsoleApp.tsx` 的 `<main className="console-main">` 顶部（`console-bar`
内或紧邻其下的 `swarm-bar`）放置跨所有 5 个 Tab 持久可见的 Swarm 切换栏：

- **标签与选择器**：使用原生
  `<label htmlFor="console-swarm-select">当前 Swarm</label>` +
  `<select id="console-swarm-select">`（原生支持 `Tab` 聚焦、`↑`/`↓`
  浏览、`Enter`/`Space` 选择、`Escape`
  取消，屏幕阅读器兼容性最佳，且在窄屏与 MCP Apps 嵌入式视口内无浮层裁剪风险）。
- **选项文案规范**：
  - `local`：`local（本机空间）`
  - 唯一别名 Hub/Legacy：`<alias> · <transport>`（若存在重名或无别名，则自动附带消歧标识，如
    `<alias> · hub · <host> (<shortOwner>)` 或 `(未命名) · legacy · <url>`）。
  - 当处于 `invalid` 默认值或 `removed`/`identity-changed`
    异常态时，展示一个禁用占位选项（`— 请选择 Swarm —`），避免 `<select>`
    视觉上误选第一项 `local`。
- **紧邻控件**：
  - 当前空间状态徽章（如 `本机可用` / `已连接` / `观测过期` / `尚未观测` /
    `离线` / `无权限` / `暂不支持`）；
  - 定向操作按钮（对 Hub 空间显示「探测连接 / 重试」，对异常目录显示「重试加载目录」）。

#### 5.2 作用域清晰区分（AC-02 / AC-03）

1. **当前 Swarm 作用域区域（`当前 Swarm 作用域` 徽章）**：
   - 在 `Overview` 页面顶部增加独立的 **「当前 Swarm 空间」面板**（标记
     `当前 Swarm 作用域`），集中展示所选空间的身份（别名、来源、`url`、`owner`、`swarmId`）、连接四层状态、`lastSeq`
     / `lastHeadCid`、`observedAt`、不可用原因以及「重试探测 / 切换空间」提示。
   - 当处于 `unset` 默认提示、`invalid` 默认值、`catalog-error` 或
     `removed`/`identity-changed` 异常态时，在切换栏下方显示对应的
     `role="status"` 或 `role="alert"` 明确说明横幅，并附带可操作按钮。
2. **本机全局区域（`本机全局范围` 徽章）**：
   - `Overview` 中的 Runs & Sessions、Connections、Storage & Retention、Write
     Conflicts & Sync 四个既有卡片，以及
     `Runs & Sessions`、`Connections`、`Storage & Retention`、`Diagnostics`
     四个 Tab 页眉，均统一标注 `本机全局范围`
     徽章（并附简明说明：反映本机 Daemon 全局观测，不受当前所选 Swarm 过滤），彻底消除作用域歧义。

#### 5.3 面向 US-01 的可复用 React Context / Hook

新增独立模块 `bundles/system-console/src/shared/swarm-context.tsx`，导出
`SwarmSelectionProvider` 与 `useSelectedSwarm()`：

```ts
export interface SwarmSelectionContextValue {
  readonly catalog: readonly SwarmCatalogEntry[];
  readonly catalogState: "loading" | "ready" | "error";
  readonly catalogError: string | null;
  readonly selectedIdentityKey: string | null;
  readonly selectedSwarm: SwarmCatalogEntry | null;
  readonly selectionState:
    | "loading"
    | "ready"
    | "invalid-default"
    | "removed"
    | "identity-changed"
    | "catalog-error";
  readonly selectionNotice: string | null;
  readonly defaultResolution: DefaultSwarmResolution | null;
  readonly busy: boolean;
  readonly selectSwarm: (identityKey: string) => Promise<void>;
  readonly retrySelectedSwarm: () => Promise<void>;
  readonly reloadCatalog: () => Promise<void>;
}
```

后续 US-01（在选定 Swarm 中浏览目录、搜索与查看详情）可直接作为新 Tab 或面板挂载在
`SwarmSelectionProvider` 内，通过 `useSelectedSwarm()` 订阅
`selectedIdentityKey` 与
`selectedSwarm`，天然继承默认值初始化、竞态隔离与登记变动处理，无须重复建设。

---

### 问题 6：Web 与 MCP Apps 一致性及安全边界

#### 6.1 双入口天然一致的架构事实

经核查 `bundles/system-console/scripts/ipab-prebuild.mjs`、`src/server/app.ts`
与 `src/web/mcp-view.tsx`：

- System Console 的 Web UI（通过 Daemon `ui://ipab/session-host`
  环回 HTTP 代理提供）与 MCP Apps UI（嵌入式
  `ui://ipab/system-console`）**共用同一份打包产物
  `resources/mcp/console.html`**，并通过同一套 `connectMcpAppView` →
  `callTool("console_*")` → `startSystemConsole` →
  `context.systemConsole.{query, refresh, closePreview, closeCommit}` → IPC →
  `SystemConsoleHost` 链路执行。
- 因此，只需在
  `SystemConsoleHost`（`apps/cli/src/system-console.ts`）、`DaemonService`
  注入端口（`apps/cli/src/daemon-api.ts`）、`createConsoleService`
  与 MCP 工具注册（`bundles/system-console/src/server/app.ts`）、`createMcpConsoleClient`（`bundles/system-console/src/web/mcp-view.tsx`）以及共享
  `ConsoleApp`（`bundles/system-console/src/shared/ConsoleApp.tsx`）中同步新增
  `swarms` 能力与 `refresh.identityKeys`，Web 与 MCP
  Apps 双入口即可保证 100% 行为一致。

#### 6.2 授权与最小权限边界（AC-08）

- **精确内置 App CID 授权不变**：`consoleQuery` 与 `consoleRefresh` 继续经由
  `ipc.ts` 的 `consoleHandlers` 与
  `SystemConsoleHost.assertAuthorized(grant, "observe")` 校验
  `grant.appCid === currentBuiltinConsoleCid`、`grant.generation` 及
  `isRunActive(grant.runId)`。
- **不扩大其他 App 权限**：`bundles/swarm-explorer` 保持独立只读快照 App，不接入
  `systemConsole` 宿主能力。
- **零凭据暴露、零配置写入**：不向浏览器/视图暴露 Daemon Bearer token、私钥或
  `swarm.default` 写入接口；不因展示切换器而递归拉取 Swarm 内容。
- **既有能力无回退**：保留现有日志脱敏分页（`console_log`）、四层观测与受控关闭双步确认（`console_close_preview`
  / `console_close_commit` / `console_close_status`）。

---

## 验收标准追溯矩阵

| 验收标准 | 对应核心设计                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------- |
| AC-01    | 问题 1（`kind: "swarms"` 合并 `local` / Hub / Legacy，`displayName` + `disambiguator`，`catalog-error` 不降级） |
| AC-02    | 问题 5（跨 5 Tab 持久原生 `<select>` 切换栏、`当前 Swarm 作用域` 卡片、全站 `本机全局范围` 徽章）               |
| AC-03    | 问题 2（7 态 `SwarmAvailability` 即时呈现 + `Connections` Tab 保持全域完整并高亮当前项）                        |
| AC-04    | 问题 3（`selectionGenRef` 单调递增轮次守卫覆盖成功/失败/`finally` 及 `A → B → A`）                              |
| AC-05    | 问题 2（离线/无权限/未观测/过期/不支持均保留选中目标、展示错误码与原因、提供定向重试或另选）                    |
| AC-06    | 问题 4（按 `identityKey` 精确对账：仅改别名平滑更新，消失或身份变化显式提示重选）                               |
| AC-07    | 问题 1 + 问题 2（仅初始化读取 CLI 默认值四态；纯内存视口状态；零写配置、零跨视口同步、零 Session 干扰）         |
| AC-08    | 问题 6（Web / MCP Apps 共用 `console_swarms` + `console_refresh`；精确 CID `observe` 授权；零 token 暴露）      |
| AC-09    | 补充问题 2 + 补充问题 3（针对性单元/组件/宿主测试 + 内置 CAR 重建 + 根 `pnpm check` + 独立测试实例 GUI 验证）   |

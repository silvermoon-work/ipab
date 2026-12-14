# 核心设计：US-04 查看与理解全部 Sessions

> **Idea ID**：`2026121401347cb2`（`console-us04-session-overview`）
>
> **状态**：`technical-spec` 核心设计（回应 `research-scope` 中的用户关注问题
> `RQ-01` 至 `RQ-07`），配套补充设计见
> [Supplemental.md](./Supplemental.md)（`RQ-08`）。
>
> **验收映射**：严格覆盖 [需求规格](../requirements/Spec.md) 的 `AC-01` 至
> `AC-09`。

## 设计总览

本设计在不改写底层 Save / Close / Draft 协议、不扩大 System Console
最小权限边界、不引入 US-03 嵌入启动能力的前提下，完成宿主数据契约扩展与前端
Sessions 视图重构：

1. **宿主侧（`apps/cli`）**：扩展 `ActiveRunSnapshot`、`SessionReadOnlySnapshot`
   与 `ConsoleRunEntry`；新增纯本地、有界 LRU Bundle 元数据解析器与独立的
   `redactLaunchArgs` 脱敏管线；在 `console_runs` 查询中支持 `scope: "all"`、
   去重合并、诚实样本计数（`counts`）与历史截断标记（`historyLimited`）。
2. **协议侧（`bundles/system-console/src/server/app.ts` 与
   `shared/model.ts`）**：
   向后兼容扩展 `console_runs` 工具入参（新增 `"all"`）及返回结构。
3. **前端侧（`bundles/system-console/src/shared/`）**：从 `ConsoleApp.tsx`
   拆出纯模型模块 `sessions-model.ts` 与 Finder 分栏组件 `SessionsView.tsx`、
   `SessionInspector.tsx`，实现双状态轴映射、本地列表筛选（与顶栏 Spotlight
   严格隔离）、单行省略启动参数与键盘展开详情，并完整保留既有日志与受控关闭能力。

---

## RQ-01：App 名称、可选内容名称与来源信息的可靠解析与降级边界

### 1. 现状核对与数据来源

- **内置 App 元数据**：`apps/cli/src/builtins.ts:21-29` 的 `BuiltinAppEntry`
  已在内存中缓存所有内置 App 的 `cid`、`name`、`uri`、`title` 与 `schemaCid`，
  由 `DaemonService`（`apps/cli/src/daemon-api.ts:965,3100`）持有
  `this.builtins.apps`。
- **本地内容块元数据**：`apps/cli/src/system-console-fs.ts:81-155` 的
  `inspectConsoleFsEntry`
  已确立纯本地浅解析模式：`store.block.get(cidV1, { signal })`
  配合 `inspectBlockMetadata` 与
  `openBundle(canonical, { resolveCid: ..., shallow: true, signal })`。
- **来源信息**：
  - 活跃 `open` 运行：`apps/cli/src/daemon-api.ts:469` 的
    `ActiveRunSession.openTarget`
    已持有
    `PreparedOpenTargetInfo & { baseCid: string }`（`apps/cli/src/daemon-client.ts:114-120`：
    `uri`、`swarmUrl`、`path`、`writable`、`initialCid`）。
  - Session 注册表：`apps/cli/src/daemon-session-registry.ts:731-732` 的
    `InternalSession` 已持有 `target: string | null` 与 `swarm: string | null`，
    且同文件 `canonicalizeSwarmTarget`（`55-74` 行）可将 `target` 规范化为
    `{ swarm, path }`。

### 2. 宿主契约扩展

1. **扩展 `ActiveRunSnapshot`（`apps/cli/src/system-console.ts:71-83`）与
   `daemon-api.ts:887-900`**：

   ```ts
   export interface ActiveRunOpenTargetSnapshot {
     readonly uri: string;
     readonly swarmUrl: string;
     readonly path: string;
     readonly writable: boolean;
     readonly initialCid: string | null;
   }

   export interface ActiveRunSnapshot {
     // ...既有字段保持不变
     readonly argv: readonly string[] | null;
     readonly openTarget: ActiveRunOpenTargetSnapshot | null;
   }
   ```

   `daemon-api.ts` 在 `listActiveRuns` 中映射 `argv: item.record.argv` 与
   `openTarget: item.openTarget ? { uri, swarmUrl, path, writable, initialCid: item.openTarget.initialCid ?? null } : null`。

2. **扩展
   `SessionReadOnlySnapshot`（`apps/cli/src/daemon-session-registry.ts:306-313, 2664-2680`）**：
   暴露 `InternalSession` 已有的只读字段：
   - `swarm: string | null`
   - `confirmedCid: string | null`
   - `pendingDraft: { readonly baseCid: string; readonly draftCid: string; readonly updatedAt: string } | null`
   - `targetBaseCid: string | null`

3. **新增纯本地有界 LRU
   Bundle 元数据解析器（`apps/cli/src/system-console-sessions.ts`）**：

   ```ts
   export interface LocalBundleMeta {
     readonly title: string | null;
     readonly description: string | null;
     readonly schemaCid: string | null;
     readonly available: boolean;
   }
   ```
   - **严禁网络请求**：仅查询 `builtins.apps` 内存表与本地
     `IpfsStore.block.get`；
     调用
     `openBundle(cid, { resolveCid: (c, opts) => store.block.get(c.toV1().toString(), opts), shallow: true, signal })`。
     绝不触发 Hub 拉取、Swarm 同步或任何被动网络 I/O。
   - **有界缓存**：LRU 上限 `256` 条（按 canonical CIDv1 索引）。
     - 命中内置 App 或成功解析（`available: true`）：因 CID 内容不可变，在当前 Daemon
       进程生命周期内常驻 LRU（被淘汰后可按需重算）。
     - 块缺失或清单损坏（`available: false`）：设置短 TTL（`60_000 ms`），
       避免列表轮询反复读盘，同时允许后续块导入本机后自动恢复可见。
   - **并发控制**：同一批次（单次 `runs` 查询）对唯一 CID 集合去重后以并发上限
     `8`
     并发解析，并透传请求 `AbortSignal`。

4. **扩展 `ConsoleRunEntry`
   识别与来源字段（`apps/cli/src/system-console.ts:85-128` 与
   `bundles/system-console/src/shared/model.ts:95-134`）**：
   - `appTitle: string | null`：从 `appCid` 解析；无法解析时为 `null`。
   - `contentTitle: string | null`：仅当存在明确 `inputCid`（`open` 运行的
     `inputCid`、
     `sdkMetadata.inputCid` 或 `mode === "open"` 的
     `session.bundleCid`）且本地解析成功时填充；
     `exec` 无内容对象时严格为 `null`，绝不从 `argv` 猜测。
   - `sourceTarget: string | null`：优先取 `openTarget.uri`，其次
     `session.target`。
   - `sourceSwarm: string | null`：取明确已知的 Swarm 别名/标签（从
     `openTarget.swarmUrl`
     匹配已注册 Swarm 别名或 `local`，其次 `session.swarm`）；未知时严格为
     `null`，
     绝不从顶栏当前浏览 Swarm 反推。
   - `sourcePath: string | null`：优先取 `openTarget.path`，其次从
     `session.target`
     解析出的路径；未知时为 `null`。

### 3. 诚实降级与同 App 多次工作区分规则（AC-02）

- `appTitle === null`：列表与详情显示
  `"应用名称未提供"`（不截断 CID 充当应用名）。
- `contentTitle === null`：不渲染虚假内容标题；`open` 且仅有 `sourcePath`
  时显示路径，
  `exec` 仅显示应用名与启动参数提示。
- 同一 App 的多次工作在列表中按以下自然顺序区分：
  1. `contentTitle`（若存在）与 `sourceSwarm / sourcePath`；
  2. 单行脱敏启动参数提示（`launchArgsText`）；
  3. 相对时间（`startedAt` / `endedAt`）；
  4. 若以上仍不足以区分，在次级辅助信息中以短 `sessionId`（或短
     `runId`）尾缀辅助辨认，
     但不将完整 CID / revision / checkpoint 放回默认主列。

---

## RQ-02：`exec` / `open` 启动参数（`argv`）的留存位置、脱敏规则与展示边界

### 1. 参数留存盘点与“无参数 vs 未记录”边界

| 记录来源                                   | 底层字段                                  | `launchArgs` 值         | `launchArgsText` 值 | UI 表达                |
| ------------------------------------------ | ----------------------------------------- | ----------------------- | ------------------- | ---------------------- |
| 活跃运行（`ActiveRunSnapshot`）            | `item.record.argv`（`daemon-api.ts:451`） | 脱敏后数组（可为 `[]`） | 格式化单行或 `""`   | 显示参数或“无启动参数” |
| 历史记录（`RunRecord`）                    | `rec.argv`（`state.ts:129`）              | 脱敏后数组（可为 `[]`） | 格式化单行或 `""`   | 显示参数或“无启动参数” |
| 仅 Session 记录（无活跃 Run 且无历史记录） | `sessions.json` 未持久化 `argv`           | `null`                  | `null`              | “启动参数未记录”       |

- **严格区分**：`launchArgs: []`（`launchArgsText: ""`）代表明确观测到无参数；
  `launchArgs: null`（`launchArgsText: null`）代表记录缺失/未留存，前端与宿主均不猜测或重构。

### 2. 宿主侧统一脱敏管线（`redactLaunchArgs`）

在 `apps/cli/src/logs.ts`（或 `system-console-sessions.ts`）复用
`redactSensitiveText`
（`apps/cli/src/logs.ts:138-162`），并新增专用函数：

```ts
export function redactLaunchArgs(
  argv: readonly string[],
  knownSecrets: readonly string[] = [],
): readonly string[];
```

规则按以下顺序执行（全部在格式化、截断、返回给前端之前完成）：

1. **分立 Flag + 值对**：若当前 token（不区分大小写）属于敏感选项集合
   `--token`、`--api-key`、`--apikey`、`--password`、`--passwd`、`--secret`、
   `--auth`、`--authorization`、`--bearer`、`--cookie`、`-p`、`--passphrase`、
   `--private-key`，则保留该 Flag，将其紧随的下一个 token（若存在且非 `--`
   结束符）
   整体替换为 `[REDACTED]`。
2. **键值赋值（`--key=value` / `KEY=VALUE`）**：匹配 `SENSITIVE_KEY_PATTERN`
   并扩展覆盖 `cookie`、`passphrase`、`auth`、`apikey`，将等号/冒号后的值替换为
   `[REDACTED]`（例如 `--token=abc` -> `--token=[REDACTED]`）。
3. **Bearer 与 URL 凭据**：
   - 将 `Bearer <token>` 替换为 `Bearer [REDACTED]`；
   - 将 URL 中的 userinfo（如 `https://user:pass@host/path` 或
     `https://token@host`）
     替换为 `https://[REDACTED]@host/path`。
4. **已知密钥字面量**：复用 `ports.knownSecrets?.()` 执行精确子串替换，与
   `redactSensitiveText` 一致；超长敏感 token（`> 2048`
   字符且含敏感关键词）替换为
   `[REDACTED_LONG_SENSITIVE_LINE]`。
5. **单行预览格式化**：`launchArgsText` 由脱敏后的 `launchArgs`
   生成（对含空白字符的
   token 加引号转义，空格连接；`launchArgs.length === 0` 时为
   `""`；`launchArgs === null`
   时为
   `null`）。前端的所有展示渠道（列表、详情、`aria-label`、复制）仅接触已脱敏数据，
   绝不在任何 HTML `title` 或可访问名称中暴露原始参数。

### 3. 单行省略与详情键盘展开约束（AC-09）

- **列表行**：参数预览使用独立单行元素 `.session-row-args`：
  ```css
  .session-row-args {
    display: block;
    min-width: 0;
    max-width: 100%;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  ```
  其所有祖先 Flex /
  Grid 容器（`.session-row-main`、`.sessions-list-pane`）必须声明
  `min-width: 0`，确保长路径、无空格超长参数及窄屏（`<= 760px`）均严格单行省略，
  不换行、不撑宽列表、不产生横向滚动条。
- **完整参数入口**：不使用 `title` 悬停作为唯一查看方式。在
  `SessionInspector.tsx` 的
  “这是什么工作”分区提供原生 `<details className="session-args-disclosure">`，
  支持键盘 `Tab` / `Enter` / `Space` 展开查看完整脱敏参数列表（内部使用
  `overflow-wrap: anywhere; word-break: break-word` 断行展示）。

---

## RQ-03：进行中、需关注与已结束记录的统一关联、去重、分组计数与分页口径

### 1. 查询契约扩展（`console_runs`）

在
`apps/cli/src/system-console.ts:1886-1975`、`bundles/system-console/src/server/app.ts:43-49`
与 `bundles/system-console/src/shared/model.ts:136-142` 中扩展 `runs` 查询：

- **入参 `scope`**：`"all" | "active" | "attention" | "history"`。
  - 前端 UI 默认请求 `scope: "all"`（一次获取统一视角与样本计数）；
  - 保留 `"active" | "attention" | "history"` 与缺省值 `"active"`，对既有 MCP
    调用方完全向后兼容。
- **返回结构 `RunsResponse`**：
  ```ts
  export interface RunsSampleCounts {
    readonly all: number;
    readonly active: number;
    readonly attention: number;
    readonly history: number;
    readonly scope: "loaded-sample";
  }

  export interface RunsResponse {
    readonly snapshotVersion: number;
    readonly sampledAt: string;
    readonly scope: "all" | "active" | "attention" | "history";
    readonly items: readonly RunEntry[];
    readonly nextCursor: string | null;
    readonly counts: RunsSampleCounts;
    readonly historyLimited: boolean;
    readonly coverage?: {
      readonly daemonManaged: boolean;
      readonly cliRegistered: boolean;
      readonly unregisteredOsProcesses: boolean;
    };
  }
  ```

### 2. 关联与去重不变量（AC-01）

在 `SystemConsoleHost.buildCombinedRuns` 中严格执行以下合并规则：

1. **活跃运行与 Session 按 `runId` 合并**：以 `ActiveRunSnapshot`
   为主记录（`key: "run:<runId>"`），
   关联 `sessionByRunId.get(run.id)` 的状态、草稿、检查点与来源信息。
2. **仅 Session 记录补充**：遍历 `listSessions()`，跳过 `runId`
   已出现在活跃运行中的条目，
   以及 `status === "finished"` 且已落盘历史的条目；其余（如重启恢复的
   `disconnected` / `crashed` / `interrupted` 或无 `runId` 的 Session）以
   `key: "session:<sessionId>"` 加入。
3. **终态历史覆盖 `finalizing`**：加载历史分页
   `listHistoryRuns(limit, beforeId)` 时，
   若 `rec.id` 与活跃列表中 `phase === "finalizing"` 的条目重复，移除该
   `finalizing`
   活跃条目，仅保留终态历史记录（`key: "history:<runId>"`），杜绝同一工作出现双行。
4. **分组与重叠语义**：
   - `isAttentionEntry(entry)`：`entry.sessionStatus` 为
     `"crashed" | "interrupted" | "disconnected"`，
     或终态 `entry.phase === "failed"`。
   - `active`：所有非终态且非 `attention` 的进行中条目（`starting` / `active` /
     `detached` / `closing` / `prepared` / `running` / `finalizing`）。
   - `attention`：满足 `isAttentionEntry(entry)`
     的条目（含异常中断的活跃/遗留 Session 与失败的历史记录）。
   - `history`：来自本地历史表的终态记录（`succeeded` / `failed` /
     `cancelled`）。
   - `all`：`active ∪ attention ∪ history` 按 `key`
     去重后的统一集合。由于失败历史同时属于
     `attention` 与 `history`，`counts.all` 可能小于
     `counts.active + counts.attention + counts.history`，
     这是预期行为且在 UI 计数提示中不暗示互斥求和。

### 3. 排序、时间缺失处理与诚实计数（AC-06）

- **排序规则**：
  - 非终态条目（`active` 与非终态 `attention`）：按 `startedAt` 降序排列。
  - 终态历史条目（`history`）：按 `endedAt ?? startedAt` 降序排列。
  - `scope: "all"`：非终态条目置顶（按 `startedAt`
    降序），其后为终态历史条目（按
    `endedAt ?? startedAt` 降序），便于用户先看到当前工作再追溯近期历史。
  - **缺失时间处理**：`Date.parse(ts)`
    非有限值时一律排在对应分区末尾，绝不将缺失时间虚构为 `Date.now()`。
- **分页与历史覆盖受限**：
  - `scope: "all"` 的 `nextCursor` 透传历史表的 `beforeId` 游标（scope 标记为
    `runs:all`）；
    前端点击“加载更多历史”时追加下一页历史条目并按 `key`
    去重，同时更新本地已载入样本计数。
  - `historyLimited` 在以下任一条件为 `true`：`nextCursor !== null`
    或单次历史查询触及 `limit` 上限。
  - UI 所有数量标签明确标注口径（如“已载入样本 · 历史仅显示最近 N 条”），当
    `historyLimited === true`
    时在列表底部给出明确覆盖提示与“加载更多历史”按钮，绝不声称显示了全量历史。

---

## RQ-04：双状态轴与 Save / Close / 本机草稿 / 写回 / 发布语义的真实字段映射

### 1. 宿主侧真实字段补充

在 `ConsoleRunEntry`（`apps/cli/src/system-console.ts` 与
`bundles/system-console/src/shared/model.ts`）中新增：

```ts
readonly confirmedCid: string | null;
readonly lastSavedRevision: number | null;
readonly hasPendingDraft: boolean;
readonly pendingDraft: {
  readonly baseCid: string;
  readonly draftCid: string;
  readonly updatedAt: string;
} | null;
readonly published: {
  readonly target: string;
  readonly cid: string;
} | null;
```

数据来源严格绑定真实观测：

- `confirmedCid`：`linked?.confirmedCid ?? sdk?.confirmedCid ?? null`；
- `lastSavedRevision`：`sdk?.lastSavedRevision ?? null`；
- `pendingDraft`：`linked?.pendingDraft ?? null`，`hasPendingDraft: Boolean(linked?.pendingDraft)`；
- `published`：`linked?.published ?? null`。

### 2. 纯函数双状态轴映射（`bundles/system-console/src/shared/sessions-model.ts`）

#### 轴 1：`deriveRuntimeStatus(entry)`（运行状态）

| 观测条件                                                                                               | `kind`             | 中文标签         | 语义说明（`sublabel`）                     | `tone`    |
| ------------------------------------------------------------------------------------------------------ | ------------------ | ---------------- | ------------------------------------------ | --------- |
| `sessionStatus === "closing"` 或 `phase === "finalizing"`                                              | `closing`          | 关闭中           | 正在执行关闭或收尾                         | `info`    |
| `sessionStatus === "disconnected"`                                                                     | `disconnected`     | 连接中断         | 控制通道断开，不直接代表进程已退出         | `warning` |
| `sessionStatus === "crashed"` 或 `phase === "failed"`                                                  | `failed`           | 失败 / 崩溃      | 结合 `sessionReason.code` / `error` 说明   | `danger`  |
| `sessionStatus === "interrupted"` 或 `phase === "cancelled"`                                           | `interrupted`      | 被中断           | 用户取消、外部中断或守护进程重启导致中断   | `warning` |
| `sessionStatus === "detached"`                                                                         | `detached`         | 无人附着         | 仍在运行，当前无视口附着（不等于已结束）   | `info`    |
| `sessionStatus === "active"` 或 `sessionStatus === "starting"` 或 `phase === "running"` / `"prepared"` | `running`          | 运行中           | 进程/会话活跃                              | `success` |
| `phase === "succeeded"` 或 `sessionStatus === "finished"`                                              | `completed`        | 正常结束         | 若 `historyEnabled === false` 注明未记历史 | `neutral` |
| `phase === "session-only"` 且 `processAlive === false`                                                 | `ended-no-history` | 已结束（无历史） | 进程已退出但未匹配到历史记录               | `neutral` |
| 其他无法确认组合                                                                                       | `unknown`          | 状态未知         | 宿主观测信息不足                           | `neutral` |

#### 轴 2：`deriveSaveOutputStatus(entry)`（保存 / 成果状态）

严格遵守 `AC-03` 与 `AC-04` 的诚实不变量：

| 观测条件（按优先级）                                                                       | `kind`                | 中文标签             | 严格语义边界                                                            |
| ------------------------------------------------------------------------------------------ | --------------------- | -------------------- | ----------------------------------------------------------------------- |
| `dirty === true`                                                                           | `dirty`               | 有未保存修改         | 内存存在未确认更改（若同时有 `confirmedCid`，副文案说明上次确认保存）   |
| `hasPendingDraft && (outputCid                                                             |                       | confirmedCid)`       | `confirmed-with-draft`                                                  | 已确认保存 · 含本机草稿 | 明确区分已确认成果与本机 Hot Exit 草稿，不承诺可自动恢复 |
| `hasPendingDraft && !outputCid && !confirmedCid`                                           | `draft-only`          | 仅有本机恢复草稿     | 尚无已确认输出；草稿仅存本机                                            |
| `outputCid !== null && (phase === "succeeded" \|\| sessionStatus === "finished")`          | `confirmed-local`     | 已确认输出（本机）   | 若 `changedFromInput === false` 注明“与原输入一致”；不暗示已写回/已发布 |
| `confirmedCid !== null \|\| lastSavedRevision !== null`                                    | `confirmed-local`     | 已有确认保存（本机） | 即使本次崩溃/中断，也单独标明此前曾确认保存，不冒充本次正常结束输出     |
| `(phase === "succeeded" \|\| sessionStatus === "finished") && !outputCid && !confirmedCid` | `no-confirmed-output` | 无确认输出           | 正常结束但不代表产出了新成果                                            |
| `dirty === false && !confirmedCid && lastSavedRevision === null && !outputCid`             | `never-saved`         | 暂无未保存修改       | **绝不显示“已保存”**；仅表达当前无内存脏标记                            |
| `dirty === null && !confirmedCid && !outputCid && !hasPendingDraft`                        | `unknown`             | 保存状态未知         | **绝不推断为“已保存”**                                                  |

- **写回与发布事实边界**：
  - **独立发布**：仅当 `entry.published !== null`
    时在详情“留下了什么”中展示“已独立发布到 `<target>`（`<cid>`）”，绝不因存在
    `outputCid` 而标记“已发布”。
  - **源路径写回**：`openTarget.writable`
    仅表示打开时目标可写，不代表已经写回；仅当存在明确写回证据或 `published`
    记录时才陈述写回事实，否则明确表述为“本机已确认保存/输出，未自动推断源路径已写回”。

---

## RQ-05：成果（`outputCid` / `candidateOutputCid`）辨认、引用复制与保留状态表达

### 1. 成果元数据本地解析

在宿主构建 `ConsoleRunEntry` 时，复用 `RQ-01` 的纯本地 LRU
Bundle 解析器补充以下字段：

- `outputTitle: string | null`、`outputSchemaCid: string | null`、`outputAvailable: boolean | null`（仅当
  `outputCid !== null` 时解析，否则三者均为 `null`）；
- `candidateOutputTitle: string | null`、`candidateOutputAvailable: boolean | null`（仅当
  `candidateOutputCid !== null` 时解析，否则均为 `null`）。

### 2. 详情展示与复制反馈（AC-04, AC-05）

在 `SessionInspector.tsx` 的“留下了什么”分区中按事实分层呈现：

1. **已确认成果（`outputCid`）**：
   - 显示成果标题（`outputTitle ?? "未提供成果名称"`）、类型/Schema 提示（`outputSchemaCid`
     折叠或次级展示）与准确引用 `ipfs://<outputCid>`。
   - 若 `outputAvailable === false`：以醒目提示标明
     **“记录存在，但本机内容块当前不可取”**，不假装内容可打开或永久存在。
   - 复用 `bundles/system-console/src/shared/CopyContentLinkAction.tsx`（传入
     `cid={entry.outputCid}` 与
     `unavailable={entry.outputAvailable === false}`），保证剪贴板成功、失败降级只读输入框全选以及内容不可用提示的一致性。
2. **候选输出（`candidateOutputCid`，当存在且与 `outputCid` 不同时）**：
   - 明确标注为 **“候选输出（尚未作为最终成果确认）”**，展示
     `candidateOutputTitle` 与 `candidateOutputAvailable`，并允许通过
     `CopyContentLinkAction` 复制其
     `ipfs://<candidateOutputCid>`（附候选警示）。
3. **本机恢复草稿（`pendingDraft`）**：
   - 独立子块展示 `updatedAt`、`draftCid` 与
     `baseCid`，明确说明“仅存在本机恢复草稿，本轮不提供恢复/继续编辑操作”。
4. **本地保留状态（`retentionState`）与跨设备说明**：
   - 将 `active-execution` / `retained` / `releasing` / `pending` / `none` /
     `unknown`
     映射为易懂中文说明，并附固定边界提示：“复制 CID 引用仅提供内容地址，不保证其他设备可获取或本机永久保留”。

---

## RQ-06：Sessions 本地查找范围、与顶栏 Spotlight 隔离及多视口适配

### 1. 前端组件拆分架构

将原本堆叠在 `bundles/system-console/src/shared/ConsoleApp.tsx`（`557-820`
行）中的
Runs 表格与抽屉拆分为三个高内聚模块，保持 `ConsoleApp.tsx` 简洁清晰：

- `bundles/system-console/src/shared/sessions-model.ts`：纯函数模块，包含
  `deriveRuntimeStatus`、`deriveSaveOutputStatus`、`formatSessionDuration`、
  `matchesSessionLocalFilter`、`getSessionPrimaryTitle`、`getSessionDisambiguator`。
- `bundles/system-console/src/shared/SessionsView.tsx`：Sessions 主视图，负责：
  - 页面抬头与“本机全部空间”范围胶囊（明确不受顶栏浏览 Swarm 影响）；
  - 视角切换（`全部 / 进行中 / 需关注 / 已结束`）及诚实样本计数；
  - 本地查找输入框（与顶栏 Spotlight 视觉与文案双隔离）；
  - 工作列表（`.sessions-list-pane`）及加载、空态、无匹配、错误、过期与历史受限提示；
  - 选中态维护与右侧/单栏 `SessionInspector` 联动。
- `bundles/system-console/src/shared/SessionInspector.tsx`：右侧详情面板，按用户五个问题组织：
  1. **这是什么工作**（App 名、可选内容名、来源 Swarm
     / 路径、键盘可展开的脱敏启动参数 `<details>`）；
  2. **现在怎样**（运行状态、保存/未保存提示、可确认失败原因、观测来源与观测时间）；
  3. **留下了什么**（已确认成果、候选输出、本机草稿、独立发布、保留状态与
     `CopyContentLinkAction`）；
  4. **什么时候发生**（准确起止时间、本地时区、已知时长；未知结束时间绝不计算虚假时长）；
  5. **需要排障时**（Logs 按钮、受控关闭操作按钮、按需展开的 `<details>`
     技术详情：完整 `runId` / `sessionId` / `appCid` / `inputCid` / `outputCid`
     / `revision` / `checkpoints` / `pid` / `processAlive`）。

### 2. 本地查找与顶栏 Swarm Spotlight 隔离（AC-01, AC-06）

- **顶栏 Spotlight**（`TopBar.tsx` /
  `SpotlightSearchModal.tsx`）：保持原有当前浏览
  Swarm 全空间内容搜索（`console_fs_search`），文案与快捷键不变。
- **Sessions 内查找框**：位于 `SessionsView.tsx` 列表工具栏内，占位符与
  `aria-label`
  明确标注
  **“仅筛选已载入的本机 Sessions（全部空间）”**，前端内存过滤覆盖以下字段：
  `appTitle`、`contentTitle`、`sourceSwarm`、`sourcePath`、`sourceTarget`、
  `launchArgsText`、`runId`、`sessionId`。
- 当存在本地筛选词且命中为 0 时，显示“当前已载入样本中无匹配项”（区分于全局无记录），
  并在 `historyLimited === true`
  时提示“仅在已载入样本内查找，可加载更多历史后继续查找”。
- 切换顶栏 Swarm 仅影响 `Files` 视图，**绝不触发**
  Sessions 列表过滤或隐藏其他空间工作。

### 3. Finder 分栏与双入口多视口适配（AC-07, AC-09）

在 `bundles/system-console/src/web/style.css` 中沿用 `FileExplorerView.tsx`
（`.explorer-body` / `.explorer-list-pane` / `.inspector-panel`，`874-1055`
行）的设计语言
与断点（`@media (max-width: 760px)`，`1625-1665` 行）：

- **宽屏（`> 760px`）**：`.sessions-body` 采用两栏 Grid/Flex 布局
  （`.sessions-list-pane` +
  `.sessions-inspector-panel`），内容区内部滚动，所有子容器设置
  `min-width: 0` 与 `overflow-x: hidden`。
- **窄屏 / MCP Apps 紧凑视口（`<= 760px`）**：`.sessions-body` 切换为单栏呈现；
  选中列表项后展示详情面板并提供明确的“返回列表”按钮，返回时保留原选中项焦点与滚动位置，
  保证 Web 与 MCP Apps 双入口零横向滚动。
- **键盘导航**：列表项使用语义化 `<button>` / `aria-selected` / `aria-current`，
  支持 `Tab` 顺畅穿越视角切换、本地查找框、列表行、详情 `<details>` 与操作按钮。

---

## RQ-07：既有日志、受控关闭与最小权限边界的兼容保护及测试覆盖策略

### 1. 既有能力与安全边界兼容保护（AC-07, AC-08）

- **日志查看器**：完整保留 `console_log`（`stdout` / `stderr`、`offsetBytes` /
  `limitBytes`
  分页、`readRedactedLogPage` 宿主脱敏）与既有日志弹窗交互，从
  `SessionInspector.tsx`
  的“需要排障时”触发。
- **受控关闭流程**：完整保留 `console_close_preview` -> 确认弹窗（展示
  `sessionId`、
  `runId`、`revision`、`dirty`、`controlVersion`、警告与过期时间）->
  `console_close_commit`
  （强制携带 `expectedControlVersion` 与 `confirmed: true`）->
  `console_close_status` 轮询；
  保留 `isSelf` 防自关保护与 `allowedCloseActions` 宿主裁决。
- **最小权限与非目标红线**：
  - `SystemConsoleHost.assertAuthorized`（`apps/cli/src/system-console.ts:1100-1155`）
    继续强制精确内置 Console CID 校验与 `generation` / `isRunActive` 校验；
  - `query("session")` 继续强制 `mcpUrl: null` 与
    `isSafeLoopbackUrl(session.webUrl)`，
    不暴露任何 Daemon 凭据或内部传输地址；
  - **不添加**任何假可用的“继续工作”“在此打开 App”或嵌入 View 按钮，**不新增**强杀、
    删除历史、删除输出或发布按钮。

### 2. 自动化测试覆盖策略

| 层级             | 目标文件（现有或新增聚焦测试）                                                              | 核心验证点                                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 宿主脱敏与解析   | `apps/cli/test/system-console.test.ts`（及新增 `system-console-sessions.test.ts`）          | `redactLaunchArgs` 全模式（分立 Flag、`--k=v`、`Bearer`、URL userinfo、`knownSecrets`、超长行）；纯本地 LRU 解析器（命中内置、命中本地块、缺块降级、绝不触发网络、`available: false` TTL）                   |
| 宿主查询与去重   | `apps/cli/test/system-console.test.ts`                                                      | `scope: "all"` 及旧 scope 兼容性；`runId` 合并与 `finalizing` 覆盖去重；`counts.scope === "loaded-sample"` 与 `historyLimited`；缺失时间戳排序不虚构当前时间；`SessionReadOnlySnapshot` 新字段透出           |
| 前端纯状态模型   | `bundles/system-console/test/sessions-model.test.ts`                                        | `deriveRuntimeStatus` / `deriveSaveOutputStatus` 真值表（重点验证 `dirty: null`、`dirty: false` 未保存、`published`、`pendingDraft`、`outputAvailable: false`、`changedFromInput: false`）                   |
| 前端组件与双入口 | `bundles/system-console/test/sessions-view.test.tsx`（及既有 `ConsoleApp` / `app.test.ts`） | 列表识别与降级、单行参数样式与 `<details>` 键盘展开、本地查找与 TopBar Swarm 切换隔离、`CopyContentLinkAction` 失败降级、日志分页与受控关闭确认流无回归、无假继续/嵌入按钮、MCP `console_runs` schema 兼容性 |

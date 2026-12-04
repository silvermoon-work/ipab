# 技术规格：按 Idea 粒度动态调整 Checkpoint 接受策略（核心设计）

## 1. 总览与文档分工

本技术规格面向 Silvermoon Idea `202612031120fc2f`（alias
`per-idea-checkpoint-acceptance`），在严格满足 `requirements/Spec.md`
中全部需求、兼容性边界、产品裁决（D1／D2／D3）及项目配置快照基线的前提下，给出完整可落地的协议、数据模型、归约状态机与诊断输出设计。

依据 `research-scope/Spec.md` 中用户确认的关注范围，技术规格拆分为两篇文档：

- **本文（`Spec.md`，核心设计）**：定义新增事件契约，并重点回应用户关注的
  **Q4（逐事件时序归约 D2）**、**Q5（项目配置快照基线与三级优先级）** 与
  **Q7（可观察状态与失败诊断输出）**。
- **补充设计（`Supplemental.md`）**：逐项回应
  **Q1、Q2（D1 旧 Idea 兼容启用协议）、Q3、Q6、Q8、Q9、Q10（D3 部署委托边界）、Q11、Q12**
  的深入代码调研结论与完整技术方案。

### 核心设计不变量

1. **单一真相源**：`@silvermoon-work/silvermoon-core` 提供唯一一套 Schema
   校验、逐事件归约与诊断构造实现；`check-idea`、`check-commit` 与
   `silvermoon` CLI 全部复用该实现，禁止各自维护分叉解释。
2. **历史与身份不可变**：既有 `events.jsonl` 的首行 `created`（含
   `eventSchemaCid`）与全部历史 UTF-8 字节前缀永不改写；旧 Schema CID
   （`bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`）对应的
   Schema 内容永不重定义。
3. **逐事件时序判定（D2）**：每个 `accept` 的授权资格在归约至该 `accept`
   事件位置时，按**此刻**该阶段的有效模式判定并固化；日志后续的
   `setCheckpointAcceptance` 既不撤销既有有效接受，也不复活既有权限不足的
   `delegate` 接受。
4. **快照基线语义**：重放时以所检查快照的 `.silvermoon/config.yaml`
   中 `checkpointAcceptance` 作为各阶段继承基线（未配置则 `test-spec`、
   `implementation` 为 `delegated`，其余 5 阶段为
   `consensus`），不虚构历史配置版本。

---

## 2. 事件契约与规范编码

### 2.1 新增策略事件：`setCheckpointAcceptance`

沿用现有配置覆盖事件 `setAlias`、`setLanguage` 的命名风格与 `submit` / `accept`
的阶段字段名 `object`，引入新事件 `setCheckpointAcceptance`：

- **TypeScript 类型**：

```ts
export type SetCheckpointAcceptanceEvent = {
  readonly at: string;
  readonly type: "setCheckpointAcceptance";
  readonly object: StageId;
  readonly mode: AcceptanceMode | null;
};
```

- **JSON Schema（Draft 2020-12，`eventSchemaV2.anyOf` 分支之一）**：

```json
{
  "additionalProperties": false,
  "properties": {
    "at": { "format": "date-time", "type": "string" },
    "mode": {
      "anyOf": [
        { "type": "null" },
        { "const": "consensus", "type": "string" },
        { "const": "delegated", "type": "string" }
      ]
    },
    "object": {
      "anyOf": [
        { "const": "requirements", "type": "string" },
        { "const": "research-scope", "type": "string" },
        { "const": "technical-spec", "type": "string" },
        { "const": "test-scope", "type": "string" },
        { "const": "test-spec", "type": "string" },
        { "const": "implementation", "type": "string" },
        { "const": "deployment", "type": "string" }
      ]
    },
    "type": { "const": "setCheckpointAcceptance", "type": "string" }
  },
  "required": ["at", "mode", "object", "type"],
  "type": "object"
}
```

- **规范编码与约束**：
  - 必须满足 RFC 8785 canonical JCS UTF-8 编码、单行、LF `\n` 结尾、无 BOM，且
    `additionalProperties: false`（不得携带 `id`、`version` 或任意未知字段）。
  - `at` 必须满足 `timestamp(at)`（严格 `YYYY-MM-DDTHH:mm:ss.sssZ`，与
    `new Date(at).toISOString() === at` 一致）。
  - UTF-16 字典序键序固定为：`at` → `mode` → `object` → `type`。
  - `mode: null`
    仅表示清除该阶段的 Idea 级覆盖，使该事件之后的判定回退继承所检查快照的项目配置或内置默认；`null`
    本身不是接受模式。

- **Canonical JCS 单行示例**：

```jsonl
{"at":"2026-12-04T09:00:00.000Z","mode":"delegated","object":"technical-spec","type":"setCheckpointAcceptance"}
{"at":"2026-12-04T09:05:00.000Z","mode":"consensus","object":"test-spec","type":"setCheckpointAcceptance"}
{"at":"2026-12-04T09:10:00.000Z","mode":null,"object":"technical-spec","type":"setCheckpointAcceptance"}
```

### 2.2 协议升级事件摘要：`upgradeEventSchema`（详见 `Supplemental.md` Q1–Q2）

为使既有 v1 Schema Idea（首行 `created.eventSchemaCid` 固定为
`bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`）在不改写历史前缀、不重定义旧 CID 内容的前提下启用
`setCheckpointAcceptance`，协议引入显式单向升级记录
`upgradeEventSchema`：

```jsonl
{
  "at": "2026-12-04T08:55:00.000Z",
  "eventSchemaCid": "<V2_SCHEMA_CID>",
  "fromEventSchemaCid": "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4",
  "type": "upgradeEventSchema"
}
```

- 新建 Idea 首行直接声明 `eventSchemaCid: "<V2_SCHEMA_CID>"`，无需升级记录。
- 旧 v1 Idea 若未显式追加合法的 `upgradeEventSchema`，直接追加
  `setCheckpointAcceptance` 将被解析器明确拒绝。完整论证与校验规则见
  `Supplemental.md` 第 1–2 节。
- **离线可解引用保证**：`silvermoon` CLI 在构建时从
  `@silvermoon-work/silvermoon-core`
  的有序受信任 Schema 清单打包全部受信任版本的 Event
  Schema（`v1`、`v2`，后续按版本有序扩展），并在初始化／执行时按版本顺序幂等写入本机
  IPAB Store（含防 GC 保留）并绑定至本地 Swarm 路径
  `.silvermoon/schemas/events/v1`、`.silvermoon/schemas/events/v2` 与
  `.silvermoon/schemas/events/current`。因此 `events.jsonl` 中的整条
  `created.eventSchemaCid` → `upgradeEventSchema.eventSchemaCid`
  链均可在离线环境下直接通过
  `silvermoon inspect <eventSchemaCid>` 从本机 IPAB 解引用读取完整 JSON
  Schema（详见
  `Supplemental.md` 第 1.3 节与第 6.3 节）。

---

## 3. 逐事件时序归约状态机（回应 Q4 / D2）

### 3.1 现有实现剖析与缺陷定位

当前 `silvermoon/core/src/flat.ts` 将事件解析与状态归约划分为四个函数：

1. `parseFlatEvents(source, id)`：解析 JSONL、校验 `created` 与单一
   `eventSchemaCid`，随后调用 `flatHistory(events)`
   做结构校验（此时**不持有**项目配置 `policy`）。
2. `flatHistory(events)`：按日志顺序追踪 `latest: Map<StageId, Request>` 与
   `abandoned`，校验 `abandon`/`resume`、`submit` 幂等性与 `predecessor`
   链、以及 `accept` 与最新 `submit` 的元组匹配。在 `flatHistory`
   中，前置有效判定
   `valid(request)` 仅检查 `request.accepted.length > 0`（不检查 `authority`
   或策略）。
3. `acceptanceModes(policy)`：根据项目配置生成静态的
   `Record<StageId, AcceptanceMode>`。
4. `reduceFlat(current, options)`：调用 `flatHistory(current.events)` 与
   `acceptanceModes(options.policy)`，再按 `STAGE_IDS` 顺序检查每阶段，并在
   `request.accepted` 中用**最终静态** `modes[id]` 筛选
   `candidate.authority === "user" || modes[id] === "delegated"`。

**该静态筛选模型与 D2 存在根本冲突**：

- 它假设整个日志期间每个阶段只有唯一不变的接受模式，导致策略调整会追溯影响历史
  `accept`（收紧会撤销历史上在 `delegated` 下已有效的 `delegate`
  接受；放宽会复活历史上在 `consensus` 下权限不足的 `delegate` 接受）。
- 它无法记录或解释某一历史 `accept` 发生当刻的有效模式与来源。

### 3.2 目标职责划分与调用方影响

改造后保持两层清晰分离，同时兼容所有既有调用方：

| 函数                                        | 职责                                                                                                                                                                                                                        | 调用方及影响                                                                                          |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `parseFlatEvents(source, id)`               | 字节/容量/JCS/多版本可信 Schema 校验 + 显式升级转换校验 + 调用 `flatHistory(events)` 做不依赖项目配置的纯结构校验。                                                                                                         | `flatIdea`（被 `repository.ts`、`check-commit`、`check-idea` 共享）；函数签名保持不变。               |
| `flatHistory(events)`                       | 纯结构历史校验与构造：`abandon`/`resume` 状态机、`submit` 幂等性、`predecessor` 链、`accept` 元组匹配。不依赖 `policy`。                                                                                                    | `parseFlatEvents`、`flatFacts` 与单元测试；签名与既有结构校验语义完全兼容。                           |
| `acceptanceModes(policy)`                   | 计算项目配置叠加内置默认后的基线 `Record<StageId, AcceptanceMode>`（保留既有导出，避免破坏外部引用与单测）。                                                                                                                | `evaluateFlatHistory` 内部基线计算及既有单测；行为向后兼容。                                          |
| `evaluateFlatHistory(events, policy)`（新） | **策略感知逐事件归约**：以 `policy` 为基线，按日志行序遍历事件，维护 `ideaOverrides`，在每条 `accept` 发生位置固化 `authorized`、当刻模式与来源。                                                                           | 供 `reduceFlat` 内部调用（亦从 `core` 导出以便聚焦单测直接验证逐事件语义）。                          |
| `reduceFlat(current, options)`              | 调用 `flatFacts` + `evaluateFlatHistory(current.events, options.policy)`，按 7 阶段顺序校验目录 revision/upstream/predecessor、已固化接受资格与 `primary` 同步，生成含 `acceptanceSources` 与 `diagnostic` 的 `FlatState`。 | `observedIdeaState`（`repository.ts`）、`check-idea`、`core` 单测；入参签名不变，返回值向后兼容扩展。 |

### 3.3 逐事件归约状态机精确定义

```ts
export type AcceptanceSource = "idea" | "project" | "default";

export interface ResolvedAcceptance {
  readonly mode: AcceptanceMode;
  readonly source: AcceptanceSource;
}

export interface EvaluatedAccept {
  readonly event: Extract<FlatEvent, { type: "accept" }>;
  readonly effectiveModeAtAccept: AcceptanceMode;
  readonly effectiveSourceAtAccept: AcceptanceSource;
  readonly authorized: boolean;
}

export interface EvaluatedRequest {
  readonly event: Extract<FlatEvent, { type: "submit" }>;
  readonly predecessor?: EvaluatedRequest;
  readonly acceptances: EvaluatedAccept[];
}

export interface EvaluatedFlatHistory {
  readonly latest: ReadonlyMap<StageId, EvaluatedRequest>;
  readonly abandoned: boolean;
  readonly ideaOverrides: ReadonlyMap<StageId, AcceptanceMode>;
  readonly acceptanceModes: Record<StageId, AcceptanceMode>;
  readonly acceptanceSources: Record<StageId, AcceptanceSource>;
}
```

**优先级求值辅助函数**：

```ts
export function defaultAcceptanceMode(id: StageId): AcceptanceMode {
  return id === "test-spec" || id === "implementation"
    ? "delegated"
    : "consensus";
}

export function resolveStageAcceptance(
  id: StageId,
  ideaOverride: AcceptanceMode | undefined,
  projectPolicy: AcceptancePolicy = {},
): ResolvedAcceptance {
  if (ideaOverride !== undefined) {
    return { mode: ideaOverride, source: "idea" };
  }
  const projectMode = projectPolicy[id];
  if (projectMode !== undefined) {
    return { mode: projectMode, source: "project" };
  }
  return { mode: defaultAcceptanceMode(id), source: "default" };
}
```

**逐事件归约算法（`evaluateFlatHistory`）**：

```ts
export function evaluateFlatHistory(
  events: readonly FlatEvent[],
  projectPolicy: AcceptancePolicy = {},
): EvaluatedFlatHistory {
  // 先确保结构合法（若外部直接调用 evaluateFlatHistory 也能保证不变量）
  flatHistory(events);

  const latest = new Map<StageId, EvaluatedRequest>();
  const ideaOverrides = new Map<StageId, AcceptanceMode>();
  let abandoned = false;

  for (const event of events) {
    // 严格按日志追加行序遍历，绝不按 event.at 排序
    if (event.type === "abandon") {
      abandoned = true;
      continue;
    }
    if (event.type === "resume") {
      abandoned = false;
      continue;
    }

    if (event.type === "setCheckpointAcceptance") {
      if (event.mode === null) {
        ideaOverrides.delete(event.object);
      } else {
        ideaOverrides.set(event.object, event.mode);
      }
      // 关键不变量：仅影响后续事件，不重算、不撤销、不复活任何已有 EvaluatedAccept
      continue;
    }

    if (event.type === "submit") {
      const parent = STAGE_IDS[STAGE_IDS.indexOf(event.object) - 1];
      const previous = parent ? latest.get(parent) : undefined;
      const request = latest.get(event.object);
      if (
        request &&
        sameTuple(request.event, event) &&
        request.predecessor === previous
      ) {
        // 同元组且同前置的重复 submit 幂等，保留已有 acceptances
        continue;
      }
      latest.set(event.object, {
        event,
        acceptances: [],
        ...(previous ? { predecessor: previous } : {}),
      });
      continue;
    }

    if (event.type === "accept") {
      const request = latest.get(event.object)!; // flatHistory 已保证存在且匹配
      const resolved = resolveStageAcceptance(
        event.object,
        ideaOverrides.get(event.object),
        projectPolicy,
      );
      const authorized =
        event.authority === "user" || resolved.mode === "delegated";
      request.acceptances.push({
        event,
        effectiveModeAtAccept: resolved.mode,
        effectiveSourceAtAccept: resolved.source,
        authorized,
      });
    }
    // created / setAlias / setLanguage / upgradeEventSchema 不改变策略或请求链
  }

  // 循环结束后，计算各阶段“当前后续操作”的有效模式与来源
  const modes = {} as Record<StageId, AcceptanceMode>;
  const sources = {} as Record<StageId, AcceptanceSource>;
  for (const id of STAGE_IDS) {
    const resolved = resolveStageAcceptance(
      id,
      ideaOverrides.get(id),
      projectPolicy,
    );
    modes[id] = resolved.mode;
    sources[id] = resolved.source;
  }

  return {
    latest,
    abandoned,
    ideaOverrides,
    acceptanceModes: modes,
    acceptanceSources: sources,
  };
}
```

**阶段推进判定（`reduceFlat` 核心循环）**：

```ts
for (const id of STAGE_IDS) {
  const request = evaluated.latest.get(id);
  const parent = STAGE_IDS[STAGE_IDS.indexOf(id) - 1];
  const upstream = parent ? current.revisions[parent] : null;
  const parentRequest = parent ? evaluated.latest.get(parent) : undefined;

  // 1. 独立检查当前目录真实 tree、直接前置真实 tree 与前置提交链
  if (
    !request ||
    request.event.revision !== current.revisions[id] ||
    request.event.upstream !== upstream ||
    (parent && request.predecessor !== parentRequest)
  ) {
    return {
      ...state,
      level: id,
      step: "submit",
      diagnostic: buildSubmitDiagnostic(
        request,
        current.revisions[id],
        upstream,
        parentRequest,
      ),
    };
  }
  submitted[id] = request.event;

  // 2. 仅取已固化 authorized === true 的最新接受记录，绝不用最终 acceptanceModes 重筛
  let winning: EvaluatedAccept | undefined;
  for (let i = request.acceptances.length - 1; i >= 0; i -= 1) {
    const candidate = request.acceptances[i];
    if (candidate?.authorized) {
      winning = candidate;
      break;
    }
  }
  if (!winning) {
    return {
      ...state,
      level: id,
      step: "accept",
      diagnostic: buildAcceptDiagnostic(
        request.acceptances,
        evaluated.acceptanceModes[id],
        evaluated.acceptanceSources[id],
      ),
    };
  }
  accepted[id] = winning.event;

  // 3. 检查当前目录、提交与获准接受均已同步到 primary
  const primary = options.primary;
  const syncDiag = checkSynchronization(
    primary,
    id,
    current.revisions[id],
    request.event,
    winning.event,
  );
  if (syncDiag) {
    return {
      ...state,
      level: id,
      step: "synchronization",
      diagnostic: syncDiag,
    };
  }
}
return { ...state, level: "completed" };
```

### 3.4 关键场景正确性证明

| 场景                                               | 事件序列（假设默认基线 `consensus`）                                                                           | 逐事件归约轨迹与最终结果                                                                                                                                                                                                                                                           | 是否满足 D2 |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------: |
| **场景 A（先放宽后收紧，保留旧接受）**             | `set(S, "delegated")` → `submit(S, r1)` → `accept(S, r1, "delegate")` → `set(S, "consensus")`                  | `accept` 时 `mode = "delegated"`（`source = "idea"`）→ `authorized = true`；后续 `set("consensus")` 仅更新 `ideaOverrides`。最终 `accepted[S]` 保留该 `delegate` 接受，`acceptanceModes[S] = "consensus"`（`source = "idea"`），后续新提交须 `user` 接受。                         |     是      |
| **场景 B（先拒绝后放宽，不复活旧接受）**           | `submit(S, r1)` → `accept(S, r1, "delegate")` → `set(S, "delegated")`                                          | `accept` 时 `mode = "consensus"`（`source = "default"`）→ `authorized = false`；后续 `set("delegated")` 不改写既有 `authorized`。最终卡在 `step: "accept"`，`diagnostic.kind = "accept-insufficient-authority"`，`acceptanceModes[S] = "delegated"`；须真实评审后追加新 `accept`。 |     是      |
| **收紧再放宽／重复设置同值／清除覆盖**             | `set(S, "delegated")` → `submit(S, r1)` → `accept(S, r1, "delegate")` → `set(S, "consensus")` → `set(S, null)` | `accept` 的 `authorized = true` 始终不变；最终 `ideaOverrides` 中 `S` 被清除，后续操作回退继承项目配置或默认。                                                                                                                                                                     |     是      |
| **场景 B 后追加满足新策略的新接受**                | 场景 B 末尾再追加 `accept(S, r1, "delegate")`                                                                  | 新 `accept` 在 `mode = "delegated"` 位置评估 → `authorized = true`；倒序查找 `winning` 命中新 `accept`，阶段推进通过。                                                                                                                                                             |     是      |
| **目录内容或前置变更后放宽策略**                   | `set(S, "delegated")` → `submit(S, r1)` → `accept(S, r1, "delegate")` → 目录改为 `r2` → `set(S, "delegated")`  | `request.event.revision (r1) !== current.revisions[S] (r2)`，在步骤 1 即停在 `step: "submit"`（`diagnostic.kind = "submit-stale"`），放宽策略无法跳过重新提交。                                                                                                                    |     是      |
| **前置阶段失效（如前置历史 `delegate` 权限不足）** | `requirements` 处于场景 B（未过门禁），即使日志中后续出现 `research-scope` 的 `submit` / `accept(user)`        | `reduceFlat` 严格按 `STAGE_IDS` 顺序在 `requirements` 处提前返回 `step: "accept"`，绝不凭后续阶段的旧接受继续推进。                                                                                                                                                                |     是      |
| **策略事件本身不产生 `submit` / `accept`**         | 仅追加 `set(S, "delegated")`                                                                                   | `latest.get(S)` 仍为空，停在 `step: "submit"`（`diagnostic.kind = "submit-missing"`）。                                                                                                                                                                                            |     是      |

---

## 4. 项目配置快照基线与三级优先级交互（回应 Q5）

### 4.1 项目配置数据流

`.silvermoon/config.yaml` 的 `checkpointAcceptance`
沿以下固定路径进入归约，不引入额外配置文件或历史配置绑定：

1. `domain.ts` 中的 `projectConfig(source)` 解析并校验 YAML：
   - `checkpointAcceptance` 为可选映射，键仅允许 7 个 `STAGE_IDS`，值仅允许
     `"consensus"` 或 `"delegated"`（**明确禁止**项目级
     `null`、未知键或非法值，违者抛 `SilvermoonError("config", ...)`）。
2. `repository.ts` 中的 `readProject` / `readIdeaProject`
   读取**所检查快照**（`HEAD`、`staged`、`worktree` 或指定 commit）中的
   `.silvermoon/config.yaml` 与 `.silvermoon/i/<id>/`，得到
   `Project { config, ideas, ... }`。
3. `repository.ts` 中的
   `observedIdeaState(project, current, context, preference)` 将
   `project.config.checkpointAcceptance` 作为 `policy` 传给
   `reduceFlat(current, { primary, policy, projectLanguage, userLanguage })`。
   - 在 `check-idea` 中，`project` 固定来自 `observed.head`（且前置
     `checkBranch` 已保证工作区洁净且
     `HEAD === observed.tip`），因此**绝不读取未提交的工作区
     `.silvermoon/config.yaml` 或未提交的 `events.jsonl`**。

### 4.2 三级优先级与 `null` 清除覆盖求值矩阵

针对单个阶段 `S` 在任意事件位置（及日志末尾）的有效策略，按以下顺序求值：

| 优先级 | 来源 (`AcceptanceSource`) | 条件                                        | 生效值                                                                       |
| :----: | ------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------- |
|   1    | `"idea"`                  | `ideaOverrides.has(S)`（最后一条非 `null`） | `ideaOverrides.get(S)`（`"consensus"` 或 `"delegated"`）                     |
|   2    | `"project"`               | 无 Idea 覆盖，且 `projectPolicy[S]` 已配置  | `projectPolicy[S]`（`"consensus"` 或 `"delegated"`）                         |
|   3    | `"default"`               | 无 Idea 覆盖，且项目未配置 `S`              | `test-spec` / `implementation` 为 `"delegated"`；其余 5 阶段为 `"consensus"` |

- **`null` 清除覆盖的实际效果**：`setCheckpointAcceptance(S, null)` 从
  `ideaOverrides` 中删除 `S`。若项目配置将 `S` 设为
  `"delegated"`，清除原先的 Idea `"consensus"` 覆盖会使有效策略**放宽**为
  `"delegated"`（`source: "project"`）；若原先的 Idea `"consensus"` 覆盖了默认
  `"delegated"` 的 `test-spec` / `implementation`，清除同样会导致**放宽**为
  `"delegated"`（`source: "default"`）。因此清除覆盖并非必然收紧。

### 4.3 项目配置快照变化时的交互边界

依据需求裁决，重放始终采用**所检查快照**的项目配置作为初始／继承基线：

| 历史 `accept` 位置的状态                                   | 项目配置快照变化（例如 `S` 从 `delegated` 改为 `consensus`） | 重放后的历史接受资格                                                                       | 说明                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| **无 Idea 覆盖**（当时继承项目配置 `delegated`）           | 项目快照改为 `consensus`（或删去该项回落默认 `consensus`）   | 原 `delegate` 接受在重放时按新基线评估为 `authorized = false`，阶段退回 `step: "accept"`。 | 符合快照基线裁决：无覆盖继承项目策略的接受随项目配置快照变化重新评估。 |
| **已有显式 Idea `delegated` 覆盖**                         | 项目快照改为 `consensus`                                     | 在 `accept` 位置命中优先级 1（`source: "idea"`），`authorized` 保持 `true`，**不受影响**。 | 显式 Idea 覆盖与项目配置变化隔离，即使日志末尾后来又 `null` 清除覆盖。 |
| **先 `set(S, "delegated")` 后 `set(S, null)` 再 `accept`** | 项目快照改为 `consensus`                                     | `accept` 位置无 Idea 覆盖，继承项目基线 `consensus`，原 `delegate` 接受评估为 `false`。    | 清除覆盖后发生的 `accept` 已回到继承项目基线状态。                     |
| **旧 v1 Idea（无任何策略事件）**                           | 任意项目配置变化                                             | 与升级前行为 100% 一致：全部阶段无 Idea 覆盖，按所检查快照的项目配置重放。                 | 零行为回归，不虚构配置历史。                                           |

---

## 5. 可观察状态与失败诊断输出设计（回应 Q7）

### 5.1 `FlatState` 与 `StageDiagnostic` 数据结构

在 `silvermoon/core/src/flat.ts` 中，**保留 `FlatState`
全部既有字段**以维持向后兼容，并新增 `acceptanceSources` 与 `diagnostic`：

```ts
export type StageDiagnostic =
  | {
      readonly kind: "submit-missing";
    }
  | {
      readonly kind: "submit-stale";
      readonly reason:
        "revision-changed" | "upstream-changed" | "predecessor-changed";
      readonly submittedRevision: string;
      readonly currentRevision: string;
      readonly submittedUpstream: string | null;
      readonly currentUpstream: string | null;
    }
  | {
      readonly kind: "accept-missing";
      readonly currentMode: AcceptanceMode;
      readonly currentSource: AcceptanceSource;
    }
  | {
      readonly kind: "accept-insufficient-authority";
      readonly currentMode: AcceptanceMode;
      readonly currentSource: AcceptanceSource;
      readonly latestRejectedAccept: {
        readonly at: string;
        readonly authority: "user" | "delegate";
        readonly effectiveModeAtAccept: AcceptanceMode;
        readonly effectiveSourceAtAccept: AcceptanceSource;
      };
    }
  | {
      readonly kind: "synchronization-pending";
      readonly reason:
        | "primary-missing"
        | "revision-mismatch"
        | "submit-unsynchronized"
        | "accept-unsynchronized";
    };

export interface FlatState extends ReturnType<typeof flatFacts> {
  readonly level: StageId | "completed" | "abandoned";
  readonly step?: "submit" | "accept" | "synchronization";
  readonly acceptanceModes: Record<StageId, AcceptanceMode>;
  readonly acceptanceSources: Record<StageId, AcceptanceSource>;
  readonly submitted: Partial<Record<StageId, TupleEvent>>;
  readonly accepted: Partial<
    Record<StageId, Extract<FlatEvent, { type: "accept" }>>
  >;
  readonly diagnostic?: StageDiagnostic;
}
```

诊断分支判定规则（精确区分各类失败原因，绝不混淆）：

1. **`step === "submit"`**：
   - 若 `request` 不存在 → `kind: "submit-missing"`。
   - 若 `request` 存在但不匹配当前元组或前置链 →
     `kind: "submit-stale"`，按优先级报告
     `predecessor-changed`（前置阶段最新提交实例已更换）→
     `upstream-changed`（直接前置目录 tree 变化）→
     `revision-changed`（当前目录 tree 变化），并附带已提交与当前的 `revision` /
     `upstream`。
2. **`step === "accept"`**：
   - 若 `request.acceptances.length === 0` →
     `kind: "accept-missing"`，附带当前有效模式与来源。
   - 若 `request.acceptances.length > 0` 但无 `authorized === true` →
     `kind: "accept-insufficient-authority"`，附带最新一条未通过门禁的 `accept`
     详情（`at`、`authority`、`effectiveModeAtAccept`、`effectiveSourceAtAccept`）以及当前有效模式与来源（`currentMode`、`currentSource`）。
   - 该结构可清晰呈现 D2 场景 B（例如：`latestRejectedAccept.effectiveModeAtAccept = "consensus"`
     而 `currentMode = "delegated"`）以及项目基线收紧导致的历史继承接受失效。
3. **`step === "synchronization"`**：
   - 细分为
     `primary-missing`、`revision-mismatch`、`submit-unsynchronized`、`accept-unsynchronized`。

### 5.2 `check-idea` 与 `IdeaBrief` 集成

在 `silvermoon/check-idea/src/handlers.ts` 中：

- `IdeaBrief` 继续 `extends FlatState`，因此自动包含
  `acceptanceModes`、`acceptanceSources`、`diagnostic` 以及既有的
  `idea`、`eventDigest`、`primary`、`subject`。
- `checkStage` 在 `state.level === id` 返回 `pass: false` 时，构造：

```ts
return {
  pass: false,
  problems: [
    {
      code,
      context: {
        ...brief,
        message: formatStageDiagnosticMessage(id, brief),
      },
    },
  ],
};
```

- `formatStageDiagnosticMessage(id, brief)` 生成简洁、准确的诊断摘要，例如：
  - `accept-missing`：
    `Stage "technical-spec" is awaiting acceptance; current mode is delegated (source: idea).`
  - `accept-insufficient-authority`：
    `Stage "technical-spec" has no authorized acceptance: latest delegate acceptance at 2026-12-04T09:00:00.000Z was evaluated under consensus (source: default) and cannot be revived retroactively; current mode is delegated (source: idea), so a new acceptance after real review is required.`
  - `submit-stale`：
    `Stage "technical-spec" submission is stale (revision-changed); re-submit the current directory tree before acceptance.`
  - `submit-missing`：
    `Stage "technical-spec" has not been submitted yet; current mode is consensus (source: default).`
  - `synchronization-pending`：
    `Stage "technical-spec" accepted state is not yet synchronized with primary (accept-unsynchronized).`

### 5.3 `silvermoon` CLI 渐进式报告（`report.ts`）

查看 `silvermoon/cli/src/report.ts` 现有实现：

```ts
const msg =
  problem.context && typeof problem.context.message === "string"
    ? problem.context.message
    : problem.context
      ? JSON.stringify(problem.context)
      : undefined;
```

- **默认终端输出（`formatProgressiveReport`）**：
  - 由于 `checkStage` 在 `problem.context.message`
    中提供了精确摘要，`formatProgressiveReport`
    将直接输出可读的问题说明，而非倾倒整段 `JSON.stringify(brief)`。
  - 同时，若 `problem.context` 包含 `acceptanceModes` 与
    `acceptanceSources`，在问题行下方追加当前归属阶段的紧凑策略行（例如
    `  Policy: technical-spec = delegated (source: idea)`），并保持 `Output CID`
    与 `Inspect details:` 不变。
- **JSON 输出（`--json` 与 `silvermoon inspect <cid> result.json`）**：
  - 完整保留 `problem.context` 内的
    `acceptanceModes`、`acceptanceSources`、`diagnostic`、`revisions`、`submitted`、`accepted`
    等结构化字段，供 Agent 与脚本精确读取，同时避免将“格式校验通过”描述为“用户已接受”。

### 5.4 消费者一致性保证

- `core` 负责定义
  `eventSchemaV1`/`eventSchemaV2`、有序受信任清单
  `TRUSTED_EVENT_SCHEMA_LIST` /
  `trustedEventSchemas()`、`parseFlatEvents`、`evaluateFlatHistory`、`reduceFlat`
  与 `StageDiagnostic`，作为 Schema 字节与 CID 的唯一真相源。
- `check-idea` 与 `check-commit` 均以 `@silvermoon-work/silvermoon-core`
  为唯一实现来源，通过各自的 `scripts/build.mjs`（esbuild 打包至
  `impl/index.mjs`）打入 `dist/bundle.car`。
- `silvermoon/cli/scripts/build.mjs` 在构建 CLI 时统一复制最新的 Check
  CAR、重新构建 `template-idea` 与 `skill`，并从
  `@silvermoon-work/silvermoon-core`
  导出全部受信任 Event Schema 原始字节写入 `dist/builtins/`，生成一致的
  `dist/builtins/manifest.json`，供本机 IPAB 按版本顺序幂等注入与
  `silvermoon inspect <eventSchemaCid>` 离线解引用（详见 `Supplemental.md`
  第 6 节）。

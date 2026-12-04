# 技术规格：按 Idea 粒度动态调整 Checkpoint 接受策略（补充设计）

本文补充 `Spec.md` 的核心设计，逐项回应 `research-scope/Spec.md` 中其余调研问题
（**Q1、Q2、Q3、Q6、Q8、Q9、Q10、Q11、Q12**），重点论证
**D1 旧 Idea 兼容启用协议**、检查边界、资产打包、**D3 `deployment`
委托边界**与测试回归基线。

---

## 1. Schema 信任集合与按版本封闭校验（回应 Q1）

### 1.1 现状调研

在 `silvermoon/core/src/flat.ts` 中，当前机制为单版本硬编码：

- `eventSchema`：单一 Draft 2020-12 JSON Schema 对象，`anyOf`
  封闭包含 7 种事件：
  `created`、`submit`、`accept`、`setAlias`、`setLanguage`、`abandon`、`resume`。
- `eventSchemaCid`：通过
  `computeRawCidV1(Buffer.from(jcs(eventSchema), "utf8"))`
  计算得到唯一不可变 CIDv1（raw `0x55` / sha2-256 `0x12` / multibase
  base32 小写）：
  `bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`。
- `parseFlatEvents(source, id)`：
  1. 校验首行 `created` 的基本字段后，执行精确等值断言：
     `invariant(first.eventSchemaCid === eventSchemaCid, "schema-trust", ...)`。
  2. 对每一行解析 JSON，执行封闭的 `isFlatEvent(event) && jcs(event) === line`。

### 1.2 双版本不可变 Schema 契约

为满足“旧 CID 对应 Schema 内容绝不重定义、未知 CID 明确拒绝、旧日志不隐式放行新事件”的硬性边界，将
`flat.ts` 演进为显式多版本受信任 Schema 注册表：

1. **`eventSchemaV1`（冻结不变）**：
   - 字节级保留现有 7 种事件定义，不做任何字段或枚举增删。
   - 导出常量
     `legacyEventSchemaCid = computeRawCidV1(schemaV1Bytes)`，断言其值恒等于
     `bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`。
2. **`eventSchemaV2`（当前最新版本）**：
   - 在 `eventSchemaV1.anyOf` 的 7 个分支基础上，新增 2 个封闭分支（均
     `additionalProperties: false`）：
     - `setCheckpointAcceptance`：必填
       `at`、`mode`（`"consensus" | "delegated" | null`）、`object`（7 个
       `STAGE_IDS`）、`type: "setCheckpointAcceptance"`（完整 JSON Schema 见
       `Spec.md` 第 2.1 节）。
     - `upgradeEventSchema`：必填
       `at`、`eventSchemaCid`（非空字符串）、`fromEventSchemaCid`（非空字符串）、`type: "upgradeEventSchema"`（为未来 v2
       → v3 演进预留 Schema 原生表达）。
   - 导出 `eventSchema = eventSchemaV2`、`eventSchemaBytes()` 返回
     `jcs(eventSchemaV2)`
     字节、`eventSchemaCid = computeRawCidV1(schemaV2Bytes)`（下文记为
     `<V2_SCHEMA_CID>`）。
3. **受信任 Schema 集合与按版本解析器**：
   - `TRUSTED_EVENT_SCHEMAS: ReadonlyMap<string, EventSchemaVersion>`
     仅注册两个确定 CID：`legacyEventSchemaCid -> "v1"` 与
     `eventSchemaCid -> "v2"`。
   - 任何不在 `TRUSTED_EVENT_SCHEMAS` 中的 CID（无论出现在首行
     `created.eventSchemaCid` 还是升级记录
     `upgradeEventSchema.eventSchemaCid`）一律以
     `SilvermoonError("schema-trust", ...)` 立即拒绝。
   - 按版本提供独立封闭校验函数：`isV1FlatEvent(value)`（严格仅允许原有 7 种事件）与
     `isV2FlatEvent(value)`（允许 7 种 + `setCheckpointAcceptance` +
     `upgradeEventSchema`）。

### 1.3 有序受信任 Schema 清单与单一真相源

为确保 `silvermoon/core` 与 `silvermoon/cli`
共享同一份 Schema 字节与 CID 定义（不重复维护两份 Schema 常量），并支持后续版本（`v3`、`v4`…）按版本顺序自然扩展，在
`silvermoon/core/src/flat.ts` 中导出有序受信任清单：

```ts
export interface TrustedEventSchema {
  readonly version: EventSchemaVersion;
  readonly cid: string;
  readonly bytes: Uint8Array;
  readonly localName: string;
}

export const TRUSTED_EVENT_SCHEMA_LIST: readonly TrustedEventSchema[] =
  Object.freeze([
    Object.freeze({
      version: "v1",
      cid: legacyEventSchemaCid,
      bytes: schemaV1Bytes,
      localName: ".silvermoon/schemas/events/v1",
    }),
    Object.freeze({
      version: "v2",
      cid: eventSchemaCid,
      bytes: schemaV2Bytes,
      localName: ".silvermoon/schemas/events/v2",
    }),
  ]);

export function trustedEventSchemas(): readonly TrustedEventSchema[] {
  return TRUSTED_EVENT_SCHEMA_LIST.map((entry) => ({
    ...entry,
    bytes: Uint8Array.from(entry.bytes),
  }));
}
```

- **单一真相源派生**：`TRUSTED_EVENT_SCHEMAS: ReadonlyMap<string, EventSchemaVersion>`
  直接由 `TRUSTED_EVENT_SCHEMA_LIST`
  构造（`new Map(TRUSTED_EVENT_SCHEMA_LIST.map((s) => [s.cid, s.version]))`），保证校验集合与 CLI 打包／注入清单零分叉。
- **确定版本顺序**：数组按版本升序排列（`v1` → `v2` →
  …），最后一个元素即当前最新推荐版本（对应本地 Swarm 别名
  `.silvermoon/schemas/events/current`）。
- **与 npm 发布的依赖边界**：由于 `silvermoon/core` 为 `"private": true` 而
  `silvermoon/cli`（包名 `silvermoon`）为公开发布的 npm 包，因此
  `silvermoon/cli/package.json` 仅将 `@silvermoon-work/silvermoon-core` 加入
  `devDependencies`（而非运行时 `dependencies`），由
  `silvermoon/cli/scripts/build.mjs` 在构建期读取 `trustedEventSchemas()`
  并落盘到 `dist/builtins/`（详见第 6.3 节）。

---

## 2. 旧 Idea 兼容启用协议 D1（回应 Q2）

### 2.1 现有协议硬约束

在 `silvermoon/core/src/repository.ts`
中，`verifyIdeaHistory(current, previous)` 强制两条不可妥协的历史不变量：

```ts
invariant(
  current && canonical(current.bootstrap) === canonical(previous.bootstrap),
  "identity",
  "Primary Idea identity/history must be preserved as an exact append-only prefix.",
);
invariant(
  eventPrefix(current, previous),
  "history",
  "Primary Idea identity/history must be preserved as an exact append-only prefix.",
);
```

其中 `bootstrap = { id, createdAt, eventSchemaCid }` 取自 `events.jsonl` 首行
`created`，`eventPrefix` 校验新 `events.jsonl` 必须以旧 `events.jsonl`
为精确原始 UTF-8 字节前缀。同时 `flatIdea` 校验 `.silvermoon/i/<id>/` 仅允许包含
`events.jsonl` 与 7 个阶段目录（`layout` 不变量）。

### 2.2 候选方案对比与唯一选定方案

| 方案                                                                   | 历史字节前缀 & `created.eventSchemaCid` 不变 | 旧 CID 内容不重定义 |   单日志全序（支撑 D2）    | 保持平级目录 `layout` | 结论     |
| ---------------------------------------------------------------------- | :------------------------------------------: | :-----------------: | :------------------------: | :-------------------: | -------- |
| **方案 A（选定）：显式 append-only 协议升级记录 `upgradeEventSchema`** |                      是                      |         是          |             是             |          是           | **采用** |
| **方案 B（否决）：独立 sidecar 升级声明文件（如 `schema.json`）**      |                      是                      |         是          |   需跨文件行号指针，脆弱   |  否（破坏 `layout`）  | 否决     |
| **方案 C（否决）：分拆第二事件日志（如 `events.v2.jsonl`）**           |                      是                      |         是          | 否（无法与 `accept` 交错） |  否（破坏 `layout`）  | 否决     |

**否决方案 B/C 的关键理由**：

- 方案 C 破坏了单日志全序，无法把 `setCheckpointAcceptance` 与 `accept`
  按精确追加顺序交错归约，直接违反 D2。
- 方案 B 破坏了 `.silvermoon/i/<id>/` 仅含 `events.jsonl` 与 7 目录的 `layout`
  契约，且需要在 `verifyIdeaHistory`
  中额外设计第二套不可变历史校验与脆弱的跨文件行号指针（`fromLine`），极易在手工/Agent 编辑时出错。

### 2.3 选定方案 A 的精确协议规范

**核心分层设计**：将 **Schema 层**（内容寻址、永久不可变）与
**协议级单向升级转换规则**（显式、封闭、可审计）明确分离：

1. **升级记录格式（`UpgradeEventSchemaEvent`）**：
   - 字段：`at`（严格 UTC 毫秒 ISO-8601）、`eventSchemaCid`（目标受信任 CID）、`fromEventSchemaCid`（当前活跃 CID）、`type: "upgradeEventSchema"`，`additionalProperties: false`。
   - Canonical JCS 键序：`at` → `eventSchemaCid` → `fromEventSchemaCid` →
     `type`。
   - 示例：

```jsonl
{
  "at": "2026-12-04T08:55:00.000Z",
  "eventSchemaCid": "<V2_SCHEMA_CID>",
  "fromEventSchemaCid": "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4",
  "type": "upgradeEventSchema"
}
```

2. **封闭单向升级图**：
   - 定义
     `ALLOWED_SCHEMA_UPGRADES: ReadonlyMap<string, ReadonlySet<string>> = new Map([[legacyEventSchemaCid, new Set([eventSchemaCid])]])`。
   - 只允许 `v1 -> v2`
     单向升级；禁止同版本升级（`v1 -> v1`、`v2 -> v2`）、禁止降级（`v2 -> v1`）、禁止升级到任何未知 CID。
3. **逐行解析状态机（`parseFlatEvents`）**：
   - **第 0 行（`created`）**：
     - 校验 `first.eventSchemaCid` 必须在 `TRUSTED_EVENT_SCHEMAS` 中，否则抛
       `SilvermoonError("schema-trust", ...)`。
     - 令
       `activeSchemaCid = first.eventSchemaCid`，`activeVersion = TRUSTED_EVENT_SCHEMAS.get(activeSchemaCid)!`。
     - 用对应版本的封闭校验器验证第 0 行及 `jcs(first) === lines[0]`。
     - `FlatIdea.bootstrap.eventSchemaCid` 永久保持
       `first.eventSchemaCid`（绝不因升级记录改变）；`FlatIdea` 另增只读字段
       `activeEventSchemaCid` 记录日志末尾的当前活跃 Schema CID。
   - **第 `1..n-1` 行**：
     - 逐行解析 `event = JSON.parse(line)`，并强制 `jcs(event) === line`。
     - 若 `event.type === "upgradeEventSchema"`：
       1. 校验封闭升级信封字段（`isUpgradeEventSchemaEvent(event)`），格式不符抛
          `SilvermoonError("events", ...)`。
       2. 校验
          `TRUSTED_EVENT_SCHEMAS.has(event.eventSchemaCid)`，目标 CID 未知则抛
          `SilvermoonError("schema-trust", ...)`。
       3. 校验 `event.fromEventSchemaCid === activeSchemaCid` 且
          `ALLOWED_SCHEMA_UPGRADES.get(activeSchemaCid)?.has(event.eventSchemaCid)`，不满足（降级、重复升级、源 CID 不匹配）抛
          `SilvermoonError("events", ...)`。
       4. 校验当前未处于 `abandoned` 状态（由随后的 `flatHistory`
          统一执行，见第 4 节）。
       5. 切换
          `activeSchemaCid = event.eventSchemaCid`、`activeVersion = TRUSTED_EVENT_SCHEMAS.get(activeSchemaCid)!`。
     - 否则（非升级记录）：
       - 当 `activeVersion === "v1"` 时，**严格**以 `isV1FlatEvent(event)`
         校验（仅允许原有 7 种事件）；若出现 `setCheckpointAcceptance`
         或任意非 v1 事件，立即抛 `SilvermoonError("events", ...)`。
       - 当 `activeVersion === "v2"` 时，以 `isV2FlatEvent(event)`
         校验（允许原有 7 种 + `setCheckpointAcceptance`；再次出现
         `upgradeEventSchema` 会在上一步因 `ALLOWED_SCHEMA_UPGRADES.get(v2)`
         为空而被拒绝）。

### 2.4 与“隐式放行”的严格边界证明

1. **旧 CID 内容完全不重定义**：`eventSchemaV1`
   的定义与字节一字未改，其 CID 恒为
   `bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`。
2. **未显式升级的旧日志绝不放行新事件**：在未追加合法 `upgradeEventSchema`
   之前，`activeVersion` 始终为 `"v1"`，直接追加 `setCheckpointAcceptance`
   必然失败（错误码 `events`）。
3. **升级前的所有历史行均受 v1 封闭校验**：升级记录之前的任意行都不允许出现 v2 事件。
4. **未知 CID 零容忍**：首行或升级记录中出现任何未注册 CID，一律报
   `schema-trust` 失败。
5. **历史不可变与 `verifyIdeaHistory` 100% 兼容**：`created.eventSchemaCid`（即
   `bootstrap.eventSchemaCid`）不变，且升级记录以纯追加方式写入 `events.jsonl`
   末尾，原始 UTF-8 字节前缀完全保留。
6. **旧版 CLI 的确定性失败行为**：
   - 旧版 CLI 读取新建 v2 Idea：首行 `first.eventSchemaCid !== oldCid` → 报
     `schema-trust` 失败。
   - 旧版 CLI 读取已升级的旧 v1 Idea：首行通过，遇到 `upgradeEventSchema` 行时
     `isFlatEvent` 返回 `false` → 报 `events` 失败。
   - 两种情况均 fail-closed，不会误放行或损坏数据。
7. **升级链全量离线可解引用**：
   - 升级后的旧 v1 Idea 日志同时引用 `created.eventSchemaCid`（v1 CID）与
     `upgradeEventSchema.eventSchemaCid`（v2 CID）。`silvermoon` CLI
     按版本顺序将全部受信任版本的 Schema raw block 注入并保留在本机 IPAB
     Store，同时发布到本地 Swarm 路径
     `.silvermoon/schemas/events/v1`、`.silvermoon/schemas/events/v2` 与
     `.silvermoon/schemas/events/current`（详见第 6.3 节），确保日志中任意历史或当前
     `eventSchemaCid` 均可离线解引用核验完整 JSON Schema。

---

## 3. 新建 Idea 与模板耦合（回应 Q3）

经调研，新建 Idea 的 `eventSchemaCid`
涉及以下 5 处耦合位置，实现阶段须同步更新：

1. `silvermoon/template-idea/template.yaml`：
   - `parameters.eventSchemaCid.default` 从
     `bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4` 更新为
     `<V2_SCHEMA_CID>`。
2. `silvermoon/template-idea/project/events.jsonl.liquid`：
   - 保持现有模板渲染语法不变（`{"at":{{ at | json }},"eventSchemaCid":{{ eventSchemaCid | json }},"idea":{{ name | json }}{% if language != "" %},"language":{{ language | json }}{% endif %},"type":"created"}`），其键序（`at`、`eventSchemaCid`、`idea`、可选
     `language`、`type`）天然满足 canonical JCS。
3. `silvermoon/template-idea/README.md`：
   - 更新参数说明中的默认 `eventSchemaCid` 为 `<V2_SCHEMA_CID>`。
4. `silvermoon/cli/src/cli.ts`（`create-idea` 命令）：
   - 当前通过 `ipab templates render <manifest.ideaTemplate.cid>`
     渲染模板，不硬编码 CID，因此只要重新打包 `template.idea.car`
     即可自动生成 v2 首行；无需修改 `create-idea` 参数逻辑。
5. `silvermoon/check-idea/test/bundle.test.ts` 与
   `silvermoon/check-commit/test/bundle.test.ts`：
   - 现有测试断言
     `expect(eventSchemaCid).toBe("bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4")`。升级后应同时断言
     `legacyEventSchemaCid === "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4"`
     与 `eventSchemaCid === "<V2_SCHEMA_CID>"`，并验证
     `template-idea/template.yaml` 的默认 `eventSchemaCid` 与 `eventSchemaCid`
     严格一致。

---

## 4. 目录树、前置链与生命周期交互（回应 Q6）

结合 `silvermoon/core/src/flat.ts` 现有 `flatHistory` 与 `reduceFlat`
实现，明确以下边界交互规则：

1. **`abandon` / `resume` 状态下的合法性**：
   - 现有 `flatHistory` 规定：当 `abandoned === true` 时，除 `resume`
     外的任何事件（包括 `setAlias`、`setLanguage`、`submit`、`accept`）均抛出
     `SilvermoonError("events", "Resume before recording lifecycle facts.")`。
   - 新增的 `setCheckpointAcceptance` 与 `upgradeEventSchema` 遵循同一规则：在
     `abandoned === true` 期间**一律拒绝**，必须先经授权追加 `resume`
     事件恢复活跃后才可追加。
   - `abandon` 后再 `resume` 不清除已有的 `ideaOverrides`（与
     `setAlias`、`setLanguage` 及历史 `latest` 请求链保持一致）。
2. **同元组幂等 `submit` 与 `predecessor` 链**：
   - `setCheckpointAcceptance` 不改变任何目录 tree `revision`、`upstream` 或
     `latest` 请求链。
   - 若某阶段已有 `submit(S, r, u)` 与 `accept(S, r, u, ...)`，随后追加
     `setCheckpointAcceptance`，再追加相同元组的 `submit(S, r, u)`，该 `submit`
     仍保持幂等，不重置已有 `acceptances`。
3. **前置阶段失效对后续阶段的阻断**：
   - 无论是前置阶段目录变更（导致
     `step: "submit"`）还是前置阶段仅有权限不足的历史 `delegate` 接受（导致
     `step: "accept"`），`reduceFlat` 按 `STAGE_IDS`
     顺序检查到前置阶段即立即停止返回，不会跳过前置阶段去认可后续阶段的旧接受。
4. **`primary` 同步检查**：
   - `check-idea` 在 `checkBranch` 阶段已要求工作区洁净且
     `HEAD === observed.tip`，`checkIdeaFolder` 同时验证 `current` 相对
     `primary` 的 `bootstrap` 与字节前缀。
   - 若直接调用 `reduceFlat(current, { primary })` 传入较旧的 `primary`
     快照：由于 `events.jsonl` 是 append-only 前缀，若 `primary.events` 已包含
     `winning.event`（且目录 tree 与 `request.event` 匹配），则该 `accept`
     之前所有影响其授权资格的 `setCheckpointAcceptance` 与 `upgradeEventSchema`
     必然已同步到 `primary`；若 `winning.event` 尚未同步到 `primary`，则停在
     `step: "synchronization"`（`diagnostic.reason = "accept-unsynchronized"`）。

---

## 5. `check-commit` 与 `check-idea` 检查边界与错误码映射（回应 Q8）

两类 Check 的检查职责与错误码映射保持严格边界，且底层共用 `core`：

| 检查维度                                                           | `check-commit`（`silvermoon check-changes`）                                               | `check-idea`（`silvermoon check-idea <id>`）                                                               |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| **观察快照**                                                       | `worktree` / `staged`（仅 Git 索引）/ `HEAD` / 指定 commit；只校验发生变更的 Ideas         | 已提交的 `HEAD` 与远端/跟踪 `primary tip`（前置 `checkBranch` 已确保工作区洁净且 `HEAD === tip`）          |
| **是否读取未提交工作区策略**                                       | 仅 `--worktree` 读取工作区候选；`--staged` 仅读索引                                        | **绝不读取**未提交工作区的 `events.jsonl` 或 `.silvermoon/config.yaml`                                     |
| **通过含义**                                                       | 仅证明候选快照结构、Schema 信任、升级协议与 append-only 历史合法；**不代表阶段接受或同步** | 证明所检查 Idea 在 `HEAD`/`primary` 下推进至对应阶段或 `completed`；**不证明测试/部署/自然语言授权真实性** |
| **未知 CID（`schema-trust`）**                                     | `commit-snapshot` → `commit-snapshot-valid`                                                | `idea-folder` → `idea-folder-data-valid`                                                                   |
| **非法事件/未升级 v1 追加新事件/越权升级/废弃态追加（`events`）**  | `commit-snapshot` → `commit-snapshot-valid`                                                | `idea-folder` → `idea-folder-data-valid`                                                                   |
| **篡改 `created.eventSchemaCid`（`identity`）**                    | `commit-history` → `commit-history-idea-identity-immutable`                                | `idea-folder` → `idea-folder-identity-immutable`                                                           |
| **改写/截断历史字节前缀（`history`）**                             | `commit-history` → `commit-history-event-history-append-only`                              | `idea-folder` → `idea-folder-event-history-append-only`                                                    |
| **非法项目 `checkpointAcceptance`（含项目级 `null`）（`config`）** | `commit-snapshot` → `commit-snapshot-valid`                                                | `silvermoon-folder` → `silvermoon-folder-config-valid`                                                     |
| **阶段门禁未满足（含 D2 场景 B 权限不足）**                        | 不检查（提交合法性不要求阶段完成）                                                         | `<stage>` → `<stage>-submission-current` / `<stage>-acceptance-valid` / `<stage>-synchronized`             |

---

## 6. CLI 内置资产打包、同步与升级路径（回应 Q9）

### 6.1 构建与打包链路

`silvermoon/cli/scripts/build.mjs` 将 6 项内置 CAR 资产与全部受信任版本的 Event
Schema 原始字节一并打包并写入 `silvermoon/cli/dist/builtins/manifest.json`：

- **预构建 CAR 复制**：`checkRunner`（`bundles/check-viewer/dist/app.car`）、`projectCheck`（`silvermoon/check-project/dist/bundle.car`）、`ideaCheck`（`silvermoon/check-idea/dist/bundle.car`）、`commitCheck`（`silvermoon/check-commit/dist/bundle.car`）。
- **源码目录实时构建 CAR**：`ideaTemplate`（`silvermoon/template-idea`）、`silvermoonSkill`（`silvermoon/skill`）。
- **有序受信任 Event Schema 原始文件**：通过 `devDependencies` 中的
  `@silvermoon-work/silvermoon-core` 调用
  `trustedEventSchemas()`，按版本升序（`v1`、`v2`…）将每份 canonical JCS
  UTF-8 字节写入 `dist/builtins/schema.events.<version>.json`（例如
  `schema.events.v1.json`、`schema.events.v2.json`），核验其 raw CIDv1（codec
  `0x55` / sha2-256 `0x12`）与 `entry.cid` 严格一致后，写入 `manifest.json`
  的有序数组 `eventSchemas`（每项 `{ version, file, cid, localName }`），并记录
  `currentEventSchemaLocalName: ".silvermoon/schemas/events/current"`（指向
  `eventSchemas` 末项即最新版本的 `cid`）。

为保证所有内置消费者使用同一套协议解释，构建顺序须严格满足：
`silvermoon/core` → `check-project` / `check-idea` / `check-commit` →
`silvermoon/cli`（turbo 任务依赖图已管理包构建顺序；新增 `silvermoon/cli` 对
`@silvermoon-work/silvermoon-core` 的 `devDependencies` 依赖后，实现阶段需验证
`dist/builtins/manifest.json` 中全部受影响资产与 `eventSchemas` 同步刷新）。

### 6.2 本地 Swarm 幂等注入与升级行为

- `silvermoon/cli/src/ipab-bridge.ts` 中的 `ensureBuiltins`
  每次执行检查或创建 Idea 时：
  1. 将 6 项内置 CAR 通过 `ipab bundle import` 导入本机 IPAB
     Store，使命令执行直接锚定到 `manifest[key].cid`，并以
     `ipab --swarm local publish` / `--expect` 维护托管的本地名称（记录于
     `silvermoon-injected.json`）。
  2. 按版本顺序幂等注入全部内置 Event Schema 到本机 IPAB
     Store 与本地 Swarm（具体路径与冲突保护见第 6.3 节）。
  3. 对由 `silvermoon` 托管的 `ipab://local/.silvermoon/...` 名称，自动以
     `--expect`
     CAS 升级到新 CID；若用户手动覆盖了本地名称，则保留用户名称并打印 Warning，实际运行仍使用当前 CLI 内置 CID。
- **旧版 CLI 失败表现与升级指引**：
  - 不承诺旧版 CLI 兼容 v2 或已升级的 v1 Idea；旧版 CLI 会在 `check-changes` /
    `check-idea` 明确失败（`schema-trust` 或 `events`）。
  - 在 `SKILL.md` 与 `cli/README*.md` 中明确说明：遇到未知 Schema CID 或不识别
    `upgradeEventSchema` / `setCheckpointAcceptance` 时，需由用户显式升级
    `silvermoon` CLI，**绝不自动安装、不自动改写或迁移旧 Idea**。

### 6.3 内置 Event Schema 的 raw CIDv1 注入与 `silvermoon inspect` 离线解引用

经核实 `@ipab/ipfs-store`（`packages/ipfs-store/src/store.ts`、`dag.ts`）与
`@ipab/cli`（`apps/cli/src/swarm.ts`、`swarm-fs-core.ts`、`swarm-fs-path.ts`）的真实实现，Event
Schema 与 Bundle CAR 的注入路径存在以下必须尊重的协议差异：

1. **为什么不能走 `ipab bundle import` 或 `ipab publish`**：
   - Event Schema 是单块 **raw CIDv1**（codec `0x55`、sha2-256 `0x12`、multibase
     base32 小写），不是包含 `.bundle.yaml` 的 Bundle UnixFS 目录，也不是 Bundle
     CAR。
   - `ipab bundle import <car>` 与
     `ipab --swarm local publish <name> <cid>`（`apps/cli/src/swarm.ts` 中的
     `publishContent` / `dependencies`）均会调用
     `openBundle(CID.parse(content), ...)`，对 `0x55` raw CIDv1 会直接拒绝。
2. **正确的两阶段幂等注入路径（`ensureBuiltins`）**：
   - **阶段 A — 本机 Store raw block 写入与防 GC 保留（`@ipab/ipfs-store`）**：
     - 通过 `new IpfsStore(await readContentConfiguration())` 打开与 `ipab` 及
       `silvermoon inspect` 共享的本机 Store（在 `finally` 中调用
       `store.close()`）。
     - 按 `manifest.eventSchemas` 的版本升序（`v1` → `v2` → …）读取
       `dist/builtins/<file>` 原始字节，解析 `CID.parse(entry.cid)`（校验为 raw
       codec `0x55`），调用 `await store.put(cid, bytes)` 幂等写入本机块存储。
     - 使用稳定保留归属者（如 `"silvermoon:builtin:event-schemas"`）调用
       `await store.retainDirect(owner, allSchemaCids)` 与
       `await store.confirmDirectRetained(owner, allSchemaCids)`（`IpfsStore.gc()`
       在标记阶段会保留全部
       `directRoots`，确保即使本地 Swarm 名称被用户改写或移除，所有受信任版本的精确 Schema
       raw block 仍永不被 GC 回收）。
   - **阶段 B — 本地 Swarm 路径绑定（`ipab --swarm local fs stat` /
     `fs set`）**：
     - 核实
       `apps/cli/src/swarm-fs-core.ts`：`setSwarmFsPath`（`ipab --swarm local fs set <path> <cid> [--expect <oldCid>]`）与
       `statSwarmFsPath`（`ipab --swarm local --json fs stat <path>`）**原生支持
       `0x55` raw CIDv1**（仅校验 `context.store.block.get(canonicalTarget)`
       存在，不调用 `openBundle`），且 `normalizeSwarmFsPath` /
       `assertWritableSwarmFsPath` 允许 `.silvermoon/schemas/events/*` 路径。
     - 按版本顺序依次处理每个版本路径（`.silvermoon/schemas/events/v1`、`.silvermoon/schemas/events/v2`…），最后处理当前别名
       `.silvermoon/schemas/events/current`（指向 `manifest.eventSchemas`
       末项 CID）：
       1. 调用 `ipab --swarm local --json fs stat <localName>` 读取当前绑定
          `existingCid`。
       2. 若 `existingCid === targetCid`：记录到状态文件并视为
          `unchanged`（幂等跳过）。
       3. 若路径不存在：调用 `ipab --swarm local fs set <localName> <targetCid>`
          首次绑定并记录为 `injected`。
       4. 若 `existingCid === priorOwnedCid`（此前由 `silvermoon` 写入，例如
          `.silvermoon/schemas/events/current` 从 v1 CID 升级到 v2 CID）：调用
          `ipab --swarm local fs set <localName> <targetCid> --expect <existingCid>`
          执行 CAS 升级并记录为 `updated`。
       5. 若
          `existingCid !== priorOwnedCid`（用户手动修改了该本地路径）：**不覆盖**用户绑定，记入
          `skippedConflicts` 并输出 Warning；但阶段 A 已保证 `targetCid`
          原始 block 存在于本机 Store 且受 GC 保护，不影响按 CID 精确解引用。
     - `silvermoon-injected.json` 扩展可选字段
       `eventSchemas: Record<string, string>`（键为 `localName`
       或版本标识，值为上次由 `silvermoon` 写入的 CID），与既有 `injected`
       映射完全向后兼容。
3. **`silvermoon inspect <eventSchemaCid>` 离线解引用行为核实**：
   - 核实 `packages/ipfs-store/src/store.ts`（`IpfsStore.read` 明确允许
     `root.code === 0x55 || root.code === 0x70` 并返回 `node.type === "raw"`）与
     `silvermoon/cli/src/inspect.ts`（`inspectCidPath` 对非 `directory`
     节点直接流式读取 `node.content()` 并返回
     `{ kind: "file", cid, path: "", bytes }`）：**`inspectCidPath`
     已原生支持读取 raw CIDv1 block 并输出原始 JSON
     Schema 字节，无需修改其块读取逻辑**。
   - **首次调用衔接（`silvermoon/cli/src/cli.ts`）**：当前 `silvermoon inspect`
     子命令不会先调用 `ensureBuiltins`。为保证在全新环境、尚未执行过任何
     `check-*` / `create-idea` 时直接运行 `silvermoon inspect <eventSchemaCid>`
     也能离线成功，当 `inspect` 的目标 CID 命中 `manifest.eventSchemas`（且无
     `relativePath`）时，先执行轻量的阶段 A（raw block 幂等写入与保留），再调用
     `inspectCidPath` 输出完整 JSON Schema。

---

## 7. `deployment` 委托边界 D3 与既有规则清理清单（回应 Q10）

经全仓逐文件检索，以下具体位置写死了旧规则（策略仅来自项目配置、收紧策略使旧
`delegate` 接受自然失效、或 `deployment` 强制人工最终以 `authority: "user"`
接受），实现阶段须同步修订：

| 文件                                                                                                                     | 现有需清理/修订的条目                                                                                                                                                                             | 目标修订要点                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `silvermoon/skill/SKILL.md`                                                                                              | 1. 阶段表 `deployment` 行写“由用户亲手操作验证并明确接受”；<br>2. 仅列出 7 种事件；<br>3. 写“收紧策略后旧的 `delegate` 接受自然失效”；<br>4. 责任边界 `deployment` 条目写死 `authority: "user"`。 | 1. 阶段表注明“默认 `consensus`，支持按 Idea 覆盖”；<br>2. 补充 `setCheckpointAcceptance` 与 `upgradeEventSchema` 契约及 JCS 示例；<br>3. 改为 D2 逐事件不追溯规则与项目快照基线说明；<br>4. 按 D3 更新 `deployment`：`delegated` 下 Agent 真实验证部署结果并保留证据后可以 `authority: "delegate"` 接受，`consensus` 仍须 `user` 接受。 |
| `silvermoon/check-idea/check.yaml`                                                                                       | 1. 顶层 `description` 写死“部署由 Agent 自验真实结果后用户实际操作并明确 accept”；<br>2. `idea-folder` 输出 `state` 未提及 `acceptanceSources` 与 `diagnostic`。                                  | 1. 更新为“默认 `test-spec` 和 `implementation` 为 `delegated`，其余（含 `deployment`）默认 `consensus`，支持项目配置与 per-idea 覆盖；`deployment: delegated` 允许 Agent 真实验证并保留证据后以 `delegate` 接受”；<br>2. 补充 `acceptanceSources`、`diagnostic` 与多版本受信任 Schema 说明。                                            |
| `silvermoon/check-idea/instructions/idea-folder.md`                                                                      | 1. 仅允许 7 种事件；<br>2. 写“收紧策略会自然使旧的 `delegate` 接受失效”；<br>3. 写“部署阶段须先由 Agent 自验…再由用户实际操作并明确通过 `accept`（`authority=user`）验收”。                       | 1. 补充多版本受信任 Schema、显式 `upgradeEventSchema` 与 `setCheckpointAcceptance`；<br>2. 改为 D2 逐事件时序判定与项目配置快照基线；<br>3. 按 D3 更新 `deployment` 委托边界。                                                                                                                                                          |
| `silvermoon/check-idea/instructions/deployment.md`                                                                       | 写死“再由用户实际操作并通过 `deployment` 的 `accept`（`authority=user`）明确验收”；末行写“遵循项目生效策略”。                                                                                     | 明确 `deployment` 默认 `consensus`（需用户接受）；经用户显式授权调整为 `delegated` 后，Agent 可在真实验证部署结果并保留证据后记录 `authority: "delegate"`；保留全部独立运维授权边界；末行改为“遵循当前阶段生效策略（Idea 覆盖 > 项目配置 > 内置默认）”。                                                                                |
| `silvermoon/check-idea/instructions/{requirements,research-scope,technical-spec,test-scope,test-spec,implementation}.md` | 末行均写“实际执行须遵循项目生效策略与真实接受来源”。                                                                                                                                              | 统一更新为“实际执行须遵循当前阶段生效策略（Idea 覆盖 > 项目配置 > 内置默认）与真实接受来源”。                                                                                                                                                                                                                                           |
| `silvermoon/check-idea/instructions/silvermoon-folder.md` & `silvermoon/check-project/instructions/silvermoon-folder.md` | `checkpointAcceptance` 字段说明未提及可被 per-idea 覆盖且项目级不支持 `null`。                                                                                                                    | 补充说明其为项目级基线，可由单 Idea 的 `setCheckpointAcceptance` 覆盖，但项目配置本身仍仅允许 `consensus` / `delegated`（不支持 `null`）。                                                                                                                                                                                              |
| `silvermoon/check-commit/check.yaml`                                                                                     | `commit-snapshot` / `commit-history` 描述仅提及单一 `created-first` Schema。                                                                                                                      | 补充多版本受信任 Schema 与显式 `upgradeEventSchema` 兼容说明，强调 `created.eventSchemaCid` 与原始字节前缀仍不可变。                                                                                                                                                                                                                    |
| `silvermoon/cli/README.md` & `silvermoon/cli/README.zh-CN.md`                                                            | 阶段列表 `deployment` 写死“explicit user acceptance” / “由用户亲手验证并明确接受”。                                                                                                               | 更新为默认 `consensus`、支持按项目与单 Idea 调整接受策略（`deployment` 在显式授权为 `delegated` 时允许 Agent 凭真实部署验证证据完成委托接受）。                                                                                                                                                                                         |

---

## 8. 策略调整授权纪律与独立运维边界（回应 Q11）

在 `silvermoon/skill/SKILL.md`
及对应 Check 指引中，新增并强化以下操作纪律（与既有“真实测试与部署的责任边界”及“同步与授权边界”衔接）：

1. **逐项显式授权**：
   - 追加任何 `setCheckpointAcceptance`（无论是放宽为 `delegated`、收紧为
     `consensus`，还是以 `null` 清除覆盖）或 `upgradeEventSchema`
     之前，必须取得用户对**目标 Idea、目标阶段、目标值**的明确授权。
   - **清除覆盖前置预览**：提议 `mode: null`
     前，Agent 必须先展示清除后按所检查快照继承的实际生效结果（例如“清除后将继承项目配置/内置默认成为
     `delegated`”），绝不能把 `null` 描述为必然收紧。
2. **严格防越权**：
   - 绝不从一般工作授权、沉默、已有委托接受或当前卡在等待审批的状态推断策略调整授权；严禁为解除阻塞自行将阶段改为
     `delegated`。
3. **机器检查与真实授权边界**：
   - 明确声明 Check 仅验证 Schema、格式、前缀、元组与策略状态机，**不能验证自然语言授权或测试／部署结果的真实性**；新事件不构成身份认证或密码学用户证明。
4. **独立运维授权边界保持不变（D3）**：
   - 即使 `deployment` 被授权设为
     `delegated`，也仅授权 Agent 在真实验证部署结果并保留证据后记录
     `accept`（`authority: "delegate"`），**不自动授予**生产环境变更、版本发布、付费操作、破坏性操作、Git 推送／强制操作或工具安装权限；这些操作仍须各自取得独立明确授权。

---

## 9. 现有测试套件基线与下一阶段测试范围建议（回应 Q12）

### 9.1 现有测试基线盘点

| 包                        | 测试文件                  | 当前覆盖重点                                                                                                                                                                                         |
| ------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `silvermoon/core`         | `test/core-unit.test.ts`  | `domain` 工具函数、JCS、`projectConfig`（含 `checkpointAcceptance` 校验）、`parseFlatEvents`（含 `bwrongcid` 拒绝）、`flatHistory`、`directoryTree`、`flatIdea`、`reduceFlat`、`observedIdeaState`。 |
| `silvermoon/core`         | `test/domain.test.ts`     | `projectConfig` 字段级诊断（缺失/非法 `version`、未知键列出 `checkpointAcceptance`、合法 v2 配置）。                                                                                                 |
| `silvermoon/core`         | `test/repository.test.ts` | 仓库/分支/容器/Idea 错误路径、`worktree`/`staged`/alias 读取、`verifyIdeaHistory`。                                                                                                                  |
| `silvermoon/check-idea`   | `test/handlers.test.ts`   | `checkRepository`、`checkSilvermoonFolder`、`checkBranch`、`checkIdeaFolder`、全 7 阶段推进、`consensus` 拒绝 `delegate`、`abandoned` 拒绝、同步检查。                                               |
| `silvermoon/check-idea`   | `test/bundle.test.ts`     | `check.yaml` handler 绑定、不可变 `eventSchemaCid` 断言、`dist/bundle.car` 打包校验。                                                                                                                |
| `silvermoon/check-commit` | `test/handlers.test.ts`   | `worktree` append-only 校验、历史改写与身份篡改拒绝、`staged` 仅读索引、已提交快照、`allowDelete`、`HEAD` 与空仓。                                                                                   |
| `silvermoon/check-commit` | `test/bundle.test.ts`     | `check.yaml` handler 绑定、不可变 `eventSchemaCid` 断言、`dist/bundle.car` 打包校验。                                                                                                                |
| `silvermoon/cli`          | `test/cli.test.ts`        | `ensureBuiltins` 幂等注入/升级/冲突保护、渐进式报告格式化、参数校验、`inspect` UnixFS 读取、全子命令错误路径。                                                                                       |

### 9.2 下一阶段（`test-scope`）重点新增与回归方向建议

1. **Schema 信任与 D1 兼容（`core` + `check-commit` + `check-idea`）**：
   - 真实旧 CID（`bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`）无新策略事件全链路回归。
   - 旧 v1 Idea 直接追加 `setCheckpointAcceptance`
     明确失败（`events`）；未知 CID（首行或升级目标）明确失败（`schema-trust`）；降级／重复升级／非法
     `fromEventSchemaCid` 明确失败。
   - 旧 v1 Idea 追加合法 `upgradeEventSchema` 后启用 `setCheckpointAcceptance`
     全链路通过，且 `bootstrap.eventSchemaCid` 与原字节前缀完整保留。
   - 新建 v2 Idea 模板默认 `eventSchemaCid` 与 `core` 一致。
2. **D2 逐事件归约与三级优先级（`core`）**：
   - 全 7 阶段（含 `deployment`）覆盖 `consensus` / `delegated` / `null`
     清除与跨阶段隔离。
   - D2 场景 A（`delegated` 接受后改 `consensus` 保留）、场景 B（`consensus`
     拒绝后改 `delegated` 不复活）、收紧再放宽、重复同值、场景 B 后补合法
     `accept` 通过。
   - 项目配置快照基线变化：无覆盖继承接受随项目变更失效 vs 接受位置有显式 Idea 覆盖不受项目变更影响；`null`
     清除后随项目配置变化；项目配置 `null` 仍被拒绝。
   - 目录变更 / `upstream` 变更 / 前置链失效不因策略放宽恢复；`abandon`
     状态下拒绝 `setCheckpointAcceptance` 与 `upgradeEventSchema`。
3. **可观察诊断与端到端一致性（`check-idea` + `check-commit` + `cli`）**：
   - `FlatState.acceptanceSources` 与 `StageDiagnostic` 精确区分
     `submit-missing`、`submit-stale`、`accept-missing`、`accept-insufficient-authority`
     与 `synchronization-pending`。
   - `check-idea` 不读取未提交工作区策略；`check-commit` 校验
     `worktree`/`staged`/commit 候选策略事件及前缀。
   - `cli` 端到端：`create-idea` 生成 v2 Idea、`formatProgressiveReport`
     清晰输出有效模式、来源与失败原因、`--json` 包含完整结构化诊断。
4. **有序受信任 Event Schema 打包、本机 IPAB 注入与离线解引用（`core` +
   `cli`）**：
   - `core` 单元测试：验证 `TRUSTED_EVENT_SCHEMA_LIST` / `trustedEventSchemas()`
     按 `v1`、`v2` 升序排列，每项 `bytes` 计算出的 raw CIDv1 严格等于 `cid`，且
     `TRUSTED_EVENT_SCHEMAS` 与其完全一致。
   - `cli` 构建与注入测试：验证 `dist/builtins/manifest.json` 中的
     `eventSchemas` 与 `core` 一致；验证 `ensureBuiltins` 按 `v1` → `v2` →
     `current` 顺序幂等写入本机 `IpfsStore`、通过 `retainDirect` 抵御
     `store.gc()`、使用 `ipab --swarm local fs set --expect` 升级托管的
     `.silvermoon/schemas/events/current`，并在用户手动改写本地路径时保留用户绑定、发出 Warning 且仍保证精确 CID
     block 在本机 Store 可读。
   - `cli` 离线 `inspect` 测试：在全新隔离 `TASK_CONTENT_CONFIG` / `stateDir`
     环境下，直接执行 `silvermoon inspect <v1EventSchemaCid>` 与
     `silvermoon inspect <v2EventSchemaCid>`（含首次未运行 `check-*`
     的冷启动场景）均可离线返回与 `core` 字节级一致的完整 JSON Schema。

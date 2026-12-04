# TC-04：D2 逐事件时序归约与三级优先级（`evaluateFlatHistory` / `reduceFlat`）

## 范围与代码映射

- **对应
  `test-scope/Spec.md`**：`实现测试 > describe: @silvermoon-work/silvermoon-core > describe: D2 逐事件时序归约与三级优先级（evaluateFlatHistory / reduceFlat）`
- **映射代码测试位置**：`silvermoon/core/test/core-unit.test.ts`（`describe("D2 temporal reduction and precedence")`）
- **目标执行命令**：`pnpm --filter @silvermoon-work/silvermoon-core test`

## 公共夹具与约定

- 默认内置策略基线：`test-spec`、`implementation` 为
  `"delegated"`，其余 5 阶段（`requirements`、`research-scope`、`technical-spec`、`test-scope`、`deployment`）为
  `"consensus"`。
- 固定目录 tree
  revision 样例：`rReq1`、`rRes1`、`rTech1`、`rTech2`、`rTScope1`、`rTSpec1`、`rImpl1`、`rDep1`（合法 40 位十六进制 SHA-1 字符串）。
- `submit(stage, rev, up)` 与 `accept(stage, rev, up, authority)`
  均符合 canonical JCS；辅助函数按顺序构造对应 `FlatIdea`（`revisions` 与
  `events` 一致）。

---

## TC-04.1：校验三级优先级与双向覆盖

- **前置条件**：
  - 项目配置
    `projectPolicy = { "requirements": "delegated", "test-spec": "consensus", "deployment": "delegated" }`。
  - 日志追加：
    - `setCheckpointAcceptance("requirements", "consensus")`（Idea 收紧覆盖项目
      `delegated`）
    - `setCheckpointAcceptance("technical-spec", "delegated")`（Idea 放宽覆盖默认
      `consensus`）
    - `setCheckpointAcceptance("test-spec", "delegated")`（Idea 放宽覆盖项目
      `consensus`）
    - `setCheckpointAcceptance("implementation", "consensus")`（Idea 收紧覆盖默认
      `delegated`）
- **操作步骤**：
  1. 调用 `evaluateFlatHistory(events, projectPolicy)`。
- **预期结果**：
  - 7 阶段最终 `acceptanceModes` 与 `acceptanceSources` 精确为：
    - `requirements`: `consensus` (`idea`)
    - `research-scope`: `consensus` (`default`)
    - `technical-spec`: `delegated` (`idea`)
    - `test-scope`: `consensus` (`default`)
    - `test-spec`: `delegated` (`idea`)
    - `implementation`: `consensus` (`idea`)
    - `deployment`: `delegated` (`project`)

---

## TC-04.2：D2 场景 A（先放宽后收紧保留旧接受）

- **前置条件**：
  - 项目配置为空 `{}`（`requirements` 默认 `consensus`）。
- **具体输入数据／夹具**：
  - 序列 1（旧提交保留）：
    1. `setCheckpointAcceptance("requirements", "delegated")`
    2. `submit("requirements", rReq1, null)`
    3. `accept("requirements", rReq1, null, "delegate")`
    4. `setCheckpointAcceptance("requirements", "consensus")`
  - 序列 2（在序列 1 末尾发生新提交，目录改为 `rReq2`）：
    5. `submit("requirements", rReq2, null)` 6.
    `accept("requirements", rReq2, null, "delegate")`
- **操作步骤**：
  1. 对序列 1 调用 `evaluateFlatHistory` 与
     `reduceFlat`（`revisions.requirements = rReq1`，`primary` 同步）。
  2. 对序列 2 调用 `evaluateFlatHistory` 与
     `reduceFlat`（`revisions.requirements = rReq2`）。
- **预期结果**：
  - 序列 1：旧 `delegate` 接受的
    `authorized === true`、`effectiveModeAtAccept === "delegated"`、`effectiveSourceAtAccept === "idea"`；`reduceFlat`
    推进过 `requirements`（进入 `research-scope` `submit`），且
    `acceptanceModes.requirements === "consensus"`、`acceptanceSources.requirements === "idea"`。
  - 序列 2：新 `delegate` 接受在收紧后评估为
    `authorized === false`，`reduceFlat` 停在
    `level: "requirements", step: "accept"`，`diagnostic.kind === "accept-insufficient-authority"`；仅追加
    `authority: "user"` 新 `accept` 后方可通过。

---

## TC-04.3：D2 场景 B（先拒绝后放宽不复活旧接受）

- **前置条件**：
  - 项目配置为空 `{}`（`requirements` 默认 `consensus`）。
- **具体输入数据／夹具**：
  1. `submit("requirements", rReq1, null)`
  2. `accept("requirements", rReq1, null, "delegate")`
  3. `setCheckpointAcceptance("requirements", "delegated")`
- **操作步骤**：
  1. 调用 `evaluateFlatHistory(events, {})` 与
     `reduceFlat(current, { policy: {} })`。
- **预期结果**：
  - 第 2 步 `accept` 固化为
    `authorized === false`、`effectiveModeAtAccept === "consensus"`、`effectiveSourceAtAccept === "default"`。
  - `reduceFlat` 停在
    `level: "requirements", step: "accept"`，`accepted.requirements === undefined`。
  - `acceptanceModes.requirements === "delegated"`、`acceptanceSources.requirements === "idea"`。
  - `diagnostic.kind === "accept-insufficient-authority"`，准确反映旧接受评估于
    `consensus (default)` 而当前策略为 `delegated (idea)`。

---

## TC-04.4：场景 B 后补合法接受推进

- **前置条件**：
  - 在 TC-04.3 事件序列末尾再追加一条新
    `accept("requirements", rReq1, null, "delegate")`（时间戳晚于
    `setCheckpointAcceptance`）。
- **操作步骤**：
  1. 调用 `evaluateFlatHistory(events, {})` 与
     `reduceFlat(current, { policy: {}, primary: current })`。
- **预期结果**：
  - `latest.get("requirements").acceptances` 包含 2 条记录：索引 0 为
    `authorized: false`，索引 1 为
    `authorized: true`（`effectiveModeAtAccept: "delegated"`,
    `effectiveSourceAtAccept: "idea"`）。
  - `reduceFlat` 倒序命中索引 1，`accepted.requirements` 为新
    `accept`，阶段推进至 `research-scope`。

---

## TC-04.5：连续变更不追溯既有接受资格

- **前置条件**：
  - 在 TC-04.2 序列 1（已获 `delegate` 接受并已收紧为
    `consensus`）末尾继续追加：
    - `setCheckpointAcceptance("requirements", "consensus")`（重复设置同值）
    - `setCheckpointAcceptance("requirements", "delegated")`（收紧后再放宽）
    - `setCheckpointAcceptance("requirements", null)`（清除覆盖）
- **操作步骤**：
  1. 调用 `evaluateFlatHistory(events, {})` 与
     `reduceFlat(current, { policy: {}, primary: current })`。
- **预期结果**：
  - 既有 `accept` 的 `authorized === true`
    始终未被撤销或重置，`accepted.requirements` 保持不变。
  - 最终
    `ideaOverrides.has("requirements") === false`，`acceptanceModes.requirements === "consensus"`、`acceptanceSources.requirements === "default"`。

---

## TC-04.6：跨阶段与跨 Idea 隔离

- **前置条件**：
  - Idea A 设置 `setCheckpointAcceptance("requirements", "delegated")`，未设置
    `research-scope`。
  - Idea B（同仓另一 Idea，共享同一 `projectPolicy = {}`）未设置任何覆盖。
- **操作步骤**：
  1. 分别对 Idea A 与 Idea B 调用 `evaluateFlatHistory` 与 `reduceFlat`。
- **预期结果**：
  - Idea A 中仅 `requirements` 为 `delegated (idea)`，`research-scope` 仍为
    `consensus (default)`（`delegate` 接受在 `research-scope` 被拒绝）。
  - Idea B 中 `requirements` 仍为 `consensus (default)`，不受 Idea A 覆盖影响。

---

## TC-04.7：全 7 阶段双模式与 `deployment` 委托

- **前置条件**：
  - 构造从 `requirements` 到 `deployment` 全 7 阶段依次推进的 Idea 夹具：
    - 夹具 A：为全部 5 个默认 `consensus` 阶段（含 `deployment`）在各自 `accept`
      前设置 `setCheckpointAcceptance(stage, "delegated")`，全 7 阶段均以
      `authority: "delegate"` 接受。
    - 夹具 B：前 6 阶段已通过，`deployment` 未放宽（或放宽后先收紧为 `consensus`
      再提交），仅追加 `accept("deployment", rDep1, rImpl1, "delegate")`。
- **操作步骤**：
  1. 分别对夹具 A、B 调用
     `reduceFlat(current, { policy: {}, primary: current })`。
- **预期结果**：
  - 夹具 A 推进至
    `level: "completed"`，`accepted.deployment.authority === "delegate"`，`acceptanceModes.deployment === "delegated"`、`acceptanceSources.deployment === "idea"`。
  - 夹具 B 停在
    `level: "deployment", step: "accept"`，`diagnostic.kind === "accept-insufficient-authority"`；仅追加
    `authority: "user"` 接受后才达到 `level: "completed"`。

---

## TC-04.8：策略事件不替代提交或接受

- **前置条件**：
  - v2 Idea 仅包含 `created` 与
    `setCheckpointAcceptance("requirements", "delegated")`，无 `submit` /
    `accept`。
- **操作步骤**：
  1. 调用 `reduceFlat(current, { policy: {} })`。
- **预期结果**：
  - `level === "requirements"`、`step === "submit"`、`diagnostic.kind === "submit-missing"`。
  - `submitted.requirements === undefined`、`accepted.requirements === undefined`，且
    `revisions` 未被修改。

---

## TC-04.9：目录与提交链失效不因放宽恢复

- **前置条件**：
  - 夹具 A（`revision-changed`）：`requirements` 已在 `delegated` 下接受
    `rReq1`，随后目录真实 tree 变为 `rReq2`，日志末尾再追加
    `setCheckpointAcceptance("requirements", "delegated")`。
  - 夹具 B（`upstream-changed`）：`research-scope` 已提交并接受
    `(rRes1, rReq1)`，随后 `requirements` 目录改为 `rReq2`
    并重新提交/接受，日志末尾再对 `research-scope` 追加
    `setCheckpointAcceptance("research-scope", "delegated")`。
  - 夹具 C（`predecessor-changed`）：`requirements` 以新 revision 重新 `submit`
    并 `accept` 后又改回同 `rReq1`（前置提交实例对象更换），`research-scope`
    未重提而仅放宽策略。
- **操作步骤**：
  1. 分别调用 `reduceFlat`。
- **预期结果**：
  - 三组夹具均在步骤 1 停在
    `step: "submit"`，`diagnostic.kind === "submit-stale"`，放宽策略无法恢复旧元组接受。

---

## TC-04.10：前置阶段失效阻断后续阶段

- **前置条件**：
  - `requirements` 处于 D2 场景 B（`submit(rReq1)` → `accept(rReq1, "delegate")`
    →
    `setCheckpointAcceptance("requirements", "delegated")`），未补新接受；随后日志中存在
    `research-scope` 的 `submit(rRes1, rReq1)` 与
    `accept(rRes1, rReq1, "user")`。
- **操作步骤**：
  1. 调用 `reduceFlat(current, { policy: {}, primary: current })`。
- **预期结果**：
  - `reduceFlat` 在 `requirements`
    处提前返回：`level === "requirements"`、`step === "accept"`、`diagnostic.kind === "accept-insufficient-authority"`。
  - `accepted["research-scope"] === undefined`，绝不跳过前置阶段认可后续阶段的旧接受。

---

## TC-04.11：策略调整后的同元组幂等 `submit`

- **前置条件**：
  - 日志序列：
    1. `setCheckpointAcceptance("requirements", "delegated")`
    2. `submit("requirements", rReq1, null)`
    3. `accept("requirements", rReq1, null, "delegate")`
    4. `setCheckpointAcceptance("requirements", "consensus")`
    5. `submit("requirements", rReq1, null)`（与第 2 步同元组且同前置）
- **操作步骤**：
  1. 调用 `evaluateFlatHistory(events, {})` 与
     `reduceFlat(current, { policy: {}, primary: current })`。
- **预期结果**：
  - 第 5 步 `submit` 幂等跳过，不重置第 3 步已固化的 `acceptances`。
  - `accepted.requirements` 仍为第 3 步的 `delegate` 接受，阶段已通过
    `requirements`。

---

## TC-04.12：按日志追加行序归约

- **前置条件**：
  - 构造时间戳乱序但追加行序明确的日志：
    - 行 1：`at: "2026-12-04T09:10:00.000Z"`，`setCheckpointAcceptance("requirements", "delegated")`
    - 行 2：`at: "2026-12-04T09:05:00.000Z"`，`submit("requirements", rReq1, null)`
    - 行 3：`at: "2026-12-04T09:00:00.000Z"`，`accept("requirements", rReq1, null, "delegate")`
    - 行 4：`at: "2026-12-04T09:02:00.000Z"`，`setCheckpointAcceptance("requirements", "consensus")`
- **操作步骤**：
  1. 调用 `evaluateFlatHistory(events, {})`。
- **预期结果**：
  - 按行序归约：行 3 发生时行 1 的 `delegated` 已生效，行 4 的 `consensus`
    尚未出现，故行 3 固化为 `authorized === true`，最终
    `acceptanceModes.requirements === "consensus"`。
  - 验证绝不按 `at` 排序重排归约。

---

## TC-04.13：与 `primary` 同步检查交互

- **前置条件**：
  - `current` 包含：`setCheckpointAcceptance("requirements", "delegated")` →
    `submit(rReq1)` → `accept(rReq1, "delegate")`。
  - `primary` 仅同步到 `submit(rReq1)`（尚未包含获准 `accept`）；另测 `primary`
    缺失整个 Idea 或目录 revision 不一致。
- **操作步骤**：
  1. 调用 `reduceFlat(current, { policy: {}, primary })`。
- **预期结果**：
  - 停在
    `level: "requirements", step: "synchronization"`，`diagnostic.kind === "synchronization-pending"`、`diagnostic.reason === "accept-unsynchronized"`。
  - 当 `primary` 同步至包含该获准 `accept`（及必然作为前缀存在的
    `setCheckpointAcceptance`）后，推进至下一阶段。

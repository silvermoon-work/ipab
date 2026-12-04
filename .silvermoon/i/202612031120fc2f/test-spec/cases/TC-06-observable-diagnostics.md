# TC-06：`FlatState` 可观察诊断

## 范围与代码映射

- **对应
  `test-scope/Spec.md`**：`实现测试 > describe: @silvermoon-work/silvermoon-core > describe: FlatState 可观察诊断`
- **映射代码测试位置**：`silvermoon/core/test/core-unit.test.ts`（`describe("FlatState observable diagnostics")`）
- **目标执行命令**：`pnpm --filter @silvermoon-work/silvermoon-core test`

## 公共夹具与约定

- 7 阶段 ID 列表 `STAGE_IDS`。
- 合法 40 位十六进制 tree revisions：`rReq1`、`rReq2`、`rRes1`、`rRes2`。

---

## TC-06.1：输出全阶段 `acceptanceSources`

- **前置条件**：
  - 项目配置 `{ "research-scope": "delegated", "deployment": "delegated" }`。
  - Idea 事件：`setCheckpointAcceptance("requirements", "delegated")` 与
    `setCheckpointAcceptance("test-spec", "consensus")`。
- **操作步骤**：
  1. 调用 `reduceFlat(current, { policy })`。
  2. 逐项检查 `state.acceptanceModes` 与 `state.acceptanceSources`
     的键集合与取值。
- **预期结果**：
  - `state.acceptanceSources` 包含全部 7 个阶段，且精确区分三类来源：
    - `requirements`: `"idea"`（mode `"delegated"`）
    - `research-scope`: `"project"`（mode `"delegated"`）
    - `technical-spec`: `"default"`（mode `"consensus"`）
    - `test-scope`: `"default"`（mode `"consensus"`）
    - `test-spec`: `"idea"`（mode `"consensus"`）
    - `implementation`: `"default"`（mode `"delegated"`）
    - `deployment`: `"project"`（mode `"delegated"`）

---

## TC-06.2：精确区分 5 类 `StageDiagnostic`

- **前置条件**：
  - 构造以下 9 个精确子夹具覆盖 5 类 `StageDiagnostic` 的全部细分 `reason`
    与字段：
    1. **`submit-missing`**：`requirements` 无任何 `submit`。
    2. **`submit-stale` / `revision-changed`**：`requirements` 已提交
       `rReq1`，当前目录 tree 为 `rReq2`。
    3. **`submit-stale` / `upstream-changed`**：`requirements` 已提交/接受
       `rReq2`，`research-scope` 已提交 `(rRes1, rReq1)`，当前 `requirements`
       目录为 `rReq2`。
    4. **`submit-stale` / `predecessor-changed`**：`requirements` 从 `rReq1`
       改到 `rReq2` 再改回 `rReq1` 并产生新的 `submit(rReq1)` 实例，而
       `research-scope` 仍指向旧 `predecessor`
       实例（测试优先级：`predecessor-changed` > `upstream-changed` >
       `revision-changed`）。
    5. **`accept-missing`**：`requirements` 已提交 `rReq1`，但 `acceptances`
       为空（分别测默认 `consensus` 与 Idea 覆盖 `delegated`）。
    6. **`accept-insufficient-authority`**：D2 场景 B（`submit(rReq1)` →
       `accept(rReq1, "delegate")` 于 `T1` →
       `setCheckpointAcceptance("requirements", "delegated")`）。
    7. **`synchronization-pending` / `primary-missing`**：`requirements`
       已获准接受，但 `options.primary` 为 `undefined`。
    8. **`synchronization-pending` / `revision-mismatch`**：`primary` 存在，但
       `primary.revisions.requirements !== current.revisions.requirements`。
    9. **`synchronization-pending` / `submit-unsynchronized` 与
       `accept-unsynchronized`**：
       - `primary` 尚无对应 `submit` → `submit-unsynchronized`；
       - `primary` 有 `submit` 但无对应 `winning` `accept` →
         `accept-unsynchronized`。
- **操作步骤**：
  1. 依次对 9 个子夹具调用 `reduceFlat`，断言 `state.level`、`state.step` 与
     `state.diagnostic`。
  2. 另测 `completed` 与 `abandoned` 态，断言 `state.diagnostic === undefined`。
- **预期结果**：
  - 子夹具 1：`diagnostic = { kind: "submit-missing" }`。
  - 子夹具 2：`diagnostic = { kind: "submit-stale", reason: "revision-changed", submittedRevision: rReq1, currentRevision: rReq2, submittedUpstream: null, currentUpstream: null }`。
  - 子夹具 3：`diagnostic.kind === "submit-stale"`、`diagnostic.reason === "upstream-changed"`、`submittedUpstream === rReq1`、`currentUpstream === rReq2`。
  - 子夹具 4：`diagnostic.kind === "submit-stale"`、`diagnostic.reason === "predecessor-changed"`（验证优先级最高）。
  - 子夹具 5：`diagnostic = { kind: "accept-missing", currentMode, currentSource }`。
  - 子夹具 6：`diagnostic = { kind: "accept-insufficient-authority", currentMode: "delegated", currentSource: "idea", latestRejectedAccept: { at: T1, authority: "delegate", effectiveModeAtAccept: "consensus", effectiveSourceAtAccept: "default" } }`。
  - 子夹具 7/8/9：`diagnostic.kind === "synchronization-pending"`，且 `reason`
    分别精确为
    `"primary-missing"`、`"revision-mismatch"`、`"submit-unsynchronized"`、`"accept-unsynchronized"`。
  - `completed` 与 `abandoned` 态不产生 `diagnostic`（`undefined`）。

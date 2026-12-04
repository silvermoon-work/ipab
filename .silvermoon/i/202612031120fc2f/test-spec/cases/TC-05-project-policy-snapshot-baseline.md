# TC-05：项目配置快照基线交互

## 范围与代码映射

- **对应
  `test-scope/Spec.md`**：`实现测试 > describe: @silvermoon-work/silvermoon-core > describe: 项目配置快照基线交互`
- **映射代码测试位置**：`silvermoon/core/test/domain.test.ts`（`projectConfig`
  校验）与
  `silvermoon/core/test/core-unit.test.ts`（`describe("project policy snapshot baseline")`）
- **目标执行命令**：`pnpm --filter @silvermoon-work/silvermoon-core test`

## 公共夹具与约定

- 合法项目配置模板（`.silvermoon/config.yaml`）：
  ```yaml
  version: 2
  checkpointAcceptance:
    requirements: delegated
  ```
- `rReq1` 为合法 40 位十六进制 tree revision。

---

## TC-05.1：拒绝项目级 `checkpointAcceptance` 含 `null` 或非法项

- **前置条件**：
  - 导入 `projectConfig`、`SilvermoonError`。
- **具体输入数据／夹具**：
  - 夹具 A（项目级 `null`）：
    ```yaml
    version: 2
    checkpointAcceptance:
      technical-spec: null
    ```
  - 夹具 B（未知阶段键）：
    ```yaml
    version: 2
    checkpointAcceptance:
      unknown-stage: delegated
    ```
  - 夹具 C（非法模式值）：
    ```yaml
    version: 2
    checkpointAcceptance:
      requirements: inherit
    ```
- **操作步骤**：
  1. 分别对夹具 A、B、C 调用 `projectConfig(yamlSource)`。
- **预期结果**：
  - 三组夹具全部抛出 `SilvermoonError`，`error.code === "config"`。
  - 验证 `null` 仅允许用于 Idea 事件日志中的
    `setCheckpointAcceptance`，绝不允许出现在 `.silvermoon/config.yaml`。

---

## TC-05.2：无覆盖继承随项目配置快照变化重评

- **前置条件**：
  - Idea 事件日志（v2，无任何 `setCheckpointAcceptance`）：
    1. `created`
    2. `submit("requirements", rReq1, null)`
    3. `accept("requirements", rReq1, null, "delegate")`
- **具体输入数据／夹具**：
  - 快照 1 项目配置：`{ requirements: "delegated" }`
  - 快照 2 项目配置：`{ requirements: "consensus" }`（或 `{}` 回落内置默认
    `consensus`）
- **操作步骤**：
  1. 使用快照 1 调用
     `reduceFlat(idea, { policy: { requirements: "delegated" }, primary: idea })`。
  2. 使用快照 2 调用
     `reduceFlat(idea, { policy: { requirements: "consensus" }, primary: idea })`。
- **预期结果**：
  - 快照 1 下 `requirements`
    通过，`accepted.requirements.authority === "delegate"`，`acceptanceSources.requirements === "project"`。
  - 快照 2 下历史继承的 `delegate` 接受被重新评估为
    `authorized === false`，`level === "requirements"`、`step === "accept"`，`diagnostic.kind === "accept-insufficient-authority"`
    且
    `latestRejectedAccept.effectiveModeAtAccept === "consensus"`、`effectiveSourceAtAccept === "project"`。

---

## TC-05.3：接受位置显式 Idea 覆盖不受项目变化影响

- **前置条件**：
  - 夹具 A（接受位置有显式 Idea 覆盖，且末尾保留覆盖）：
    `setCheckpointAcceptance("requirements", "delegated")` → `submit(rReq1)` →
    `accept(rReq1, "delegate")`
  - 夹具 B（接受位置有显式 Idea 覆盖，但末尾又以 `null` 清除覆盖）：
    `setCheckpointAcceptance("requirements", "delegated")` → `submit(rReq1)` →
    `accept(rReq1, "delegate")` →
    `setCheckpointAcceptance("requirements", null)`
- **具体输入数据／夹具**：
  - 项目配置快照从 `{ requirements: "delegated" }` 变为
    `{ requirements: "consensus" }`。
- **操作步骤**：
  1. 在新项目快照 `{ requirements: "consensus" }` 下分别对夹具 A、B 调用
     `evaluateFlatHistory` 与 `reduceFlat`。
- **预期结果**：
  - 夹具 A 与夹具 B 中，历史 `accept` 位置均命中优先级 1（`source: "idea"`,
    `mode: "delegated"`），故 `authorized === true` 均保留，`requirements`
    仍通过门禁。
  - 夹具 B 最终
    `acceptanceModes.requirements === "consensus"`、`acceptanceSources.requirements === "project"`，仅约束后续新提交／新接受。

---

## TC-05.4：`null` 清除覆盖后回退继承项目配置或默认

- **前置条件**：
  - 夹具 A（清除后实际放宽至项目 `delegated`）：
    - 项目配置：`{ requirements: "delegated" }`
    - 日志：`setCheckpointAcceptance("requirements", "consensus")` →
      `setCheckpointAcceptance("requirements", null)` → `submit(rReq1)` →
      `accept(rReq1, "delegate")`
  - 夹具 B（清除后实际放宽至内置默认 `delegated`）：
    - 项目配置：`{}`
    - 日志（前置阶段已通过）：`setCheckpointAcceptance("test-spec", "consensus")`
      → `setCheckpointAcceptance("test-spec", null)` →
      `submit("test-spec", rTSpec1, rTScope1)` →
      `accept("test-spec", rTSpec1, rTScope1, "delegate")`
  - 夹具 C（清除后回退至项目 `consensus`）：
    - 项目配置：`{ requirements: "consensus" }`
    - 日志：`setCheckpointAcceptance("requirements", "delegated")` →
      `setCheckpointAcceptance("requirements", null)` → `submit(rReq1)` →
      `accept(rReq1, "delegate")`
- **操作步骤**：
  1. 分别对夹具 A、B、C 调用 `evaluateFlatHistory` 与 `reduceFlat`。
- **预期结果**：
  - 夹具 A：`acceptanceModes.requirements === "delegated"`、`acceptanceSources.requirements === "project"`，`delegate`
    接受通过。
  - 夹具 B：`acceptanceModes["test-spec"] === "delegated"`、`acceptanceSources["test-spec"] === "default"`，`delegate`
    接受通过。
  - 夹具 C：`acceptanceModes.requirements === "consensus"`、`acceptanceSources.requirements === "project"`，`delegate`
    接受被拒绝（`step: "accept"`）。

---

## TC-05.5：旧 v1 Idea 无新策略事件行为回归

- **前置条件**：
  - 旧 v1 Idea（首行 `legacyEventSchemaCid`，无 `upgradeEventSchema` 与
    `setCheckpointAcceptance`），仅含 `submit` 与 `accept("delegate")` /
    `accept("user")`。
- **具体输入数据／夹具**：
  - 分别在项目配置
    `{}`、`{ requirements: "delegated" }`、`{ "test-spec": "consensus" }`
    下重放。
- **操作步骤**：
  1. 调用 `parseFlatEvents` → `reduceFlat`。
- **预期结果**：
  - 解析与归约结果与升级前逻辑 100% 一致：`ideaOverrides.size === 0`，所有阶段
    `acceptanceSources[stage]` 均为 `"project"` 或 `"default"`（绝不出现
    `"idea"`），且阶段推进判定与旧版完全相同。

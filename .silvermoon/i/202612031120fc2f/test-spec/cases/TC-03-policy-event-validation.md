# TC-03：`setCheckpointAcceptance` 编码与参数校验

## 范围与代码映射

- **对应
  `test-scope/Spec.md`**：`实现测试 > describe: @silvermoon-work/silvermoon-core > describe: setCheckpointAcceptance 编码与参数校验`
- **映射代码测试位置**：`silvermoon/core/test/core-unit.test.ts`（`describe("setCheckpointAcceptance validation")`）
- **目标执行命令**：`pnpm --filter @silvermoon-work/silvermoon-core test`

## 公共夹具与约定

- v2 首行：
  ```jsonl
  {
    "at": "2026-12-04T08:00:00.000Z",
    "eventSchemaCid": "<V2_CID>",
    "idea": "202612031120fc2f",
    "type": "created"
  }
  ```
- 全部 7 个合法阶段 `STAGE_IDS`：
  `["requirements", "research-scope", "technical-spec", "test-scope", "test-spec", "implementation", "deployment"]`

---

## TC-03.1：校验规范 canonical JCS 编码与严格时间戳

- **前置条件**：
  - 导入 `parseFlatEvents`、`jcs`。
- **具体输入数据／夹具**：
  - 正例（严格 UTF-16 键序 `at` → `mode` → `object` →
    `type`、无多余空白、单行 LF 结尾、无 BOM）：
    ```jsonl
    {
      "at": "2026-12-04T09:00:00.000Z",
      "mode": "delegated",
      "object": "technical-spec",
      "type": "setCheckpointAcceptance"
    }
    ```
  - 反例 A（键序非 JCS，`object` 在 `mode` 前）：
    `{"at":"2026-12-04T09:00:00.000Z","object":"technical-spec","mode":"delegated","type":"setCheckpointAcceptance"}`
  - 反例 B（含 UTF-8 BOM `\uFEFF` 或 CRLF `\r\n` 换行或缺少末尾 `\n`）。
  - 反例 C（非严格 UTC 毫秒时间：`"2026-12-04T09:00:00Z"`、`"2026-12-04T09:00:00.000+00:00"`、`"2026-02-30T09:00:00.000Z"`）。
- **操作步骤**：
  1. 分别将正例与反例 A/B/C 接在 v2 首行之后，调用
     `parseFlatEvents(bytes, IDEA_ID)`。
- **预期结果**：
  - 正例解析成功，事件对象精确还原
    `{ at, mode: "delegated", object: "technical-spec", type: "setCheckpointAcceptance" }`。
  - 反例 A、B、C 均抛出 `SilvermoonError`，`error.code === "events"`。

---

## TC-03.2：校验全部 7 个合法阶段与三种合法取值

- **前置条件**：
  - 遍历全部 7 个 `STAGE_IDS` 与 3 种取值
    `["consensus", "delegated", null]`（共 21 组组合）。
- **具体输入数据／夹具**：
  - 在 v2 首行后按递增毫秒时间戳连续追加 21 条 `setCheckpointAcceptance`
    记录（每阶段依次设置 `"consensus"` → `"delegated"` → `null`）。
- **操作步骤**：
  1. 调用 `parseFlatEvents(bytes, IDEA_ID)`。
  2. 调用 `evaluateFlatHistory(events, {})`。
- **预期结果**：
  - 21 条事件全部通过解析与结构校验。
  - 每阶段在设置为 `"consensus"` / `"delegated"` 时记录有效覆盖，在最后设置为
    `null` 后从 `ideaOverrides` 中清除（最终 `ideaOverrides.size === 0`）。

---

## TC-03.3：拒绝非法阶段、非法值与未知字段

- **前置条件**：
  - 在 v2 首行后分别追加 5 类非法 `setCheckpointAcceptance`：
    - 夹具 A（非法阶段名）：`object: "completed"`、`object: "abandoned"`、`object: "unknown-stage"`、`object: ""`。
    - 夹具 B（非法 `mode`
      值）：`mode: "auto"`、`mode: "inherit"`、`mode: ""`、`mode: true`、`mode: 1`。
    - 夹具 C（缺失必填字段）：省略 `mode` 或省略 `object` 或省略 `at`。
    - 夹具 D（包含未知字段）：附加 `"id":"evt-1"` 或 `"version":2` 或
      `"reason":"fast track"`。
- **操作步骤**：
  1. 逐一调用 `parseFlatEvents(bytes, IDEA_ID)`。
- **预期结果**：
  - 所有非法夹具均抛出 `SilvermoonError`，`error.code === "events"`。
  - 绝不静默忽略未知字段或将非法 `mode` 回退为继承。

---

## TC-03.4：校验 `abandon` / `resume` 生命周期交互

- **前置条件**：
  - 夹具 A（废弃态拒绝写入）：v2 首行 → `abandon` →
    `setCheckpointAcceptance("technical-spec", "delegated")`。
  - 夹具 B（废弃后恢复保留既有覆盖）：
    1. v2 首行
    2. `setCheckpointAcceptance("technical-spec", "delegated")`
    3. `setCheckpointAcceptance("test-spec", "consensus")`
    4. `abandon`
    5. `resume`
    6. `setCheckpointAcceptance("deployment", "delegated")`
- **操作步骤**：
  1. 对夹具 A 调用 `parseFlatEvents(bytes, IDEA_ID)`。
  2. 对夹具 B 调用 `parseFlatEvents(bytes, IDEA_ID)`，再调用
     `evaluateFlatHistory(events, {})`。
- **预期结果**：
  - 夹具 A 抛出 `SilvermoonError`，`error.code === "events"`。
  - 夹具 B 解析并归约成功：`abandoned === false`，且 `ideaOverrides` 同时保留
    `abandon` 之前的
    `"technical-spec" => "delegated"`、`"test-spec" => "consensus"` 以及
    `resume` 之后的 `"deployment" => "delegated"`。

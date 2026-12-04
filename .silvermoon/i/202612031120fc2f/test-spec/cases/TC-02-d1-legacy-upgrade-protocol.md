# TC-02：D1 旧 Idea 显式升级协议 `upgradeEventSchema`

## 范围与代码映射

- **对应
  `test-scope/Spec.md`**：`实现测试 > describe: @silvermoon-work/silvermoon-core > describe: D1 旧 Idea 显式升级协议 upgradeEventSchema`
- **映射代码测试位置**：`silvermoon/core/test/core-unit.test.ts`（`describe("D1 upgradeEventSchema protocol")`）与
  `silvermoon/core/test/repository.test.ts`（`verifyIdeaHistory` 升级前缀校验）
- **目标执行命令**：`pnpm --filter @silvermoon-work/silvermoon-core test`

## 公共夹具与约定

- `IDEA_ID = "202612031120fc2f"`
- `V1_CID = "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4"`（`legacyEventSchemaCid`）
- `V2_CID = eventSchemaCid`
- 基础 v1 首行：
  ```jsonl
  {
    "at": "2026-12-04T08:00:00.000Z",
    "eventSchemaCid": "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4",
    "idea": "202612031120fc2f",
    "type": "created"
  }
  ```
- 标准 `v1 -> v2` 升级行：
  ```jsonl
  {
    "at": "2026-12-04T08:10:00.000Z",
    "eventSchemaCid": "<V2_CID>",
    "fromEventSchemaCid": "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4",
    "type": "upgradeEventSchema"
  }
  ```

---

## TC-02.1：拒绝未升级 v1 日志直接写入新策略事件

- **前置条件**：
  - Idea 首行声明 `eventSchemaCid = V1_CID`，日志中无 `upgradeEventSchema`。
- **具体输入数据／夹具**：
  ```jsonl
  {"at":"2026-12-04T08:00:00.000Z","eventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","idea":"202612031120fc2f","type":"created"}
  {"at":"2026-12-04T08:05:00.000Z","mode":"delegated","object":"technical-spec","type":"setCheckpointAcceptance"}
  ```
- **操作步骤**：
  1. 调用 `parseFlatEvents(bytes, IDEA_ID)`。
- **预期结果**：
  - 抛出 `SilvermoonError`，`error.code === "events"`。
  - 验证未显式升级的 v1 日志绝不隐式放行 `setCheckpointAcceptance`。

---

## TC-02.2：合法 `v1 -> v2` 升级并启用新策略事件

- **前置条件**：
  - Idea 首行为 `V1_CID`，随后追加合法 `v1 -> v2` 的
    `upgradeEventSchema`，再追加 `setCheckpointAcceptance`。
- **具体输入数据／夹具**：
  ```jsonl
  {"at":"2026-12-04T08:00:00.000Z","eventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","idea":"202612031120fc2f","type":"created"}
  {"at":"2026-12-04T08:10:00.000Z","eventSchemaCid":"<V2_CID>","fromEventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","type":"upgradeEventSchema"}
  {"at":"2026-12-04T08:15:00.000Z","mode":"delegated","object":"technical-spec","type":"setCheckpointAcceptance"}
  ```
- **操作步骤**：
  1. 调用 `parseFlatEvents(bytes, IDEA_ID)`（并通过 `flatIdea` 构造
     `FlatIdea`）。
  2. 检查返回的事件数组、`bootstrap.eventSchemaCid` 与 `activeEventSchemaCid`。
- **预期结果**：
  - 解析成功，返回 3 条事件。
  - `bootstrap.eventSchemaCid === V1_CID`（身份保持 v1）。
  - `activeEventSchemaCid === V2_CID`（当前活跃 Schema 切换至 v2）。

---

## TC-02.3：校验升级前历史行仍受 v1 封闭约束

- **前置条件**：
  - 在 `upgradeEventSchema` 之前插入一条 v2 事件（`setCheckpointAcceptance`）。
- **具体输入数据／夹具**：
  ```jsonl
  {"at":"2026-12-04T08:00:00.000Z","eventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","idea":"202612031120fc2f","type":"created"}
  {"at":"2026-12-04T08:05:00.000Z","mode":"delegated","object":"technical-spec","type":"setCheckpointAcceptance"}
  {"at":"2026-12-04T08:10:00.000Z","eventSchemaCid":"<V2_CID>","fromEventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","type":"upgradeEventSchema"}
  ```
- **操作步骤**：
  1. 调用 `parseFlatEvents(bytes, IDEA_ID)`。
- **预期结果**：
  - 抛出
    `SilvermoonError`，`error.code === "events"`（升级记录不追溯豁免升级前的非法行）。

---

## TC-02.4：拒绝非法升级方向与重复升级

- **前置条件**：
  - 构造 4 组非法升级序列：
    - 夹具 A（降级 `v2 -> v1`）：首行 `V2_CID`，第 2 行
      `fromEventSchemaCid: V2_CID, eventSchemaCid: V1_CID`。
    - 夹具 B（同版本 `v1 -> v1`）：首行 `V1_CID`，第 2 行
      `fromEventSchemaCid: V1_CID, eventSchemaCid: V1_CID`。
    - 夹具 C（同版本重复升级 `v2 -> v2`）：首行 `V1_CID` → 合法 `v1 -> v2`
      → 第 3 行 `fromEventSchemaCid: V2_CID, eventSchemaCid: V2_CID`（以及首行
      `V2_CID` 后直接 `v2 -> v2`）。
    - 夹具 D（`fromEventSchemaCid` 与当前活跃 CID 不匹配）：首行 `V1_CID` → 合法
      `v1 -> v2` → 第 3 行
      `fromEventSchemaCid: V1_CID, eventSchemaCid: V2_CID`。
- **操作步骤**：
  1. 分别对夹具 A、B、C、D 调用 `parseFlatEvents(bytes, IDEA_ID)`。
- **预期结果**：
  - 四组夹具全部抛出 `SilvermoonError`，且 `error.code === "events"`。

---

## TC-02.5：校验升级记录格式与字段封闭

- **前置条件**：
  - 在合法 v1 首行后分别追加 4 类畸形 `upgradeEventSchema`：
    - 夹具 A（非 canonical JCS 键序，如 `type` 在 `at` 之前，或含多余空格）。
    - 夹具 B（非法 `at` 时间戳，如 `"2026-12-04T08:10:00Z"` 缺少毫秒，或
      `"2026-12-04T08:10:00.000+08:00"` 非 UTC）。
    - 夹具 C（缺失必填字段 `fromEventSchemaCid`）。
    - 夹具 D（包含未知附加字段 `"reason":"enable policy"`）。
- **操作步骤**：
  1. 分别对夹具 A、B、C、D 调用 `parseFlatEvents(bytes, IDEA_ID)`。
- **预期结果**：
  - 四组夹具全部抛出 `SilvermoonError`，`error.code === "events"`。

---

## TC-02.6：校验废弃态下的升级限制

- **前置条件**：
  - 夹具 A：v1 首行 → `abandon` → `upgradeEventSchema(v1 -> v2)`。
  - 夹具 B：v1 首行 → `abandon` → `resume` → `upgradeEventSchema(v1 -> v2)` →
    `setCheckpointAcceptance`。
- **具体输入数据／夹具**：
  - 夹具 A：
    ```jsonl
    {"at":"2026-12-04T08:00:00.000Z","eventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","idea":"202612031120fc2f","type":"created"}
    {"at":"2026-12-04T08:05:00.000Z","type":"abandon"}
    {"at":"2026-12-04T08:10:00.000Z","eventSchemaCid":"<V2_CID>","fromEventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","type":"upgradeEventSchema"}
    ```
  - 夹具 B：在 `abandon` 与 `upgradeEventSchema` 之间插入
    `{"at":"2026-12-04T08:08:00.000Z","type":"resume"}`，末尾追加
    `setCheckpointAcceptance`。
- **操作步骤**：
  1. 分别对夹具 A、B 调用 `parseFlatEvents(bytes, IDEA_ID)`。
- **预期结果**：
  - 夹具 A 抛出
    `SilvermoonError`，`error.code === "events"`（`Resume before recording lifecycle facts.`）。
  - 夹具 B 解析成功，`abandoned === false` 且
    `activeEventSchemaCid === V2_CID`。

---

## TC-02.7：校验历史不可变与身份保留

- **前置条件**：
  - 构造升级前 `previous: FlatIdea`（仅含 v1 `created`
    与若干 v1 事件，原始字节为 `prevBytes`）。
  - 构造升级后 `current: FlatIdea`（在 `prevBytes` 末尾纯追加
    `upgradeEventSchema(v1 -> v2)` 与 `setCheckpointAcceptance`，原始字节为
    `currBytes`）。
  - 另构造反例 `tampered: FlatIdea`（将首行 `created.eventSchemaCid` 改为
    `V2_CID`）。
- **操作步骤**：
  1. 调用 `verifyIdeaHistory(current, previous)`。
  2. 核对 `Buffer.compare(currBytes.subarray(0, prevBytes.length), prevBytes)`。
  3. 调用 `verifyIdeaHistory(tampered, previous)`。
- **预期结果**：
  - `verifyIdeaHistory(current, previous)`
    不抛错通过；`current.bootstrap.eventSchemaCid === V1_CID === previous.bootstrap.eventSchemaCid`；原始 UTF-8 字节前缀完全一致。
  - `verifyIdeaHistory(tampered, previous)` 抛出
    `SilvermoonError`，`error.code === "identity"`。

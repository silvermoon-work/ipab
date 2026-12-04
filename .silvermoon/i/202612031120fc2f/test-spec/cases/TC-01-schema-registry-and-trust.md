# TC-01：多版本 Schema 信任与 `trustedEventSchemas()` 有序清单

## 范围与代码映射

- **对应
  `test-scope/Spec.md`**：`实现测试 > describe: @silvermoon-work/silvermoon-core > describe: 多版本 Schema 信任与 trustedEventSchemas() 有序清单`
- **映射代码测试位置**：`silvermoon/core/test/core-unit.test.ts`（`describe("trusted event schemas")`）
- **目标执行命令**：`pnpm --filter @silvermoon-work/silvermoon-core test`

## 公共夹具与约定

- 冻结的 v1 Schema CID 常量：
  `LEGACY_V1_CID = "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4"`
- 当前 v2 Schema CID 常量：由
  `computeRawCidV1(Buffer.from(jcs(eventSchemaV2), "utf8"))` 导出为
  `eventSchemaCid`（下文记为 `<V2_SCHEMA_CID>`）
- 合法 Idea ID 样例：`IDEA_ID = "202612031120fc2f"`
- 合法 UTC 毫秒时间戳：`T0 = "2026-12-04T08:00:00.000Z"`、`T1 = "2026-12-04T08:05:00.000Z"`
- 非法未知 CID 样例：`UNKNOWN_CID = "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`
  与 `"bwrongcid"`

---

## TC-01.1：校验冻结的 `eventSchemaV1` 与 `legacyEventSchemaCid`

- **前置条件**：
  - 导入 `@silvermoon-work/silvermoon-core` 的
    `eventSchemaV1`、`legacyEventSchemaCid`、`jcs`、`computeRawCidV1`。
- **具体输入数据／夹具**：
  - `eventSchemaV1` 对象及其 canonical JCS UTF-8 字节
    `Buffer.from(jcs(eventSchemaV1), "utf8")`。
- **操作步骤**：
  1. 提取 `eventSchemaV1.anyOf` 中所有分支的 `properties.type.const` 集合。
  2. 计算 `computeRawCidV1(Buffer.from(jcs(eventSchemaV1), "utf8"))`。
  3. 检查每个分支均包含 `additionalProperties: false`。
- **预期结果**：
  - `eventSchemaV1.anyOf`
    仅包含且精确包含既有 7 种事件：`created`、`submit`、`accept`、`setAlias`、`setLanguage`、`abandon`、`resume`（不含
    `setCheckpointAcceptance` 与 `upgradeEventSchema`）。
  - 所有分支均为封闭对象（`additionalProperties === false`）。
  - `legacyEventSchemaCid === "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4"`
    且与实时计算的 `computeRawCidV1` 字节哈希完全相等。

---

## TC-01.2：校验 `eventSchemaV2` 与 `eventSchemaCid`

- **前置条件**：
  - 导入
    `eventSchema`、`eventSchemaV2`、`eventSchemaBytes`、`eventSchemaCid`、`legacyEventSchemaCid`、`jcs`、`computeRawCidV1`、`STAGE_IDS`。
- **具体输入数据／夹具**：
  - `eventSchemaV2` 对象与 `eventSchemaBytes()` 返回字节。
- **操作步骤**：
  1. 校验 `eventSchema === eventSchemaV2`。
  2. 提取 `eventSchemaV2.anyOf` 的事件类型集合，分别检查
     `setCheckpointAcceptance` 与 `upgradeEventSchema` 分支的
     `required`、`properties` 与 `additionalProperties`。
  3. 计算 `computeRawCidV1(eventSchemaBytes())` 与
     `computeRawCidV1(Buffer.from(jcs(eventSchemaV2), "utf8"))`。
- **预期结果**：
  - `eventSchemaV2.anyOf` 包含 9 个封闭分支：既有 7 种 +
    `setCheckpointAcceptance` + `upgradeEventSchema`。
  - `setCheckpointAcceptance` 分支：`additionalProperties === false`，`required`
    精确为 `["at", "mode", "object", "type"]`，`mode` 允许 `null` /
    `"consensus"` / `"delegated"`，`object` 精确覆盖全部 7 个 `STAGE_IDS`。
  - `upgradeEventSchema` 分支：`additionalProperties === false`，`required`
    精确为 `["at", "eventSchemaCid", "fromEventSchemaCid", "type"]`。
  - `eventSchemaCid` 等于 `computeRawCidV1(eventSchemaBytes())`，且
    `eventSchemaCid !== legacyEventSchemaCid`。

---

## TC-01.3：校验 `TRUSTED_EVENT_SCHEMA_LIST` 与 `trustedEventSchemas()`

- **前置条件**：
  - 导入
    `TRUSTED_EVENT_SCHEMA_LIST`、`TRUSTED_EVENT_SCHEMAS`、`trustedEventSchemas`、`legacyEventSchemaCid`、`eventSchemaCid`、`computeRawCidV1`。
- **具体输入数据／夹具**：
  - 调用 `const listA = trustedEventSchemas();` 与
    `const listB = trustedEventSchemas();`。
- **操作步骤**：
  1. 检查 `TRUSTED_EVENT_SCHEMA_LIST`
     的长度、元素顺序与冻结状态（`Object.isFrozen`）。
  2. 对每项计算 `computeRawCidV1(entry.bytes)` 并核对 `entry.cid` 与
     `entry.localName`。
  3. 篡改 `listA[0].bytes[0] ^= 0xff`，随后对比 `listB[0].bytes[0]` 与
     `TRUSTED_EVENT_SCHEMA_LIST[0].bytes[0]`。
  4. 将 `TRUSTED_EVENT_SCHEMA_LIST` 映射为 `[cid, version]` 键值对并与
     `TRUSTED_EVENT_SCHEMAS` 逐项比对。
- **预期结果**：
  - 清单长度为 2，严格按版本升序排列：`[0]` 为
    `version: "v1"`、`cid: legacyEventSchemaCid`、`localName: ".silvermoon/schemas/events/v1"`；`[1]`
    为
    `version: "v2"`、`cid: eventSchemaCid`、`localName: ".silvermoon/schemas/events/v2"`。
  - 每项 `computeRawCidV1(entry.bytes) === entry.cid`。
  - 修改 `listA[0].bytes` 不污染 `TRUSTED_EVENT_SCHEMA_LIST` 或
    `listB`（验证返回独立字节副本）。
  - `TRUSTED_EVENT_SCHEMAS.size === TRUSTED_EVENT_SCHEMA_LIST.length` 且所有
    `cid -> version` 映射完全一致（单一真相源）。

---

## TC-01.4：拒绝未知 `eventSchemaCid`

- **前置条件**：
  - 导入 `parseFlatEvents`、`legacyEventSchemaCid`、`SilvermoonError`。
- **具体输入数据／夹具**：
  - 夹具 A（首行 `created` 携带未知 CID）：
    ```jsonl
    {
      "at": "2026-12-04T08:00:00.000Z",
      "eventSchemaCid": "bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "idea": "202612031120fc2f",
      "type": "created"
    }
    ```
  - 夹具 B（首行 `created` 携带非法格式 CID `"bwrongcid"`）：
    ```jsonl
    {
      "at": "2026-12-04T08:00:00.000Z",
      "eventSchemaCid": "bwrongcid",
      "idea": "202612031120fc2f",
      "type": "created"
    }
    ```
  - 夹具 C（首行合法 v1，第 2 行 `upgradeEventSchema` 指向未知目标 CID）：
    ```jsonl
    {"at":"2026-12-04T08:00:00.000Z","eventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","idea":"202612031120fc2f","type":"created"}
    {"at":"2026-12-04T08:05:00.000Z","eventSchemaCid":"bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","fromEventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","type":"upgradeEventSchema"}
    ```
- **操作步骤**：
  1. 分别对夹具 A、B、C（均以 `\n` 结尾的 UTF-8 `Uint8Array`）调用
     `parseFlatEvents(source, IDEA_ID)`。
- **预期结果**：
  - 夹具 A、B、C 均抛出 `SilvermoonError`，且错误码严格为
    `error.code === "schema-trust"`。
  - 不发生静默降级、不放行未注册 CID。

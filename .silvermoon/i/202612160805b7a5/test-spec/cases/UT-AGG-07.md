# UT-AGG-07：渐进披露载荷边界

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

准备包含完整复杂 JSON Schema（`description` 长度 >
240 字符）、长描述 App（`description` > 240 字符，且含
`author`/`license`/`icon`/`i18n`/`sourceCid`/`embedCapability`）以及带完整
`SKILL.md` 正文的 Type Skill 的 Swarm 夹具。

## 操作步骤

1. 调用聚合器获取列表级结果（`app_list` 与 `binding_list`）。
2. 调用聚合器获取详查级结果（`app_inspect` 与 `binding_inspect`）。
3. 检查两级返回结构的字段集合、描述长度与正文内容。

## 预期结果

1. 列表级结果**不包含**完整 JSON Schema（无 `bundleType`/`schema` 原文）与
   `SKILL.md` 正文；超过 240 字符的 `description` / `schemaDescription`
   被截断并追加 `…`。
2. `app_inspect` 返回未截断 `description` 及
   `author`、`license`、`icon`、`i18n`、`sourceCid`、`embedCapability`。
3. `binding_inspect` 返回完整解码的 `bundleType: { contentType, schema }`，且
   `skill` 包含指向 `skill_get` / `ipab skill show` 的 `getHint`。

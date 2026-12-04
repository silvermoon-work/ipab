# Silvermoon Idea 模板

用于创建新的 Silvermoon Idea 目录骨架，生成规范的 `events.jsonl`（单行
canonical JCS UTF-8 JSON，LF 结尾）与 7 个平级阶段目录及其入口模板（前 5
个规格阶段为 `Spec.md`，其中 `technical-spec` 配套 `Supplemental.md`，
`test-spec` 为索引并配套独立用例模板 `cases/TC-01.md`；后 2
个交付记录阶段为 `Ledger.md`）。

## 参数

- `name`（必填）：Idea ID，格式为 `YYYYMMDDHHmm` + 4 位小写十六进制字符（例如
  `202612022200abcd`），写入 `events.jsonl` 的 `idea` 字段。
- `at`（必填）：UTC ISO-8601 创建时间（例如 `2026-12-02T22:00:00.000Z`）。
- `language`（可选，默认 `zh-CN`）：内容语言标签；传空字符串时省略该字段。
- `eventSchemaCid`（可选，默认
  `bafkreigevpzjuqsea7flnod4thcpkazyq26uzjurq6dxpj6jsotxpgw46e`）：事件 Schema
  CID。
- `description`（可选，默认 `""`）：模板标准描述参数。

## 渲染示例

```sh
ipab templates render <template-path-or-cid> <idea-id> .silvermoon/i/<idea-id> \
  --param at=2026-12-02T22:00:00.000Z
```

如需指定其他语言或省略 `language` 覆盖：

```sh
ipab templates render <template-path-or-cid> <idea-id> .silvermoon/i/<idea-id> \
  --param at=2026-12-02T22:00:00.000Z \
  --param language=en-US
```

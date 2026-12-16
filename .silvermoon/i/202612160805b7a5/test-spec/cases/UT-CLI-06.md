# UT-CLI-06：`ipab binding inspect`

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

准备测试 Swarm 中的自定义 `schemaCid`、对应 Bundle（CID / `ipab://` URI
/ 本地路径）以及 `builtin://schema/<name>`，配置默认 App、备选 App 与 Type
Skill。

## 操作步骤

1. 分别以 `builtin://schema/<name>`、精确 `schemaCid` 与 Bundle 引用执行
   `ipab binding inspect <TARGET_OR_SCHEMA>`。
2. 追加 `--json` 与 `--refresh` 执行 `ipab binding inspect <schemaCid> --json`。

## 预期结果

1. 人类输出完整展示类型元数据、完整 JSON Schema、默认绑定、备选 App 列表及 Type
   Skill 摘要（含获取完整指引的提示）。
2. `--json` 输出与 `BindingInspectResult` 完全同构（含完整解码
   `bundleType`），退出码为 `0`。

# UT-CLI-02：`ipab app inspect <APP>`

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

准备已登记的 `ipab/apps/md-editor`（及其 `appCid`、`ipab://`
URI）以及一个本地 App Bundle 目录／`.car` 文件。

## 操作步骤

1. 分别对 App 名称、CID、`ipab://` URI 与本地路径／`.car` 执行
   `ipab app inspect <APP>`。
2. 追加 `--json`（及 `--refresh`）执行 `ipab app inspect md-editor --json`。

## 预期结果

1. 四类输入均成功解析，人类输出展示标题、版本、描述、静态模式／能力／标签、路径以及完整支持类型表（含默认绑定标记）。
2. `--json` 输出严格符合 `AppInspectResult` 结构，退出码为 `0`。

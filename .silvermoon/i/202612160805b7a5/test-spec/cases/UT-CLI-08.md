# UT-CLI-08：`--help` 命令树与选项快照

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

准备基于 `apps/cli/src/cli-spec.ts` 的 CLI 帮助渲染与快照测试环境。

## 操作步骤

1. 执行 `ipab --help` 与 `ipab app --help`，以及
   `ipab app list|inspect|set|rm --help`。
2. 执行 `ipab binding --help`，以及
   `ipab binding list|resolve|inspect|set --help`。
3. 核对帮助输出与规格定义及快照。

## 预期结果

1. 顶层 L4 命令树包含 `app` 组（摘要
   `Manage and discover Apps in Swarms`）及 4 个子命令
   `list`、`inspect`、`set`、`rm`。
2. `ipab binding` 帮助包含新增 `inspect` 子命令、`binding list` 的 `-q/--query`
   / `--all` / `--refresh | --no-refresh` 选项，以及 `binding set` 支持
   `ipab/apps/<NAME>` 的说明。
3. 全部帮助文本与快照精确匹配。

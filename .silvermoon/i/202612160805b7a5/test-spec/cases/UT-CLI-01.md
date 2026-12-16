# UT-CLI-01：`ipab app list`

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

准备已登记多个 App（含 `both`/`apps`/`registry-only`、带 `discovery.mode`
与默认绑定计数）的测试 Swarm 与 CLI 执行器。

## 操作步骤

1. 执行 `ipab app list`，检查人类可读表格输出列头与行内容。
2. 执行 `ipab app list -q "<关键词>"` 与 `ipab app list --query "<关键词>"`。
3. 执行 `ipab app list --refresh --json` 与
   `ipab app list --no-refresh --json`，比对 JSON 输出与
   `POST /v1/swarms/apps/list` 响应结构。

## 预期结果

1. 人类可读表格包含
   `NAME`、`TITLE`、`MODE`、`TYPES (DEFAULT)`、`SOURCE`、`CID`（短 CID）列且排序稳定。
2. `-q`/`--query` 准确按多词元 AND 过滤。
3. `--refresh` / `--no-refresh` 正确透传至 Daemon API，`--json` 输出与 Daemon
   API 响应完全同构，退出码为 `0`。

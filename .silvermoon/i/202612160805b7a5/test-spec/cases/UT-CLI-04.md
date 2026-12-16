# UT-CLI-04：`ipab binding list` 兼容与增强

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

在测试 Swarm 中准备 1 个已设默认绑定的类型 `S1`
与 1 个仅由候选 App 支持但未绑定的类型 `S2`（均含可读元数据和 Type Skill）。

## 操作步骤

1. 执行 `ipab binding list`（默认选项）与 `ipab binding list --all`。
2. 执行 `ipab binding list --all -q "<关键词>"` 与
   `ipab binding list --refresh`。
3. 执行 `ipab binding list --json` 与
   `ipab binding list --all --json`，校验外层与条目结构。

## 预期结果

1. 默认 `onlyBound: true` 仅列 `S1`；传 `--all` 时 `onlyBound: false`
   同时展示未绑定候选类型 `S2`；人类表格包含
   `TYPE / SCHEMA`、`DEFAULT APP`、`CANDIDATES`、`SKILL` 列。
2. `-q`/`--query` 准确过滤匹配类型。
3. `--json` 严格保持既有 `{ swarms: [{ configUrl, items: [...] }] }`
   外壳及每条的 `schemaCid` / `appCid`（未绑定为 `null`）字段，并增量补充
   `schema`、`defaultApp`、`candidateApps`、`skill`、`metadataAvailable`。

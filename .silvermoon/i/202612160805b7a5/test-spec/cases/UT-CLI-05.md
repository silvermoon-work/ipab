# UT-CLI-05：`ipab binding resolve` 兼容增强

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

在测试 Swarm 中配置带默认绑定、备选 App 与 Type Skill 的 `schemaCid`
及对应数据 Bundle `target`，另准备一个未绑定类型的 `schemaCid`。

## 操作步骤

1. 分别对已绑定 `schemaCid`、`target` 与未绑定 `schemaCid` 执行
   `ipab binding resolve <TARGET_OR_SCHEMA>`。
2. 追加 `--json` 重复执行并核对退出码与 JSON 字段。

## 预期结果

1. 参数解析与既有退出码语义（含未找到绑定时的非零退出码或内建回退）保持完全兼容。
2. 人类输出与 `--json` 均保留既有
   `target`、`schemaCid`、`appCid`、`source`、`builtinDefault`，并增量展示可读摘要、`defaultApp`、`schema`、`candidateApps`
   与 `skill`。

# UT-CLI-07：`ipab binding set` 名称引用

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

在两个测试 Swarm 中登记 `ipab/apps/md-editor`，准备目标 `schemaCid`。

## 操作步骤

1. 执行 `ipab binding set <schemaCid> md-editor`（直接传入 App 名称而非 CID）。
2. 通过多 `--swarm` 参数执行批量绑定并附加 `--replace` 与 `--json`：
   `ipab binding set <schemaCid> md-editor --swarm <s1> --swarm <s2> --replace --json`。
3. 传入不存在的 App 名称执行 `ipab binding set <schemaCid> missing-app`。

## 预期结果

1. `<APP>` 成功解析 `ipab/apps/md-editor` 对应的 App CID 并写入
   `${bindingPath}/${schemaCid}`。
2. 多 Swarm 批量绑定、`--replace` 与 `--json` 输出结构与既有行为 100% 兼容。
3. 不存在的 App 名称返回明确 `NOT_FOUND` 错误与非零退出码。

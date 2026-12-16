# UT-CLI-03：`ipab app set` 与 `ipab app rm`

- 目标测试文件：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

准备两个合法 App（`cidA`、`cidB`）、一个非 `node-app.v1` Bundle
CID，以及一条引用 `cidB` 的默认绑定。

## 操作步骤

1. 执行 `ipab app set editor <nonAppCid>` 与
   `ipab app set editor <cidA> --replace --expect <cidA>`。
2. 执行 `ipab app set editor <cidA>`，再不带 `--replace` 执行
   `ipab app set editor <cidB>`，随后带 `--replace` 成功更新为 `<cidB>`。
3. 执行 `ipab app rm editor --expect <wrongCid>`，再执行
   `ipab app rm editor --expect <cidB>`（及 `--json` 变体）。

## 预期结果

1. 非法 App Bundle 与 `--replace`/`--expect` 互斥均失败且退出码为 `2`。
2. 无 `--replace` 覆盖异 CID 与 `--expect` 不匹配均失败且退出码为 `3`。
3. 合法 `set` 与 `rm` 退出码为 `0`；删除仍被默认绑定引用的 `editor`
   时，人类输出打印明确 `Warning:` 提示，`--json` 包含 `referencedByBindings` 与
   `warning`。

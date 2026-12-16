# UT-APPSTORE-03：幂等、`--replace` 与 `--expect` CAS 控制

- 目标测试文件：`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts`

## 前置条件

准备两个不同 CID 的合法 `node-app.v1` App
Bundle（`cidA`、`cidB`）及已初始化的 Local 与 Hub Swarm。

## 操作步骤

1. 首次调用 `app_set(name="editor", cid=cidA)` 完成登记。
2. 不传 `replace`/`expect`，再次调用 `app_set(name="editor", cid=cidA)`。
3. 不传 `replace`/`expect`，调用 `app_set(name="editor", cid=cidB)`。
4. 传入 `replace: true` 调用 `app_set(name="editor", cid=cidB)`；随后分别以错误
   `expect: cidA` 与正确 `expect: cidB` 调用
   `app_set(name="editor", cid=cidA)`。
5. 同时传入 `replace: true` 与 `expect: cidA` 调用 `app_set`。

## 预期结果

1. 首次写入成功（`updated: true`）；同 CID 重复写入幂等 no-op（`updated: false`）。
2. 未传 `replace` 覆盖不同 CID 被拒绝，返回 `EDIT_CONFLICT`（exitCode `3`）。
3. `replace: true` 与匹配 `expect` 均成功更新；不匹配 `expect` 返回
   `EDIT_CONFLICT` / `PATH_CONFLICT`（exitCode `3`）。
4. 同时传入 `replace` 与 `expect` 返回 `VALIDATION_ERROR`（exitCode `2`）。

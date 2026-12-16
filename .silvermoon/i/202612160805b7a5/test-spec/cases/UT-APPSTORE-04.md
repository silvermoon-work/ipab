# UT-APPSTORE-04：`app_rm` 绑定引用提示

- 目标测试文件：`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts`

## 前置条件

在 Local 与 Hub Swarm 中登记 `ipab/apps/editor`（指向 `cidA`）与
`ipab/apps/viewer`（指向
`cidB`），并将两个 Schema（`schema1`、`schema2`）的默认绑定指向 `cidA`，`cidB`
无任何默认绑定引用。

## 操作步骤

1. 传入不匹配的 `expect` 调用 `app_rm("editor")`；随后传入正确 `expect: cidA`
   调用 `app_rm("editor")`。
2. 调用 `app_rm("viewer")`。
3. 核查 `${meta.appPath}` 与 `${meta.bindingPath}` 目录剩余条目。

## 预期结果

1. 不匹配 `expect` 返回冲突错误（exitCode `3`），条目未被删除。
2. 删除 `editor` 成功移除 `${meta.appPath}/editor`，但
   `${meta.bindingPath}/schema1` 与 `schema2`
   **均被保留**（不静默删除），响应返回去重排序后的
   `referencedByBindings: [schema1, schema2]` 与含 `ipab binding set` /
   `ipab binding rm` 引导的明确 `warning`。
3. 删除未被绑定的 `viewer` 返回 `referencedByBindings: []`、`warning: null`。

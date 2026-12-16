# UT-MCP-03：`app_set` 与 `app_rm` 管理闭环

- 目标测试文件：`apps/cli/test/daemon-mcp-tools.test.ts`

## 前置条件

在测试 Swarm 中准备两个合法 `node-app.v1` App CID（`cidA`、`cidB`）及一条将
`schema1` 默认绑定到 `cidB` 的关联。

## 操作步骤

1. 调用 `app_set({ name: "notes", appRef: cidA })` 完成首次登记。
2. 不传 `replace`/`expectCid` 尝试用 `cidB` 覆盖，随后分别用 `replace: true` 与
   `expectCid` 更新。
3. 调用 `app_rm({ name: "notes" })` 移除该 App（同时测试带错误 `expectCid`
   的冲突情形）。

## 预期结果

1. `app_set` 首次登记返回
   `{ swarm, name, path, cid: cidA, updated: true, app }`；无 `replace`
   覆盖异 CID 失败；`replace: true` / 匹配 `expectCid` 更新成功。
2. `app_rm` 传入错误 `expectCid` 被拒绝；正常移除返回
   `{ swarm, name, path, removedCid: cidB, referencedByBindings: [schema1], warning }`，且
   `warning` 非空提示该 CID 仍被默认绑定引用。

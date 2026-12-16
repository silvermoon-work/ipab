# UT-MCP-05：`binding_inspect` 渐进披露详查

- 目标测试文件：`apps/cli/test/daemon-mcp-tools.test.ts`

## 前置条件

在测试 Swarm 中准备带默认绑定、候选 App 与 Type Skill 的自定义
`schemaCid`、一个对应 Bundle `target`（CID 或 `ipab://`
URI），以及内建 Schema 引用 `builtin://schema/<name>`。

## 操作步骤

1. 分别仅传 `schemaCid`、仅传 `target`（Bundle 引用）以及传
   `builtin://schema/<name>` 调用 MCP 工具 `binding_inspect`。
2. 同时省略 `schemaCid` 与 `target`，以及同时传入 `schemaCid` 与 `target` 调用
   `binding_inspect`。

## 预期结果

1. 合法调用均返回 `BindingInspectResult`，包含完整解码的
   `bundleType: { contentType, schema }`、`defaultApp`、`candidateApps`、`builtinDefault`
   与含 `getHint` 的 `skill` 摘要。
2. 二者均缺或同时传入均被二选一校验拒绝并返回明确校验错误。

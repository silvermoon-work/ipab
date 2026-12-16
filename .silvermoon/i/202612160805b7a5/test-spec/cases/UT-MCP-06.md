# UT-MCP-06：`app_resolve` 与 `app_associate` 兼容增强

- 目标测试文件：`apps/cli/test/daemon-mcp-tools.test.ts`

## 前置条件

在测试 Swarm 中登记 `ipab/apps/md-editor`，并准备支持同一 `schemaCid`
的备选 App、对应 Type Skill 以及数据 Bundle `target`。

## 操作步骤

1. 调用
   `app_associate({ action: "set", schemaCid, appRef: "md-editor" })`，通过 App 名称设置默认绑定。
2. 分别以 `schemaCid` 与 `target` 调用 `app_resolve`。
3. 调用 `app_associate({ action: "remove", schemaCid })` 移除默认绑定。

## 预期结果

1. `app_associate` 支持按 `ipab/apps/<name>` 解析并设置默认绑定，返回保留
   `{ schemaCid, appCid, updated: true }`；移除时返回
   `{ schemaCid, updated: true }`。
2. `app_resolve`
   保留既有字段（`target`、`schemaCid`、`appCid`、`appName`、`source`），`appName`
   优先可读名称，并增量补充
   `appTitle`、`appDescription`、`schema`、`defaultApp`、`candidateApps`、`skill`、`builtinDefault`、`metadataAvailable`。

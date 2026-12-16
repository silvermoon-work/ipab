# UT-MCP-01：`app_list` 增强与向后兼容

- 目标测试文件：`apps/cli/test/daemon-mcp-tools.test.ts`

## 前置条件

启动带测试 Swarm（已登记多个 App、默认绑定与 `discovery` 元数据）的 Daemon
MCP 测试宿主。

## 操作步骤

1. 调用 MCP 工具 `app_list`（不带 `query`），检查顶层字段与 `apps[]` 结构。
2. 传入 `query` 参数调用 `app_list`，验证按关键词过滤结果。
3. 传入未知属性检验 `inputSchema` 的 `additionalProperties: false` 约束。

## 预期结果

1. 响应保留既有向后兼容字段：`swarm`、`apps[].name`、`apps[].cid`、`apps[].supportedSchemas`、`apps[].associations`。
2. 响应新增并准确透出：`appPath`、`bindingPath`、`apps[].appName`、`apps[].appNames`、`apps[].source`、`apps[].title`、`apps[].description`、`apps[].version`、`apps[].discovery`、`apps[].discoveryStatus`、`apps[].defaultForSchemas`、`apps[].supportedTypes`、`apps[].metadataAvailable`。
3. 传入 `query` 精确按多词元 AND 过滤；传入未知参数被 Schema 拒绝。

# UT-MCP-02：`app_inspect` 详查

- 目标测试文件：`apps/cli/test/daemon-mcp-tools.test.ts`

## 前置条件

在测试 Swarm 中登记带有 `author`、`license`、`icon`、`i18n`、`discovery`
与多支持类型的 App（`ipab/apps/md-editor`，对应 `appCid` 与 `ipab://` URI）。

## 操作步骤

1. 分别以 `app: "md-editor"`（`appName`）、`app: "ipab://..."`（URI）与
   `app: "<appCid>"`（精确 CID）调用 MCP 工具 `app_inspect`。
2. 省略必填 `app` 参数或传入不存在的 App 名称调用 `app_inspect`。

## 预期结果

1. 三种合法输入均返回一致的 `AppInspectResult`，包含 `swarm`、`alias` 与完整
   `app`
   详情（`path`、`author`、`license`、`icon`、`i18n`、`sourceCid`、`embedCapability`、`discovery`、未截断
   `description`、`supportedTypes` 含 `isDefault` 与
   `skill`、`defaultForSchemas`）。
2. 缺少 `app` 被 `inputSchema` 拒绝；不存在的 App 返回明确 `NOT_FOUND` 错误。

# UT-DISC-04：`readDiscoveryDeclaration` 三态解析

- 目标测试文件：`apps/cli/test/app-discovery.test.ts`

## 前置条件

准备以下 5 类 App Bundle 夹具：含合法
`resources/ipab-discovery.v1.json`、不含该文件、含非法 JSON/错误
`version`/未知字段、文件大小超过 8 KiB、存在同名目录前缀
`resources/ipab-discovery.v1.json/`。

## 操作步骤

1. 依次对上述 5 类 App Bundle 调用 `readDiscoveryDeclaration(bundle, signal)`。
2. 将缺失与损坏 Sidecar 的 App Bundle 放入目录聚合流程，检查条目级
   `metadataAvailable`、`discoveryStatus` 与 `discovery` 字段。

## 预期结果

1. 合法文件返回 `{ status: "declared", discovery: AppStaticDiscovery }`。
2. 缺失文件且无同名目录返回 `{ status: "missing", discovery: null }`。
3. 非法 JSON、错误版本、未知字段、超 8 KiB 或同名目录均返回
   `{ status: "invalid", discovery: null }`，不抛未捕获异常。
4. 缺失或损坏 Sidecar 均不拉低 App 条目的 `metadataAvailable`（仍为
   `true`），不阻断发现列表。

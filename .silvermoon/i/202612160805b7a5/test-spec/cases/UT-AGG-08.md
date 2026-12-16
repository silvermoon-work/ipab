# UT-AGG-08：离线／缺块降级隔离

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

在同一 Swarm 中登记两个 App：`good-app`（本地块完整）与 `missing-app`（对应
`appCid` 块在本地存储中缺失或触发 `NOT_FOUND` /
`HUB_UNAVAILABLE`），另准备一个指向非 `node-app.v1` 块的 `corrupt-app`。

## 操作步骤

1. 在离线／缺块状态下调用聚合器生成 `app_list` 与 `binding_list`。
2. 检查三条记录的字段值以及整体调用是否抛出异常。

## 预期结果

1. 聚合器不抛错，`good-app` 完整展示且 `metadataAvailable: true`。
2. `missing-app` 保留在列表中，标注
   `metadataAvailable: false`、`degradedReason: "BLOCKS_UNAVAILABLE"`、`title: null`、`name: "missing-app"`、`supportedTypes: []`、`discovery: null`。
3. `corrupt-app` 保留在列表中，标注
   `metadataAvailable: false`、`degradedReason: "INVALID_APP_BUNDLE"`，互不阻断其他条目。

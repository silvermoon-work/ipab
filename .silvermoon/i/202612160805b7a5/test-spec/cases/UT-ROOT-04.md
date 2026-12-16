# UT-ROOT-04：Hub `v: 8` 初始化

- 目标测试文件：`apps/hub/test/server.test.ts`

## 前置条件

在临时空目录中准备 `@ipab/hub` 测试配置，导入 `initHub`、`openBundle` 与
`parseSwarmRootState`。

## 操作步骤

1. 调用 `initHub` 初始化全新 Hub 实例并获取返回的 `fsRootCid`。
2. 从 Hub 块存储中打开 `fsRootCid` 对应的 Root Bundle，读取
   `.bundle-type.yaml`（或 `schemaKey`）与 `entry.json`。
3. 使用 `parseSwarmRootState` 解析 `entry.json` 内容。

## 预期结果

1. Root Bundle 的 Schema CID 等于
   `swarmRootSchema.cid.toString()`（`v: 8`）且校验状态为 `validated`。
2. `entry.json` 包含
   `v: 8`、`appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`、`skillPath: "ipab/skills"`、`templatePath: "ipab/templates"`
   及合法 `configUrl`。

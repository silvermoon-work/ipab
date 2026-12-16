# UT-DISC-01：`node-app.v1` Schema CID 不变性

- 目标测试文件：`apps/cli/test/app-discovery.test.ts`

## 前置条件

准备基础 `ipab.yaml` App 源码目录，记录现有 `node-app.v1` canonical Schema
CID（`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`）。

## 操作步骤

1. 校验导出 `appSchemaCid.toString()` 是否与基线 CID 一致。
2. 分别使用不含 `discovery` 与含完整 `discovery` 字段的 `ipab.yaml` 执行
   `buildApp`，打开产出的 App Bundle 检查 `schemaKey`、`validation.status` 与
   `app.json` 内容。
3. 尝试向 `app.json` 直接注入 `discovery` 字段并执行 `node-app.v1` Schema 校验。

## 预期结果

1. `appSchemaCid.toString()` 严格等于
   `bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`。
2. 携带 `discovery` 构建出的 App Bundle 仍通过 `node-app.v1` 校验，`app.json`
   不含 `discovery` 字段。
3. 向 `app.json` 直接添加 `discovery` 字段被 `additionalProperties: false`
   拒绝。

# UT-ROOT-02：`v: 7` Schema CID 不变性与联合解析

- 目标测试文件：`packages/bundle/test/swarm-state.test.ts`

## 前置条件

导入 `@ipab/bundle` 导出的
`legacyV7SwarmRootType`、`legacyV7SwarmRootSchema`、`swarmRootSchema`、`parseSwarmRootState`
及记录的原 `v: 7` canonical Schema CID 基线。

## 操作步骤

1. 比对 `legacyV7SwarmRootSchema.cid.toString()` 与存量 `v: 7` Schema canonical
   CID 基线，并确认其与 `swarmRootSchema.cid.toString()`（`v: 8`）不同。
2. 分别向 `parseSwarmRootState` 传入合法 `LegacyV7SwarmRootState`（`v: 7` +
   `configUrl`/`templatePath`/`registryPath`/`skillPath`）与合法
   `SwarmRootStateV8`（`v: 8`）。
3. 传入未知版本（如 `v: 6`、`v: 9`、`v: "8"`）以及 `v: 7` 却混入
   `appPath`/`bindingPath` 的混合对象。

## 预期结果

1. `legacyV7SwarmRootSchema.cid.toString()` 与存量 `v: 7` canonical
   CID 逐字符一致。
2. `parseSwarmRootState` 正确接受并区分返回 `v: 7` 与 `v: 8` 联合类型对象。
3. 未知版本及 `v: 7`/`v: 8` 字段混用输入均抛出错误。

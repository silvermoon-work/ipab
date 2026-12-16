# UT-ROOT-03：`resolveSwarmRootPaths` 路径归一化

- 目标测试文件：`packages/bundle/test/swarm-state.test.ts`

## 前置条件

导入 `resolveSwarmRootPaths`、`DEFAULT_SWARM_APP_PATH`，准备自定义与默认路径的
`SwarmRootStateV8` 和 `LegacyV7SwarmRootState` 对象各一份。

## 操作步骤

1. 对默认与自定义目录的 `SwarmRootStateV8` 调用 `resolveSwarmRootPaths(state)`。
2. 对默认（`registryPath: "ipab/registry"`）与自定义 `registryPath`（如
   `"custom/reg"`）的 `LegacyV7SwarmRootState` 调用
   `resolveSwarmRootPaths(state)`。

## 预期结果

1. `v: 8` 输入返回
   `rootVersion: 8`，`appPath`、`bindingPath`、`skillPath`、`templatePath`
   与声明值一致，且 `registryPath === bindingPath`。
2. `v: 7` 输入返回 `rootVersion: 7`，`bindingPath` 与 `registryPath` 均等于原
   `state.registryPath`，`appPath` 自动回退为
   `DEFAULT_SWARM_APP_PATH`（`"ipab/apps"`），`skillPath` 与 `templatePath`
   保持不变。

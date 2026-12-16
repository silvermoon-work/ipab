# UT-ROOT-01：`v: 8` 序列化与严格校验

- 目标测试文件：`packages/bundle/test/swarm-state.test.ts`

## 前置条件

导入 `@ipab/bundle` 导出的
`swarmRootType`、`swarmRootSchema`、`parseSwarmRootState`
及默认路径常量（`DEFAULT_SWARM_APP_PATH`、`DEFAULT_SWARM_BINDING_PATH`、`DEFAULT_SWARM_SKILL_PATH`、`DEFAULT_SWARM_TEMPLATE_PATH`）。

## 操作步骤

1. 校验默认路径常量值分别为
   `"ipab/apps"`、`"ipab/bindings"`、`"ipab/skills"`、`"ipab/templates"`。
2. 使用合法 `SwarmRootStateV8` 对象（含 `v: 8`、`configUrl` 与四目录字段）调用
   `parseSwarmRootState`，并按 `swarmRootType` Schema 校验序列化结果。
3. 参数化传入以下非法输入调用 `parseSwarmRootState`：
   - 缺少任意必需字段（如缺 `appPath` 或 `bindingPath`）；
   - 包含多余未知字段（如保留 `registryPath` 或附加 `extra: "x"`）；
   - 路径长度超过 196 字符、空串、含 `..` 或非法路径字符、`configUrl` 为空串。

## 预期结果

1. 合法 `v: 8` 对象解析成功并原样返回四目录字段，且通过 `swarmRootSchema`
   严格校验（`additionalProperties: false`）。
2. 所有缺失字段、多余字段、超长或非法路径／`configUrl`
   输入均抛出校验错误，无静默忽略或字段补全。

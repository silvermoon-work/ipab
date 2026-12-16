# UT-ROOT-06：新建 Local Swarm `v: 8` 行为

- 目标测试文件：`apps/cli/test/swarm-meta.test.ts`、`apps/cli/test/swarm.test.ts`

## 前置条件

准备隔离的临时状态目录与本地 Swarm 初始化环境。

## 操作步骤

1. 创建一个全新 Local Swarm，读取其 Root Bundle 的 `entry.json` 与 `schemaKey`。
2. 调用 `swarm_meta` 与 `swarm status` 查询该 Local Swarm 的元数据。
3. 验证 `parseSwarmMeta` 对 `v: 8` 形态（含 `appPath` + `bindingPath`）的解析与
   `isSwarmRootSchema` 对 `v: 8` Schema CID 的识别。

## 预期结果

1. 新建 Local Swarm 写入 `v: 8` Root Bundle，`entry.json` 含
   `appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`、`skillPath: "ipab/skills"`、`templatePath: "ipab/templates"`。
2. `swarm_meta` 与 `swarm status` 返回 `rootVersion: 8`、完整四目录以及兼容别名
   `registryPath === "ipab/bindings"`。
3. `isSwarmRootSchema` 返回
   `true`，UnixFS 根目录跳过保护文件与子树列举正常工作。

# UT-ROOT-07：存量 `v: 7` Local Swarm 零迁移读写

- 目标测试文件：`apps/cli/test/swarm-meta.test.ts`、`apps/cli/test/swarm.test.ts`

## 前置条件

构造一个使用
`legacyV7SwarmRootSchema`（`v: 7`、`registryPath: "ipab/registry"`、无
`appPath`）的存量 Local Swarm 夹具，并预置一条 `ipab/registry/<schemaCid>`
历史绑定与一个合法 `node-app.v1` App Bundle。

## 操作步骤

1. 读取该 Swarm 的 `swarm_meta` / `swarm status`，记录初始 Root Bundle
   `entry.json` 字节与 `schemaKey`。
2. 执行一次绑定写入（`setBinding`）与一次 App 登记（`setApp`），并分别列举绑定与 App 目录。
3. 再次读取 Root Bundle 的 `entry.json` 与 `schemaKey`。

## 预期结果

1. `swarm_meta` 返回
   `rootVersion: 7`、`bindingPath: "ipab/registry"`、`registryPath: "ipab/registry"`、`appPath: "ipab/apps"`。
2. 绑定写入落在 `ipab/registry/<schemaCid>`，App 登记自动落在
   `ipab/apps/<name>`，历史绑定与新 App 均可正常读取。
3. 原 `v: 7` Root Bundle 的 `schemaKey` 与 `entry.json` 未被改写为 `v: 8`。

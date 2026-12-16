# E2E-LOCAL-03：`v: 7` 零迁移升级兼容

- 目标验证流程：存量 `v: 7` Local Swarm 兼容端到端冒烟

## 前置条件

在隔离 `IPAB_STATE_DIR` 中预置一个使用 `v: 7` Root
Bundle（`registryPath: "ipab/registry"`、无 `appPath`）且已有历史
`ipab/registry/<schemaCid>` 绑定的存量 Local Swarm，并记录初始 Root Bundle
`schemaKey` 与 `entry.json` 内容。

## 操作步骤

1. 使用当前版本 CLI 执行 `ipab swarm status --json`、`ipab app list --json` 与
   `ipab binding list --json`。
2. 执行 `ipab app set new-viewer <viewerCid>` 登记一个新 App，再执行
   `ipab app list` 与 `ipab binding list --all`。
3. 检查操作后 Root Bundle 的 `schemaKey`、`entry.json` 以及目录分布。

## 预期结果

1. `swarm status` 报告
   `rootVersion: 7`、`bindingPath: "ipab/registry"`、`appPath: "ipab/apps"`。
2. 历史绑定 App 在 `ipab app list` 中以
   `source: "registry-only"`、`appName: null` 可见，历史默认绑定在
   `ipab binding list` 中正常展示。
3. 新登记 App 自动写入 `ipab/apps/new-viewer`，且原 `v: 7` Root
   Bundle 未被改写。

# UT-ROOT-08：Hub 在线／离线 `entry.json` 元数据读取

- 目标测试文件：`apps/cli/test/daemon-hub.test.ts`

## 前置条件

准备分别基于 `v: 8` Root Bundle、存量 `v: 7` Root Bundle 以及缺少 `entry.json`
仅含 `.ipab/meta` 的 Hub Swarm 测试夹具（含在线客户端与离线本地块缓存状态）。

## 操作步骤

1. 在线状态下分别对 `v: 8` Hub、`v: 7` Hub 与无 `entry.json` Hub 调用
   `daemon-hub` 的 `status()` 与 `resolveSwarmPaths()`。
2. 断开在线连接切换至离线状态（仅使用 `openOfflineVerifiedState`
   本地缓存），重复调用 `status()` 与 `resolveSwarmPaths()`。

## 预期结果

1. `v: 8` Hub 在线与离线均优先解析 `fsRootCid` 的 `entry.json`，返回
   `rootVersion: 8`、`appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`、`registryPath: "ipab/bindings"`（不再错误硬回退至
   `"ipab/registry"`）。
2. `v: 7` Hub 在线与离线均返回
   `rootVersion: 7`、`bindingPath: "ipab/registry"`、`appPath: "ipab/apps"`。
3. 仅当 `entry.json` 缺失或非 `SwarmRootState` 时才回退读取 `.ipab/meta`。

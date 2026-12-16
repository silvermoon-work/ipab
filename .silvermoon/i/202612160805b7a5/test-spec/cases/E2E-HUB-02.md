# E2E-HUB-02：Hub 离线降级与 `--refresh` 自愈

- 目标验证流程：本地 `@ipab/hub` 离线／缺块降级与恢复自愈冒烟

## 前置条件

承接 E2E-HUB-01 的隔离本地 Hub 与 Daemon 环境，Hub 中登记至少 2 个 App（`appA`
本地块已缓存，`appB` 本地块未缓存或已从本地块缓存移除）。

## 操作步骤

1. 停止本地 Hub 服务以模拟断网／离线状态。
2. 在离线状态下执行 `ipab app list --json` 与
   `ipab binding list --all --json`（以及 MCP `app_list` / `binding_list`）。
3. 重新启动本地 Hub 服务恢复在线连接。
4. 执行 `ipab app list --refresh --json` 与
   `ipab binding list --all --refresh --json`。

## 预期结果

1. 离线状态下命令与 MCP 调用不崩溃：`appA` 正常展示完整元数据，`appB`
   保留条目并标注
   `metadataAvailable: false`、`degradedReason: "BLOCKS_UNAVAILABLE"`（且未永久污染 Tier
   1 缓存）。
2. 恢复 Hub 连接并执行 `--refresh` 后，重新拉取缺失块并重建目录，`appB` 自动恢复
   `metadataAvailable: true` 及完整静态元数据与支持类型列表。

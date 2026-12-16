# UT-AGG-12：Tier 2 快照缓存、写后失效与 `--refresh`

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

准备带目录读取计数器的 Swarm 适配器与 `swarm-directory` 聚合器实例。

## 操作步骤

1. 在同一 Swarm Head 下，先后调用全量 `app_list`、带 `query` 的 `app_list`、带
   `onlyBound: true` 与 `onlyBound: false` 的
   `binding_list`，观察底层目录扫描计数。
2. 执行 `app_set`、`app_rm`、`app_associate`（或
   `skill set`）等写入提交后，立即再次调用 `app_list` / `binding_list`。
3. 保持外部 Head 变更但本地未写时，传入 `refresh: true` 调用 `app_list` /
   `binding_list`。

## 预期结果

1. 同一 Head 下不同 `query` / `onlyBound` 查询均命中 Tier
   2 快照缓存，底层目录仅扫描 1 次。
2. 写入提交后（Head 变化及显式失效钩子）自动淘汰旧 Tier
   2 缓存，下次查询立即可见最新变更。
3. 传入 `refresh: true` 时强制刷新 Swarm Head（Local `forceRefresh: true` / Hub
   `refresh: true`）并跳过 Tier 2 缓存重建目录快照。

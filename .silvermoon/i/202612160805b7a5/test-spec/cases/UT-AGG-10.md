# UT-AGG-10：纯静态零子进程保证

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

导入 `swarm-directory.ts` 与 `app-discovery.ts` 源码及运行时模块，准备对
`node:child_process`（`spawn`/`fork`/`exec`/`execFile`）的 Spy 监控以及 Swarm 快照初始 Head 基线。

## 操作步骤

1. 静态检查 `apps/cli/src/swarm-directory.ts` 与 `apps/cli/src/app-discovery.ts`
   的导入依赖，确认未引入 `node:child_process`、`session-registry` 或
   `explorer-host`。
2. 在监控 `child_process` 的前提下，连续执行
   `app_list`、`app_inspect`、`binding_list`、`binding_inspect` 与
   `app_resolve`。
3. 比对执行前后的 Swarm Head 与本地存储写计数。

## 预期结果

1. 源码静态导入检查通过，不含任何子进程或 App 运行时启动模块依赖。
2. 全程 `child_process` 调用次数为 `0`，未派生任何 App 子进程。
3. Swarm Head 未变化，无任何写副作用。

# TC-API-04: `runs-prepare-ipc-finish-and-history`

- **阶段**：实现测试（自动化）
- **所属模块**：`apps/cli`

## 前置条件

1. 使用独立临时 `stateDir` 与受管 Daemon，导入一个测试 App
   Bundle 与一个对应类型的 Content Bundle，并在 `local` Swarm 注册该类型关联。

## 操作步骤

1. 通过薄 CLI 执行 `ipab open <contentCid>`（以及
   `ipab exec <appCid> ...`），让 App 通过 IPC 读取输入块、写入输出块并返回退出码 0。
2. 再执行一次返回非零退出码的 App，以及一次运行中被 `AbortSignal`
   / 取消信号中断的 App。
3. 执行
   `ipab history list`、`ipab history show <id>`、`ipab history remove <id> --yes`（走
   `/v1/runs/list`、`GET /v1/runs/:runId`、`POST /v1/runs/remove`）。

## 预期结果

1. CLI 在本地进程 `spawn` App 子进程并经 `/v1/runs/:runId/ipc`
   转发块读写；正常结束后 `/v1/runs/:runId/finish` 提交输出 CID 并保存
   `RunRecord`。
2. 非零退出码与取消状态准确透传至 CLI 退出码，临时 `runtime/<id>` 与临时
   `Ownership` 正确回收。
3. `history list/show/remove` 返回一致的历史记录并正确删除记录与释放关联保留。

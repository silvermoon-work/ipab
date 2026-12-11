# TC-08-cli-open-wait-and-detach：CLI `ipab open --wait` 阻塞等待与本地中断不杀会话

## 对应需求/技术规格

- 需求规格：目标二第 2、3 条（`--wait` 阻塞等待与多端所有权解耦）；验收标准 3
- 技术规格：`technical-spec/Supplemental.md` Q2（`GET /v1/sessions/:id/wait`
  长等待端点与 Ctrl+C 仅 detach）

## 前置条件

1. 测试环境运行本地 Daemon，存在可打开的
   `ipab://local/demo/note`（支持 finish 产生 `outputCid`）。

## 操作步骤

1. 启动子进程运行
   `ipab open ipab://local/demo/note --no-open --wait --json`（进程 1），确认其进入等待态不立即退出。
2. 向进程 1 发送 `SIGINT`（模拟用户在终端按 Ctrl+C），等待进程 1 退出。
3. 查询 Daemon 中该 Session 状态，确认其仍处于活跃态。
4. 再次启动子进程运行
   `ipab open ipab://local/demo/note --no-open --wait --json`（进程 2），确认其复用同一
   `sessionId` 并继续等待。
5. 通过 Daemon 接口（或 App 工具）显式触发该 Session 正常 `finish`（产出最终
   `outputCid`），等待进程 2 退出。

## 预期结果

1. 步骤 1 中进程 1 处于阻塞等待状态，直到外部事件发生才返回。
2. 步骤 2 中进程 1 收到 `SIGINT` 后退出，但 Daemon 托管的共享 Session
   **未被杀死**，仍为 `active` / `detached` 且进程存活。
3. 步骤 4 中进程 2 附着到同一 `sessionId` 并继续等待。
4. 步骤 5 中 Session `finish` 后，进程 2 立即解除阻塞并退出，退出码为
   `0`，输出包含最终 `outputCid` 与终态状态。
5. 若托管 Session 以错误/崩溃结束，`--wait` 返回非 0 退出码并输出错误信息。

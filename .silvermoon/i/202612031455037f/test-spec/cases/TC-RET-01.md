# TC-RET-01: `retention-nonblocking-prepare`

- **阶段**：实现测试（自动化）
- **所属模块**：`packages/ipfs-store`

## 前置条件

1. 创建临时 `dataDir` 与协调目录，构造一个 `IpfsStore`（或 `Retention`）实例。
2. 注入一个可控的慢速 `prepare` 回调（通过 Promise gate 挂起，模拟 >
   500ms 或跨中继慢速拉块）。

## 操作步骤

1. 启动任务 A：`retain("daemon-bg", [slowRootCid])`，确认任务 A 已进入 `prepare`
   阶段并挂起。
2. 在任务 A 尚未完成时，并发执行：
   - 任务 B：`registerOwnerAsync("open:1", [])`；
   - 任务 C：`retain("open:1", [localRootCid])`（`localRootCid`
     为本地已有块或快速完成）；
   - 任务 D：`retainDirect("daemon-direct", [slowDirectCid])` 挂起期间的并发
     `registerDirectAsync`。
3. 释放任务 A 与任务 D 的挂起 gate，等待全部完成。

## 预期结果

1. 任务 B 与任务 C 在任务 A 仍挂起期间即成功返回，不被任务 A 的慢速 `prepare`
   阻塞，且不会抛出 `retention_unfinished`。
2. 任务 A 释放后顺利完成，`pins()` 包含 `slowRootCid` 与 `localRootCid`。

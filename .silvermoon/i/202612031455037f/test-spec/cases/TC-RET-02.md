# TC-RET-02: `retention-gc-and-crash-safety`

- **阶段**：实现测试（自动化）
- **所属模块**：`packages/ipfs-store`

## 前置条件

1. 创建临时 `dataDir` 并预先向底层块存储写入部分块（包含目标根 `rootCid`
   的子块与一个无引用垃圾块 `orphanCid`）。
2. 构造带可控 `prepare` gate 的 `IpfsStore`。

## 操作步骤

1. 启动 `retain("owner-a", [rootCid])`，使其在 Phase 1 登记 `owners` + `intents`
   后停留在锁外 `prepare` 阶段。
2. 在 `prepare` 尚未返回时并发执行 `store.gc()`。
3. 验证 `gc()` 的回收结果；随后模拟进程中途失败（`prepare`
   抛出错误或 abort），再调用 `recoverOwner("owner-a", [])` 与
   `reconcile("owner-a", [])`。

## 预期结果

1. 并发 `gc()` 回收 `orphanCid`，但完整保留 `rootCid` 及其关联块（因 `owners`
   与 durable `intents` 已在 Phase 1 落盘）。
2. 中途失败后 `intents` 仍持久化存在；调用 `recoverOwner` + `reconcile`
   后安全清除残留 `intents` 与 `pins`。

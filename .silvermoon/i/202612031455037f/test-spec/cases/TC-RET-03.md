# TC-RET-03: `retention-reconcile-and-shared-source`

- **阶段**：实现测试（自动化）
- **所属模块**：`packages/ipfs-store`

## 前置条件

1. 创建基础 `IpfsStore`（开启 `singleProcessCoordination: true`），已为
   `owner-a` 保留并 pin 根 `rootA`，为 `owner-b` 保留并 pin 根 `rootB`。
2. 记录 `prepare` 被调用的 CID 计数。

## 操作步骤

1. 调用 `reconcile("owner-b", [rootB2])` 将 `owner-b` 替换为新根 `rootB2`。
2. 通过 `baseStore.withLocalSource(mockSource)`
   派生两个不同 Swarm 的读源 Store，分别并发调用 `retain` 与
   `registerOwnerAsync`。

## 预期结果

1. `reconcile("owner-b", [rootB2])` 仅对未就绪的 `rootB2` 调用 `prepare`，不对
   `owner-a` 已 `pinned` 的 `rootA` 重复执行 `prepare`，并清理不再被引用的
   `rootB`。
2. `withLocalSource` 派生的 Store 共享父级同一个 `Retention`
   实例，不重复打开多个 `mutex.sqlite`，并发调用无锁冲突。

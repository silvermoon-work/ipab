# 问题记录：Store Retention 跨进程锁在长耗时网络拉块期间阻塞前台 CLI

> 当前阶段仅记录问题现象与初步根因定位；具体解法与设计取舍待后续讨论确定。

## 问题现象

当本机后台 `ipab daemon` 正在同步新的 Swarm
`HEAD`（例如跨公网／Tailscale 中继拉取新发布的 App Bundle，如
`@ipab/swarm-explorer`）时，同一设备上前台执行
`ipab --swarm scott-fleet open ipab:/// --refresh` 会等待约 30 秒后失败并报错：

```text
Error: Retention coordination is unavailable.
```

待后台 daemon 该轮同步完成后，重新执行同一前台命令即可恢复正常打开。

## 初步根因定位

1. 在 `packages/ipfs-store/src/retention.ts` 中，`retain(...)` /
   `retainDirect(...)` 在 `this.locked(...)`（即持有跨进程 SQLite
   `BEGIN IMMEDIATE` 互斥锁）内部执行 `await this.ensure(root, signal)`，而
   `ensure` 会触发全树网络拉块（Bitswap / Gateway 读取）。
2. 当后台 daemon 的 `retainDaemonRoots`
   跨慢速或中继链路拉取大量块且耗时超过 30 秒时，该跨进程互斥锁会被持续占用。
3. 同一设备上并发运行的前台 CLI（例如 `ipab open` 在 `recoverInactive`
   或临时保留阶段）尝试获取同一 SQLite 互斥锁，在等待满
   `deadline = Date.now() + 30_000` 后即抛出
   `ContentError("retention_unfinished", "Retention coordination is unavailable.")`。

## 待后续讨论

- 如何在不破坏 retention 原子性、GC 安全保护及崩溃恢复语义的前提下，消除长耗时网络 I/O 对跨进程 retention 协调锁的阻塞（具体方案留待后续讨论与调研阶段确定）。

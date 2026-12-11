# TC-05-concurrent-open-coalescing：并发打开同一目标去重与无冗余运行历史

## 对应需求/技术规格

- 需求规格：目标一（多端同时打开同一目标共享同一活跃 Session）
- 技术规格：`technical-spec/Supplemental.md` Q1 第 2 节（`inFlightOpenByKey`
  并发合并、命中复用不调用 `prepareRun`、不产生噪音 `runs` 历史）

## 前置条件

1. 临时本地 Daemon 与 `SessionRegistry` 已初始化，当前 `runs` 历史为空。
2. 目标 `ipab://local/demo/note` 指向有效 Content
   Bundle（`baseCid`），关联一个启动耗时可观测（如 100~200ms）的 Open App。

## 操作步骤

1. 使用 `Promise.all` 并发发起两次
   `openSession({ target: "ipab://local/demo/note" })`
   请求（请求 A 与请求 B，均未传 `newSession`）。
2. 待两者完成后，再次串行发起第三次
   `openSession({ target: "ipab://local/demo/note" })`（请求 C）。
3. 查询 Daemon 运行历史（`fs_history` / `listRuns`）与活跃会话列表。
4. 构造一个必失败的启动场景（如损坏的 App 入口），并发发起两次打开请求，验证失败后清理
   `inFlightOpenByKey` 并允许后续正常重试。

## 预期结果

1. 请求 A 与请求 B 返回完全相同的 `sessionId`；其中一个返回
   `reused === false`（实际启动方），另一个返回
   `reused === true`（等待并附着方）。
2. 全程仅创建并启动 1 个 App 子进程；请求 C 返回同一 `sessionId` 且
   `reused === true`。
3. 运行历史中仅存在 1 条对应启动记录，不存在多余的 `cancelled` / `orphaned`
   噪音运行记录。
4. 步骤 4 中失败请求的 `inFlightOpenByKey` 条目在 `finally`
   中被清理；修复后再次打开不会卡在失败的 Promise 上，而是正常启动新会话。

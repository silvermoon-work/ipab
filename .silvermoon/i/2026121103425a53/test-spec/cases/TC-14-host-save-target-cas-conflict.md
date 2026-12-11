# TC-14-host-save-target-cas-conflict：Host `saveOpenTarget` CAS 冲突返回与本地候选保留

## 对应需求/技术规格

- 需求规格：目标三第 3 条（CAS 冲突保护与保留候选 CID）；验收标准 6
- 技术规格：`technical-spec/Supplemental.md` Q4 第 2 节（捕获 `CAS_CONFLICT`
  返回 `{ status: "conflict", uri, baseCid, localCid, remoteCid }`、确保
  `remoteCid` 可读且 `localCid` 保留）

## 前置条件

1. 测试环境运行本地 Swarm 与 `ContextServer`。
2. `ipab://local/demo/doc` 初始绑定为 `baseCid`。
3. 已通过 `ipab://local/demo/doc` 打开活跃 Session `s1`，此时
   `getOpenTarget().baseCid === baseCid`。

## 操作步骤

1. 在 `s1` 内修改内容并通过 `deriveBundle` 派生新的候选 Bundle `localCid`。
2. 在 `s1` 调用 `saveOpenTarget` 之前，外部通过 `fs_set` 将
   `ipab://local/demo/doc` 更新为另一有效 Content Bundle
   `remoteCid`（`remoteCid !== baseCid` 且 `remoteCid !== localCid`）。
3. 在 `s1` 内调用
   `saveOpenTarget({ cid: localCid, expectCid: baseCid })`，记录返回结果。
4. 立即检查：
   - `fs_stat("ipab://local/demo/doc")` 当前绑定 CID；
   - `s1` 会话运行状态与 `getOpenTarget().baseCid`；
   - 本地 Store / `context.get` 读取 `localCid` 与 `remoteCid` 的可用性。
5. 使用最新远端基线再次调用
   `saveOpenTarget({ cid: localCid, expectCid: remoteCid })`。

## 预期结果

1. 步骤 3 返回结构化冲突对象：
   - `status === "conflict"`
   - `uri === "ipab://local/demo/doc"`
   - `baseCid === baseCid`（本次传入的期望基线）
   - `localCid === localCid`（本次派生候选）
   - `remoteCid === remoteCid`（远端目标当前绑定 CID）
2. 步骤 4 验证：
   - `fs_stat("ipab://local/demo/doc")` 仍为
     `remoteCid`（目标 Path 未被静默覆盖）；
   - `s1` 保持活跃未崩溃，`getOpenTarget().baseCid` 未被错误改写为 `localCid`；
   - `localCid` 仍完整保留在本地 Store 中，且 `remoteCid` 可经
     `context.get(remoteCid, ...)` 正常读取。
3. 步骤 5 传入 `expectCid: remoteCid` 后写入成功，返回
   `{ status: "saved", uri: "ipab://local/demo/doc", cid: localCid, previousCid: remoteCid }`，且
   `fs_stat` 更新为 `localCid`。

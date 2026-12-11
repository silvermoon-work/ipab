# TC-13-host-open-target-capability-and-cas：Host 受控目标写回最小权限边界与正常 CAS 写入

## 对应需求/技术规格

- 需求规格：目标三第 1、2 条（最小权限受控目标写回原语、裸 CID/本地目录不可写回）；验收标准 4
- 技术规格：`technical-spec/Supplemental.md`
  Q4（`PreparedOpenTarget`、`getOpenTarget()`、`saveOpenTarget({ cid, expectCid })`
  校验与基线更新）

## 前置条件

1. 测试环境运行本地 Swarm 与 `ContextServer`（`open-session` 扩展）。
2. 目标 URI `ipab://local/demo/doc` 当前绑定 Content Bundle
   `baseCid`，当前主体对该 Swarm 具备写权限。
3. 另准备一个裸 CID 目标（`baseCid`）和一个本地目录目标（`localDir`）。

## 操作步骤

1. 通过可写 URI `ipab://local/demo/doc` 打开 Session `sUri`，调用
   `getOpenTarget()`。
2. 在 `sUri` 内经 `deriveBundle` 派生新的有效 Content Bundle
   `localCid`（`localCid !== baseCid`），调用
   `saveOpenTarget({ cid: localCid, expectCid: baseCid })`。
3. 再次调用 `getOpenTarget()` 并通过 `fs_stat("ipab://local/demo/doc")`
   查询目标 Path 绑定值。
4. 在 `sUri` 内尝试传入一个非本 Session 派生/未校验的任意 CID 调用
   `saveOpenTarget`，验证校验拦截。
5. 分别通过裸 CID（`sCid`）与本地目录（`sLocal`）打开 Session，各自调用
   `getOpenTarget()` 与 `saveOpenTarget(...)`。

## 预期结果

1. 步骤 1：`getOpenTarget()` 返回
   `{ uri: "ipab://local/demo/doc", writable: true, baseCid }`（不包含任意修改其他路径的接口）。
2. 步骤 2：`saveOpenTarget` 返回
   `{ status: "saved", uri: "ipab://local/demo/doc", cid: localCid, previousCid: baseCid }`；直接将
   `localCid` 写入目标 Path（不包装 Version Bundle）。
3. 步骤 3：`getOpenTarget().baseCid === localCid`；`fs_stat("ipab://local/demo/doc")`
   返回的当前 CID 等于 `localCid`。
4. 步骤 4：传入未在当前 Session 登记的有效/非法 CID 时，`saveOpenTarget`
   拒绝写入并抛出错误，目标 Path 仍为 `localCid`。
5. 步骤 5：`sCid` 与 `sLocal` 的 `getOpenTarget()` 均返回 `null`；调用
   `saveOpenTarget` 被明确拒绝，不修改任何 Swarm URI 或本地目录文件。

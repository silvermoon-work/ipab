# TC-15-sdk-save-target-lifecycle-and-opt-in：`@ipab/open-sdk` `saveTarget()` 生命周期、多次 Save 与 Opt-in 边界

## 对应需求/技术规格

- 需求规格：架构归属与核心原则 1、3、4；目标三第 2、3 条；验收标准 4、5、6
- 技术规格：`technical-spec/Spec.md`
  Q5（`OpenTargetInfo`、`OpenTargetSaveResult`、`session.saveTarget()`、`session_state.target`、不自动注册
  `save` 工具、`checkpoint` / `finish` 不隐式写回）

## 前置条件

1. 使用 `@ipab/open-sdk` 与 `@ipab/open-sdk/mcp-apps` 构造测试用 Open App 与模拟
   `OpenStorage` / `OpenTargetHostExtension`（初始目标
   `{ uri: "ipab://local/demo/doc", writable: true, baseCid }`）。
2. 测试 App 未在 `defineMcpApp({ tools: [...] })` 中手动声明 `save`
   工具（用于校验 opt-in 边界）。

## 操作步骤

1. 启动 Open Session，查询 `tools/list` 与 `session_state` 工具输出。
2. 在未做任何模型修改时调用 `session.saveTarget()`，记录返回值。
3. 执行第一次模型写操作（`revision: 1`），调用
   `session.saveTarget()`（第一次 Save，产出
   `localCid1`）；检查返回值、会话状态与 `session.target.baseCid`。
4. 在同一活跃会话内继续执行第二次模型写操作（`revision: 2`），再次调用
   `session.saveTarget()`（第二次 Save，产出 `localCid2`），检查其自动携带的
   `expectCid` 与返回结果。
5. 模拟远端并发变更（远端变为
   `remoteCid`），执行第三次模型写操作（`revision: 3`），调用
   `session.saveTarget()`（产出 `localCid3`），检查冲突返回；随后传入
   `{ expectCid: remoteCid }` 重试 `session.saveTarget()`。
6. 在新一轮未保存修改后依次调用 `session.checkpoint()` 与
   `session.finish()`，监控 `storage.saveTarget` 的调用记录。
7. 另起一个 `target = null`（只读/裸 CID）会话，检查 `session_state.target`
   并尝试调用 `session.saveTarget()`。

## 预期结果

1. 步骤 1：`tools/list` **不包含** SDK 自动注册的 `save` 工具；`session_state`
   返回 `target: { uri: "ipab://local/demo/doc", writable: true, baseCid }`。
2. 步骤 2：无变更时返回
   `{ status: "unchanged", uri, bundleCid: baseCid, revision: 0 }`，未触发冗余 Swarm 写入。
3. 步骤 3：第一次 Save 返回
   `{ status: "saved", uri, bundleCid: localCid1, previousCid: baseCid, revision: 1 }`；`session.target.baseCid`
   更新为 `localCid1`，Session 保持 `open` 活跃状态。
4. 步骤 4：第二次 Save 自动使用 `expectCid = localCid1` 成功写回，返回
   `{ status: "saved", uri, bundleCid: localCid2, previousCid: localCid1, revision: 2 }`，Session 仍保持活跃。
5. 步骤 5：冲突时返回
   `{ status: "conflict", uri, baseCid: localCid2, localCid: localCid3, remoteCid, revision: 3 }`，Session 保持活跃；传入
   `{ expectCid: remoteCid }` 重试后返回 `status: "saved"`。
6. 步骤 6：`checkpoint()` 仅产出快照 CID、`finish()` 仅提交 `outputCid`
   并结束会话，两者均**未调用** `storage.saveTarget`（无隐式写回）。
7. 步骤 7：`session_state.target === null`，调用 `session.saveTarget()`
   抛出明确错误。

# TC-E2E-02-uri-active-save-and-cas-conflict：可写 URI 主动多次 Save、Finish 纯净语义与 CAS 冲突解决

## 对应需求/技术规格

- 需求规格：目标三（主动 Save 写回、多次 Save、Finish/Checkpoint 不隐式写回、CAS 冲突保护与 App 自主解决）；验收标准 4、5、6
- 技术规格：`technical-spec/Spec.md` Q5、Q6；`technical-spec/Supplemental.md` Q4

## 前置条件

1. 本机运行最新构建的 `ipab` CLI 与本地 Daemon 服务。
2. 本地 Swarm 已发布可写目标 `ipab://local/demo/memo-doc`（初始绑定
   `baseCid`），关联适配后的 `open-memo` / `open-note`。
3. 另准备一份有效 Content Bundle `externalCid`（用于模拟外部并发修改目标 URI）。

## 操作步骤

1. **多次 Save 与重新打开继承最新版**：
   - 通过 `ipab open ipab://local/demo/memo-doc` 打开会话 `s1`（初始基线
     `baseCid`）。
   - 编辑内容为版本 V1 并点击/调用 **Save**，记录返回的新 CID `localCid1`；通过
     `ipab fs stat ipab://local/demo/memo-doc` 校验绑定值。
   - 在不关闭 `s1` 的前提下继续编辑内容为版本 V2 并再次触发
     **Save**，记录返回的新 CID `localCid2`；再次执行 `ipab fs stat`。
   - 关闭 `s1` 后，重新执行 `ipab open ipab://local/demo/memo-doc` 打开新会话
     `s2`，检查加载的初始内容与 `baseCid`。
2. **Checkpoint 与未 Save 直接 Finish 不隐式写回**：
   - 在 `s2` 中修改内容为版本 V3（不点击 Save），先触发一次 Checkpoint，检查
     `ipab fs stat ipab://local/demo/memo-doc`。
   - 继续在不 Save 的情况下执行 Finish 结束 `s2`（获得 `outputCid`），再次检查
     `ipab fs stat ipab://local/demo/memo-doc`。
3. **CAS 冲突保护与活跃会话内冲突解决**：
   - 重新打开 `ipab://local/demo/memo-doc` 进入活跃会话 `s3`（基线为
     `localCid2`），编辑内容为本地草稿 V4（暂不 Save）。
   - 在外部执行
     `ipab fs set ipab://local/demo/memo-doc <externalCid>`，将远端当前版本更新为
     `remoteCid = externalCid`。
   - 在 `s3` 中触发 **Save**（派生本地候选 `localCid4`），观察返回结果、`s3`
     存活状态、视图冲突提示及 `ipab fs stat`。
   - 在 `s3` 内执行冲突解决（读取/确认 `remoteCid` 后选择以 `remoteCid` 为新
     `expectCid` 合并或覆盖保存），再次触发 Save 并检查最终 `ipab fs stat`。

## 预期结果

1. 步骤 1：第一次 Save 后 `ipab fs stat` 更新为 `localCid1` 且 `s1`
   保持活跃；第二次 Save 使用更新后的基线成功写回，`ipab fs stat` 更新为
   `localCid2`；重新打开 `s2` 加载的正是 V2 内容且 `baseCid === localCid2`。
2. 步骤 2：Checkpoint 与未 Save 的 Finish 均**不会**修改目标 URI，`ipab fs stat`
   始终保持为 `localCid2`（无隐式回写）。
3. 步骤 3：外部修改后触发 Save，Host 拒绝静默覆盖并返回结构化冲突结果（`status: "conflict"`、`baseCid === localCid2`、`localCid === localCid4`、`remoteCid === externalCid`），`ipab fs stat`
   仍为 `externalCid`，`s3` 保持活跃且视图展示冲突提示。
4. 步骤 3 冲突解决后以 `expectCid = remoteCid` 重新 Save 成功，`ipab fs stat`
   更新为新保存的 CID，且全程无数据丢失或会话异常崩溃。

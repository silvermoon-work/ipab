# 需求规格：Open SDK 统一 Save（Checkpoint）生命周期、Confirmed Output Bundle 与 Detached 脏草稿回收

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **承接背景**：承接已完成的
> `open-session-reuse-uri-save`（`2026121103425a53`），进一步收敛 Layer 2 Open
> App 的确认保存、最终产出与会话退出语义。

## 问题背景

在引入 Active Session 自动复用、同 Session 多端实时同步以及 App 主动
`saveTarget` 写回目标 URI 后，当前 `@ipab/open-sdk`
与 Daemon 宿主中仍叠加着两代心智模型，带来以下具体问题：

1. **未 confirm 的内存草稿会泄漏为最终 `outputCid`**：当前 `finish()`（以及
   `session_close({ save: true })`）会在退出时自动对内存中的当前 `model` 执行
   `saveSnapshot` 并提交为 `outputCid`。用户/Agent 在会话内显式 `Save`
   后如果又产生了未确认的草稿修改，退出时可能将未 confirm 的版本输出为
   `outputCid`，并与目标 Swarm URI 上的已保存版本不一致。
2. **生命周期概念冗余且易混淆**：当前同时存在
   `revision`（内存水位）、`checkpoint`（仅落 Store）、`save`（落 Store + 写回 Target）、`finish`（落 Store + 提交
   `outputCid` + 退出）与
   `cancel`（不提交 + 退出）。由于同 Session 多界面共享同一内存进程，多界面同步已由
   `revision` 解决；同时落盘到 IPFS Store 的 `checkpoint` 与 `save`
   作为两个平级动词徒增心智与工具面复杂度。
3. **会话退出与空闲回收闭环不完整**：取消 `finish`/`cancel`
   二选一后，需要明确的优雅退出路径；同时当前 Daemon 仅在无连接时将 Session 标记为
   `detached`，尚未形成完整的空闲超时自动退出与未保存草稿保护机制，导致后台可能长期滞留闲置进程或面临未保存草稿丢失风险。

## 目标与预期结果

将 Open App 的状态流转收敛为清晰、无内部矛盾的四步闭环：

1. **同 Session 内存同步仅保留 `revision`**：
   - 编辑动作只在内存 `model` 上生效并递增
     `revision`，供同 Session 内的多界面（Browser
     Host、MCP 嵌入式视图、Agent 工具调用）实时同步与乐观锁并发控制，不产生不必要的 Store 写入。
2. **将 `checkpoint` 合并为唯一的确认动词 `save`（产物称为 Checkpoint）**：
   - 取消独立的 `checkpoint`、`finish`、`cancel`
     标准生命周期动词，统一收拢为唯一的显式确认动作 **`save`**（由
     `@ipab/open-sdk` 统一提供，只读格式不暴露）。
   - 每次成功 `save` 落盘产出的不可变 Content Bundle 节点即为一个
     **Checkpoint**，并推进会话的 `confirmedCid`。
   - **有可写 Target URI 时**：`save` 派生 Checkpoint
     CID 并以 CAS 写回绑定的 Swarm Path；若发生 CAS `conflict`，本次 `save`
     **不视为成功**，不产生已确认的新 Checkpoint、不推进 `confirmedCid`（返回
     `localCid` / `remoteCid` / `baseCid` 供冲突解决）。
   - **无可写 Target URI 时**（如裸 CID、本地目录 / `.car` 快照）：`save`
     在本地 Store 派生 Checkpoint CID 并推进
     `confirmedCid`，返回值明确标明未写回任何 Swarm Path。
3. **统一优雅退出 `close` 与严格的 Confirmed `outputCid` 语义**：
   - 正常结束会话统一为 **`close`**，不再区分 `finish` / `cancel`，CLI
     `ipab session close` 与 MCP `session_close` 不再需要 `save: boolean` 参数。
   - UI 壳层（Browser Host、System
     Console 等）提供优雅的 Close 退出入口；当会话存在未保存修改（`dirty === true`）时，由 UI 交互层提示用户选择“先 Save 再关闭 / 丢弃草稿关闭 / 取消”，不在底层协议层分裂退出动词。
   - **最终 `outputCid` 规则**：正常退出时，本次运行的 `outputCid`
     严格等于**最近一次成功 `save` 产出的 Checkpoint CID**；如果整个会话从未成功
     `save` 过，则输出 **`inputCid`
     本身**。绝不在退出时将未 confirm 的内存脏草稿隐式打包提交为 `outputCid`。
   - 异常崩溃或强杀（`kill` / SIGKILL）时，不产生正常 `outputCid`（此前已成功
     `save` 写回 Swarm Target 的内容不受影响）。
4. **`detached` 空闲超时自动退出与本机私有草稿（Hot Exit）**：
   - 延续并落地“无活跃客户端连接且在空闲超时窗口内无新连接/调用时自动优雅退出”的机制；活跃判断须完整涵盖 MCP
     viewport、Browser Host SSE 连接与近期 `session_call` 活动。
   - **`clean`（`dirty === false`）超时**：直接触发优雅 `close`，提交最后的
     `confirmedCid`（未保存过则为 `inputCid`）并释放进程。
   - **`dirty`（`dirty === true`）被动超时退出（或本机 Daemon 正常重启）**：允许自动退出以释放进程资源，但在退出前将未保存的内存脏态派生为本地草稿 Bundle
     CID，记录在本机特定的系统关联路径/状态中（关联
     `targetKey → { baseCid, draftCid, appCid, updatedAt }`），并由本机草稿 owner
     retain 保护。
   - **草稿硬边界**：本机草稿仅用于本机恢复，**绝不作为本次 Run 的
     `outputCid`**，也**绝不自动写回 Swarm Target**；该次被动退出的 Run
     `outputCid` 仍严格等于 `confirmedCid`（或 `inputCid`）。
   - **草稿恢复与清理**：后续在本机重新 `open`
     同一路径时，检测关联草稿并提供恢复或丢弃选项（若远程目标已变化，可基于
     `(baseCid, draftCid, remoteCid)` 走三方对比/合并）；一旦用户主动 `save`
     成功、主动选择丢弃关闭、或重开时选择丢弃草稿，立即清除对应草稿记录并释放旧 retain。

## 范围与非目标

### 本次范围

- **Layer 2
  `@ipab/open-sdk`**：收拢生命周期 API 与默认注册的 MCP 生命周期工具（统一
  `save` / `close`，移除 `checkpoint` / `finish` / `cancel`，维护 `confirmedCid`
  与被动休眠草稿导出原语）。
- **Host / Daemon / CLI / MCP 协调层**：
  - 统一 `session_close` / `ipab session close` 语义（移除 `save: boolean`
    强制分支）；
  - 落地 `detached` 活跃度统计（含 Browser Host SSE 与
    `session_call`）及空闲超时自动优雅回收；
  - 建立本机私有草稿存储、系统关联路径/索引、retain/release 生命周期，以及再次
    `open` 时的草稿检测与恢复/丢弃流程；
  - 在 Browser Host / System Console 提供优雅关闭入口与脏态确认交互。
- **示例 App、模板与文档**：同步更新 `bundles/open-note`、`templates/open-app`
  及 `docs/open-app.md` 等相关文档。

### 明确非目标

- **不修改 Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk`
  的通用底层抽象**（Open 语义仍严格隔离在 Layer 2 与 open-session 扩展内）。
- **不做跨设备草稿云同步**：本机脏草稿严格限于当前设备的私有系统区域，不自动发布到任何共享 Swarm。
- **不引入退出时隐式写回 Swarm Target**：写回目标 URI 始终仅由显式 `save` 触发。
- **不涉及格式迁移（Format Migration）**：仍保持保存时校验并保留原精确 Type
  CID。

## 验收标准

1. **统一 `save`（Checkpoint）行为**：
   - 可写 Open Session 仅暴露统一的 `save` 确认动作，不再默认暴露独立的
     `checkpoint` / `finish` / `cancel` 工具；只读会话不暴露 `save`。
   - 绑定可写 Target URI 时，`save` 成功更新 Target 并推进
     `confirmedCid`；遇到 CAS `conflict` 时返回冲突结果且不推进 `confirmedCid`。
   - 无可写 Target（裸 CID / 本地目录快照）时，`save` 生成本地 Checkpoint
     CID 并推进 `confirmedCid`，且返回值明确标明未写回 Target。
2. **Confirmed `outputCid` 严格性**：
   - 未执行过 `save`（无论内存是否有未保存脏编辑）正常关闭时，最终
     `outputCid === inputCid`。
   - 执行过一次或多次成功 `save`
     后，即使后续又有未确认的脏编辑，正常关闭时的最终 `outputCid`
     严格等于最后一次成功 `save` 的 Checkpoint
     CID，绝不输出未 confirm 的内存版本。
   - `save` 冲突失败后正常关闭，最终 `outputCid` 保持为此前最近一次成功 `save`
     的 CID（或 `inputCid`）。
3. **优雅退出与无连接超时回收**：
   - CLI、MCP 与 UI 壳层均可通过统一的优雅 `close`
     结束会话，无需依赖强杀进程；UI 壳层在 `dirty === true` 时提供明确确认提示。
   - 会话在所有客户端（MCP viewport、Browser Host SSE、近期
     `session_call`）断开/静默超过配置阈值后自动优雅退出，不残留闲置进程。
4. **本机脏草稿（Hot Exit）闭环**：
   - `dirty === true`
     的会话在被动空闲超时退出时，落盘生成本机草稿并关联至系统草稿路径/索引且完成 retain，同时该次 Run 的
     `outputCid` 仍为最后确认的 Checkpoint CID（或 `inputCid`），Swarm
     Target 不被隐式改动。
   - 用户主动选择“丢弃草稿并关闭”时不保留草稿；`save`
     成功后自动清理该路径关联的旧草稿并释放 retain。
   - 下次在本机重新 `open`
     同一路径时，能够检测到关联草稿并支持恢复或丢弃（并在远程变更时暴露
     `baseCid` / `draftCid` / `remoteCid` 供冲突处理）。

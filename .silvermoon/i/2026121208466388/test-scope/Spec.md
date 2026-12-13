# 测试范围：Open SDK 统一 Save（Checkpoint）生命周期、Confirmed Output Bundle 与 Detached 脏草稿回收

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **对齐文档**：[requirements/Spec.md](../requirements/Spec.md)、[technical-spec/Spec.md](../technical-spec/Spec.md)、[technical-spec/Supplemental.md](../technical-spec/Supplemental.md)

## 实现测试（自动化）

- **`@ipab/open-sdk` 极简 Editor API 与浏览器视图引导**
  - **Node 侧 `defineEditor` / `runEditor` 核心契约**
    - `TC-01`：验证 `defineEditor`、`BundleCodec`、`EditorQuery`
      只读切片、`EditorOperator` 串行纯写状态转移及 `runEditor`
      自动注册内置生命周期工具（`session_state`、`save`、`close`），并验证只读格式（省略
      `Codec.save`）禁止写操作符与 `save`。
  - **Browser 侧 `bootEditorView` / `EditorViewRuntime` / `EditorViewMount`**
    - `TC-02`：验证浏览器端引导握手、初始 `{ model, meta }`
      状态拉取、多端增量订阅推送、`query` / `apply` / `save` / `close`
      指令转发及 `dispose` 清理。
- **统一 `save`（Checkpoint）与 `confirmedCid` 状态机**
  - **绑定可写 Target URI 的原子 CAS 写回与冲突处理**
    - `TC-03`：验证可写 Target 的 `save` 派生 Checkpoint
      CID 并执行原子 CAS 写回、推进 `confirmedCid` 与清除
      `dirty`；以及远端变更触发 CAS `conflict` 时返回结构化冲突载荷且不推进
      `confirmedCid`。
  - **无可写 Target URI 的本地 Checkpoint 与无变更幂等**
    - `TC-04`：验证裸 CID / 本地目录或 `.car` 快照场景下 `save`
      生成本地 Checkpoint CID、推进 `confirmedCid` 并返回
      `uri: null`，以及无未保存改动时重复 `save` 返回 `unchanged`。
- **统一优雅 `close` 与严格的 Confirmed `outputCid`**
  - **正常关闭的 `outputCid` 收敛规则**
    - `TC-05`：验证未保存过（含脏改）关闭输出 `inputCid`、多次 `save`
      后再脏改关闭仍严格输出最后一次成功 `save` 的 Checkpoint CID、以及 `save`
      冲突失败后关闭保持上一次成功 `save` 的 CID（或 `inputCid`）。
  - **异常中止与强杀边界**
    - `TC-06`：验证进程收到 `SIGINT`/`SIGTERM` 或致命异常时返回 `aborted`、调用
      `cancelOpenSession` 且不提交 `outputCid`，同时不影响此前已成功 `save`
      写回 Swarm Target 的内容。
- **Daemon `detached` 活跃度判定、空闲回收与 Host/IPC `saveOpenDraft`**
  - **活跃度综合判定与 `clean` 会话空闲超时回收**
    - `TC-07`：验证 `SessionRegistry` 综合统计 MCP viewport、Browser Host
      SSE 连接与近期 `session_call`/RPC 活动，连接恢复时取消回收定时器，以及
      `dirty === false` 超时后自动优雅关闭并释放进程。
  - **`dirty` 会话被动休眠、Daemon 优雅停机与 `saveOpenDraft` 校验**
    - `TC-08`：验证 `dirty === true`
      会话在空闲超时或 Daemon 优雅停机时通过内部休眠通道导出最新脏态草稿，`saveOpenDraft`
      完成 `knownBundleCids` 与类型校验后挂载草稿，同时本次 Run `outputCid`
      严格保持 `confirmedCid`（或 `inputCid`）且不写回 Swarm Target。
- **本机私有草稿（Hot Exit）对称挂载、恢复与清理闭环**
  - **对称路径挂载、GC 保护与自动清理**
    - `TC-09`：验证 Swarm URI、本地目录/`.car` 与裸 CID 到
      `ipab://local/.ipab/drafts/...` 的对称路径映射、`open_drafts`
      元数据记录、`local-swarm-head` GC 保护、滚动覆盖，以及 `save`
      成功或主动丢弃后的自动清理。
  - **重开检测、无冲突恢复与远端变更三方冲突衔接**
    - `TC-10`：验证再次 `open` 同一路径时注入
      `pendingDraft`，远端未变时由 SDK 内部复用 `Codec.load` 载入
      `draftCid`（保持 `confirmedCid === currentInputCid` 与
      `dirty === true`），远端已变时暴露 `(baseCid, draftCid, remoteCid)`
      供三方对比/合并或丢弃草稿。
- **CLI / MCP / Browser Host 优雅关闭与示例模板**
  - **CLI `ipab session close`、MCP `session_close`、Browser
    Host 交互与示例模板**
    - `TC-11`：验证 CLI 与 MCP 统一优雅关闭语义（移除 `save: boolean`
      强制分支）、Browser Host 顶部 Close Session 在 `dirty === true`
      时的三选一确认交互（含 Save 冲突中止关闭），以及 `bundles/open-note` 与
      `templates/open-app` 基于极简 API 的构建与行为一致性。

## 部署测试（端到端／手工）

- **真实构建与 Daemon + `open-note` CLI / Browser Host 全流程验收**
  - **端到端编译、真实进程交互与 Hot Exit 验收**
    - `TC-12`：验证全仓构建与包检查通过，并在真实 Daemon 环境下使用 `open-note`
      完成 CLI/Browser Host 编辑、`save`、脏改后优雅关闭验证 `outputCid`
      与 Target 一致性，以及短超时窗口下的 `dirty` 会话 Hot
      Exit 自动休眠、重开恢复与保存后草稿清理全流程。

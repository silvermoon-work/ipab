# auto-20：Console 列表摘要、详情编辑/冲突恢复与历史展示

- **用例 ID**：`auto-20-console-ui-list-inspector-conflict-and-history`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-3`、`AC-4`、`AC-5`、`AC-7` / `Q3`、`Q7`
- **目标测试套件**：`bundles/system-console/test/console.test.tsx`、`bundles/system-console/test/mcp-view.test.tsx`

## 前置条件

- 使用 `jsdom` + React Testing Library 渲染 `ConsoleApp` / `SessionsView` /
  `SessionInspector`，注入可控 `ConsoleClientPort` mock。
- 准备 3 条 `RunEntry` 夹具：
  1. `E_active_with_note`：活跃态，含
     `note: "排查依赖超时"`、`noteUpdatedAt: "2026-12-15T01:10:00.000Z"`、`noteVersion: 1`；
  2. `E_active_no_note`：活跃态，含
     `note: null`、`noteUpdatedAt: null`、`noteVersion: 0`；
  3. `E_ended_post_note`：已结束历史（`status: "finished"`,
     `endedAt: "2026-12-15T00:30:00.000Z"`, `dirty: false`），含事后补写便签
     `note: "已确认可以安全关闭"`、`noteUpdatedAt: "2026-12-15T01:45:00.000Z"`（晚于
     `endedAt`）、`noteVersion: 3`。

## 操作步骤

1. **列表摘要展示与本地搜索筛选（`SessionsView.tsx`）**：
   - 渲染会话列表，检查 `E_active_with_note` 与 `E_active_no_note` 的 DOM 结构。
   - 在本地搜索框输入 `"依赖超时"`，检查筛选结果。
2. **详情独立便签区块与事实分层（`SessionInspector.tsx`）**：
   - 选中 `E_ended_post_note`，核查详情面板中的独立 `便签`
     区块、副标题说明、`便签更新于` 时间、`运行结束时间`、`运行状态` 与
     `保存与成果` 区域。
   - 依次点击 `编辑` → 修改文本 → 点击
     `取消`（验证不发起写请求且恢复原展示）；再点击 `编辑` → 输入新内容 → 点击
     `保存`；再点击 `清空`（验证提交 `note: null`）。
3. **并发冲突草稿保留与双恢复动作**：
   - 在 `E_active_with_note`（当前 `noteVersion: 1`）点击 `编辑`，输入本地草稿
     `"本地新草稿"`。
   - 配置 `client.setSessionNote` 首次调用抛出
     `ConsoleToolError("NOTE_VERSION_CONFLICT", ..., { currentNote: "远端最新便签", currentNoteUpdatedAt: "2026-12-15T01:20:00.000Z", currentNoteVersion: 2 })`。
   - 点击 `保存` 触发冲突，检查草稿与冲突提示区；随后先测试点击 `加载最新`
     的分支。
   - 重新进入编辑态输入 `"需强制保留的草稿"` 并再次触发相同冲突（最新
     `currentNoteVersion: 2`），这次点击 `覆盖保存`（配置第二次调用返回
     `noteVersion: 3` 成功）。
4. **持久化失败草稿保留**：
   - 配置 `client.setSessionNote` 抛出
     `ConsoleToolError("NOTE_PERSIST_FAILED", ...)`，点击
     `保存`，核查错误提示与输入框草稿。
5. **变更历史展开与分页加载**：
   - 点击 `变更历史`，配置首次 `client.sessionNoteHistory` 返回
     `events: [#3(清空), #2(修改)]`、`nextCursorSeq: 2`；
   - 点击 `加载更多`，配置第二次调用携带 `beforeSeq: 2` 返回
     `events: [#1(设置)]`、`nextCursorSeq: null`。

## 预期结果

- 步骤 1 中：`E_active_with_note` 渲染单行便签摘要及 `noteUpdatedAt`
  提示；`E_active_no_note`
  完全保持既有应用名、来源路径与双状态徽章展示，**不出现**“无便签”占位噪音；搜索
  `"依赖超时"` 精确匹配 `E_active_with_note`。
- 步骤 2 中：
  - 已结束历史条目 `E_ended_post_note` 仍完整提供 `编辑` / `保存` / `清空` /
    `取消` / `变更历史` 交互；
  - 便签区块明确标注 `人工 / Agent 注释 · 非系统运行状态`，独立展示 `便签更新于`
    与
    `运行结束时间`（`endedAt`），不使用安全/成功绿徽章，不改变双状态徽章或关闭确认弹窗风险判断。
- 步骤 3 中：
  - 发生 `NOTE_VERSION_CONFLICT`
    后，输入框内用户草稿完整保留不丢失，上方展示冲突提示及远端最新便签与时间，并呈现
    `加载最新` 与 `覆盖保存` 按钮；
  - 点击 `加载最新` 将编辑区更新为 `"远端最新便签"`、客户端版本同步为 `2`
    并清除冲突提示；
  - 点击 `覆盖保存` 携带 `expectedNoteVersion: 2` 提交用户草稿
    `"需强制保留的草稿"` 并保存成功（更新至版本 `3`）。
- 步骤 4 中：展示持久化失败错误提示，输入框草稿保持原样供重试。
- 步骤 5 中：点击 `变更历史` 倒序展示 `#3`、`#2`
  的时间、操作语义（清空 / 修改）与前后值，并显示 `加载更多`；点击 `加载更多`
  后携带 `beforeSeq: 2` 追加 `#1`（设置），且 `nextCursorSeq === null` 后隐藏
  `加载更多` 按钮。

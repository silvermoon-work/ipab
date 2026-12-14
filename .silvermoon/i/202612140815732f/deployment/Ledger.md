# 部署记录（Ledger）：US-07 安全关闭、终止与记录清理

> **Idea ID**：`202612140815732f`（`console-us07-safe-close-and-cleanup`）
>
> **实现提交**：`50ea646005cad806b33df5b81ee30ba1fc235e01`（`feat(console,cli): implement US-07 safe close, kill, remove and output-guard cleanup`）
>
> **阶段状态**：已提交部署，等待用户通过 MCP Apps 会话 `s50` 亲手体验并确认接受
> `deployment`（`consensus`）。

## 部署内容（部署了哪些东西）

- **内置 System Console Bundle 产物（对应 TC-13）**：
  - 独立 Bundle CAR：`bundles/system-console/dist/app.car` 与 CLI 内置打包 CAR
    `apps/cli/dist/builtins/app.console.car`。
  - 精确内置 App
    CID：`bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq`（Schema
    CID：`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`，View
    URI：`ui://ipab/system-console`）。
- **本机 CLI 链接与 Daemon 重启**：
  - 执行 `pnpm link-cli` 将全局 `ipab` 链接至当前 worktree 的 `apps/cli`。
  - 执行 `ipab daemon restart --json`
    重启本机 Daemon（`pid: 32172`、`port: 55184`、`stateDir: C:\Users\leescott.REDMOND\AppData\Local\ipab`）。
- **绑定本机 `local` Swarm**：
  - 导入 `apps/cli/dist/builtins/app.console.car`（70 blocks / 3,102,069
    bytes）并以 CAS（`--expect bafybeih7rfo4at5grfiyejtk4rfegdhk3lsjr4pnypqokp5tqq7d3in7de`）更新
    `ipab://local/apps/system-console`（新
    `headCid: bafyreifflmnsgrxzi44f5q6q6d6yjhntvrviov6xqidkraliafru2nwg6a`）。
  - 通过 `ipab fs stat` 验证
    `isBundle: true`、`snapshotVersion: "v7"`，且 CID 与 `builtin://console`
    精确一致。
- **回滚说明**：
  - 如需恢复原 CLI，在主仓库 `D:\Code\ipab` 执行 `pnpm link-cli` 并运行
    `ipab daemon restart`。
  - `ipab://local/apps/system-console` 可使用
    `ipab fs set apps/system-console bafybeih7rfo4at5grfiyejtk4rfegdhk3lsjr4pnypqokp5tqq7d3in7de --swarm local --expect bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq`
    回退。

## Agent 自测记录（验了哪些东西）

1. **MCP Apps 启动与工具契约核验**：
   - 调用 `session_exec({ app: "builtin://console", openBrowser: false })`
     启动活跃会话
     **`s50`**（`status: "active"`、`appCid: bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq`、`viewUri: ui://ipab/system-console`）。
   - 确认 16 个内置 MCP 工具零增删改名。
2. **列表与防自关硬拦截验证**：
   - 调用
     `console_runs({ scope: "all", limit: 10 })`，返回 25 条去重记录（`counts: { all: 25, active: 1, attention: 14, history: 10, scope: "loaded-sample" }`，`historyLimited: true`）。
   - 调用 `console_session({ sessionId: "s50" })`，返回
     `isSelf: true`、`allowedCloseActions: []`、`controlVersion: "8523906059885e81"`、`mcpUrl: null`。
   - 调用
     `console_close_preview({ sessionId: "s50", action: "kill" })`，返回硬拦截拒绝：`System Console cannot close, kill, or remove its own session.`。
3. **纯历史 Run 解析与防误删守卫实测（只读预览，零破坏）**：
   - 对真实终态历史记录
     `8148de41-a9a0-4236-8d66-97d0c2bae2f1`（`outputPath: runs/2026-12-14/8148de41-a9a0-4236-8d66-97d0c2bae2f1/output`）调用
     `console_session`，确认
     `targetKind: "history"`、`controlVersion: "a985abecb12a3943"`、`allowedCloseActions`
     为 `remove` 与 `remove-with-output`。
   - 调用 `console_close_preview(..., "remove")`，成功签发 60s 票据并给出「保留
     `local` Swarm 输出」的清晰警告。
   - 调用
     `console_close_preview(..., "remove-with-output")`，真实命中跨历史引用防误删守卫（`outputGuard.status: "protected"`、`eligible: false`），检测到其他 855 处引用并截断展示前 10 条脱敏
     `blockingRefs`，提示改用「仅移除记录」。

## 用户验收指引

新版 System Console 已作为活跃 **MCP Apps 会话 `s50`** 在本机运行（同时已更新
`ipab://local/apps/system-console`），请按以下步骤亲手体验：

1. **打开 Sessions 视图并核验防自关保护**：
   - 在当前 MCP Apps 窗口（会话 `s50`）中点击右上角 **Swarm & Profile** 菜单 →
     **Sessions**（如需在浏览器打开可运行 `ipab session view s50`）。
   - 选中自身会话
     `s50`，确认详情与操作区明确提示当前为 Console 自身会话，不提供关闭、终止或移除操作，防止误关自身。
2. **核验活跃会话的正常关闭、脏态三选一与强制终止**：
   - 选中其他活跃会话（可临时启动一个测试会话），体验**正常关闭**确认流；若会话存在未保存改动（脏态），确认弹出清晰的**三选一**（保存并关闭 / 放弃改动并关闭 / 取消）。
   - 体验**强制终止**确认流，确认风险说明清晰且需二次确认才会执行。
3. **核验历史记录移除与删输出防误删守卫**：
   - 选中终态历史记录（如
     `8148de41-a9a0-4236-8d66-97d0c2bae2f1`），点击**仅移除记录**，核对预览弹窗中「保留
     `local` Swarm 输出」的清晰提示。
   - 对受其他记录引用的历史记录尝试**移除并删除输出**，核对防误删守卫触发阻断、展示脱敏阻塞引用摘要，并明确引导改用「仅移除记录」。
4. **核验三维度诚实反馈与 `Escape` 焦点恢复**：
   - 执行关闭、终止或移除操作后，确认反馈信息按**进程 / 记录 / 输出**三个维度诚实呈现实际结果（而非笼统提示“已成功”）。
   - 打开任意关闭／移除预览确认弹窗后按 `Escape`
     键取消，确认弹窗关闭且键盘焦点准确恢复到原触发按钮。
5. **验收结论**：
   - 体验符合预期后，请回复确认接受 `deployment` 阶段，再记录最终
     `accept (authority: "user")` 事件。

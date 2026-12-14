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

## 跨设备验收前准备指引（供另一台设备 Agent 执行）

若需在另一台设备同步代码后完成本地部署、造测试场景并启动新版 Console 供用户亲手验收，可直接让该设备的 Agent 按以下顺序执行（执行前勿声称用户已接受）：

1. **同步代码与依赖**：
   - 切换或拉取 `origin/main` 最新代码，确认包含 US-07 实现提交
     `50ea646005cad806b33df5b81ee30ba1fc235e01` 及本部署台账。
   - 确认当前使用仓库根目录 `.node-version` 指定的 Node 版本。
   - 按需执行 `pnpm install --frozen-lockfile`
     安装或同步依赖（注意：遵循该设备本机既有的 npm/nrm
     registry 设置，不要强制改写）。
2. **构建新版内置 Console 与 CLI**：
   - 严格按以下顺序执行构建（先构建 CLI 依赖、再构建内置 System
     Console、最后重新打包将新版 Console CAR 内嵌进 CLI）：
     ```bash
     pnpm --filter @ipab/cli build
     pnpm --filter @ipab/system-console build
     pnpm --filter @ipab/cli build
     ```
   - 核对刷新后的 `apps/cli/dist/builtins/app.console.car` 内置 App CID 为
     `bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq`。
3. **链接本地 CLI、重启 Daemon 并绑定 `local` Swarm**：
   - 链接本地 CLI 并重启 Daemon：
     ```bash
     pnpm link-cli
     ipab daemon restart --json
     ```
   - 导入新版内置 Console Bundle：
     ```bash
     ipab bundle import apps/cli/dist/builtins/app.console.car --json
     ```
   - 将精确 CID 绑定至 `ipab://local/apps/system-console`：
     - 若已存在旧绑定，先运行
       `ipab fs stat ipab://local/apps/system-console --json`
       读取当前旧 CID（`<oldCid>`），再用 CAS 更新：
       ```bash
       ipab fs set apps/system-console bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq --swarm local --expect <oldCid> --json
       ```
     - 若为首次绑定（目标路径尚不存在），直接执行：
       ```bash
       ipab fs set apps/system-console bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq --swarm local --json
       ```
4. **启动新版 Console（优先 MCP Apps）**：
   - 调用 `session_exec({ app: "builtin://console", openBrowser: false })`
     启动新版 Console。
   - 向用户汇报新启动的会话 ID，并核对返回结果中的 `appCid` 与
     `bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq` 一致。
   - 如需在外部浏览器打开兜底，可再运行 `ipab session view <sessionId>`。
5. **（可选）快速准备 US-07 验收测试会话**：
   - 为方便用户亲手体验全部交互，可按需提前构造以下 3 类测试对象：
     - **脏态可写 Open 会话**：使用 `bundles/open-note` 或任意可写 Open
       App 打开一条内容并产生未保存修改（保留脏态不提交），用于体验「先保存再关闭 / 放弃草稿关闭 / 取消」三选一流程。
     - **活跃运行中会话**：额外启动一个 `exec`
       会话（保持活跃状态），用于体验「正常关闭」或「强制终止 `kill`」确认流。
     - **带 `local` Swarm 挂载输出的终态历史记录**：确认或运行一个已结束并产出
       `outputPath`
       的 Run，用于体验「仅移除记录」与「移除记录并删除输出」及其跨历史引用防误删守卫。
6. **用户验收通过后的收尾步骤（仅在用户明确表示验收通过后执行）**：
   - 运行 `silvermoon check-idea 202612140815732f --json`，读取当前真实的
     `deployment` tree ID 与 `implementation` upstream tree ID，向
     `.silvermoon/i/202612140815732f/events.jsonl` 追加 `deployment` 的
     `accept (authority: "user")` 事件。
   - 将父路线图 `.silvermoon/i/202612131013a974/requirements/Spec.md`
     中 US-07 的状态更新为 `已交付（用户验收通过）`。
   - 完成校验、提交并推送到 `origin/main`，最后运行
     `silvermoon check-idea 202612140815732f` 确认全生命周期校验通过。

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

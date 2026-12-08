# 部署记录（Ledger）

## 部署内容（部署了哪些东西）

- **交付代码 commit**：`5df9910a13120d99ba700f90bb1ea276497e785e`（已合入
  `origin/main`）
- **目标环境与构建产物**：
  - 本机开发环境：Windows，Node `26.14.0`，pnpm `11.28.12`，零 Kubo。
  - `@ipab/cli` 内置 App
    CAR：`apps/cli/dist/builtins/app.swarm-explorer.car`（5,293,183 字节，自足只读内置 Pin 名称
    `builtin:app.swarm-explorer`，准确 App
    CID：`bafybeibcim65bzw5mf7z5ptkzyuzvgym4lb2ileqhowr2ql3jn3t2y5yx4`）。
  - 独立 App Bundle 构建产物：`bundles/swarm-explorer/dist/app.car`（及
    `dist/app.source.car`），内含离线无外链 MCP App 视图资源
    `resources/mcp/viewer.html`（`ui://ipab-swarm-explorer/viewer`，`text/html;profile=mcp-app`，291,938 字节）与独立 Web
    UI 资源 `resources/web/`。
- **使用入口**：
  - MCP 容器打开：`session_open`（传入本地 v7/v6/v5 Swarm State
    CID，自动先查该 State 自身 Registry 定制关联，无定制时默认回退到
    `builtin:app.swarm-explorer`）或 `session_exec`（显式传入
    `app: "builtin:app.swarm-explorer"`、`argv: ["<STATE_CID>"]`）。
  - CLI 打开：`ipab open <STATE_CID>` 或
    `ipab exec builtin:app.swarm-explorer <STATE_CID>`。
- **回滚说明**：
  - 本机如需回退，可将仓库切回 `5df9910a13120d99ba700f90bb1ea276497e785e` 之前的
    `main` 提交并重新执行 `pnpm build`（及按需 `pnpm link-cli`）；Built-in App
    CAR 仅作宿主只读块源，不会修改远端 Swarm 或用户持久化数据，已打开的旧 Session 也不会被静默替换。

## Agent 自测记录（验了哪些东西）

1. **真实构建产物 + 独立 CLI + 回环自托管 Hub + 真实常驻 Daemon `/mcp`
   端到端自测（隔离临时目录，零 Kubo）**：
   - 启动独立临时 `state-dir`、`blocks` 存储与真实回环自托管 Hub（`initHub` +
     `startHubServer`）：
     - 验证
       `apps/cli/dist/builtins/app.swarm-explorer.car`（5,293,183 字节）加载为
       `builtin:app.swarm-explorer`（CID
       `bafybeibcim65bzw5mf7z5ptkzyuzvgym4lb2ileqhowr2ql3jn3t2y5yx4`）。
     - 验证回环 Hub 经 `HubClient.fetchVerifiedInfo()`
       返回三层彼此不同的准确 CID（`seq: 1`，`swarmId: 48738f03fab3671f`，`headCid !== snapshotCid !== fsRootCid`）。
     - 启动真实编译后 CLI（`apps/cli/dist/main.js`）拉起隔离 Daemon，使用真实 MCP
       `StreamableHTTPClientTransport` 连接 `http://127.0.0.1:<port>/mcp`：
       - 通过 `swarm_meta` 获取 `local` Swarm 根 CID 后调用
         `session_open`（未显式传 App），成功匹配并启动内置 App（`matchedBuiltinAppCid: true`，`sessionId: "s1"`）。
       - 调用 `session_call` 执行 `show_explorer`，返回文本与
         `structuredContent` 均包含准确根 CID。
       - 调用 `session_ui_fetch` 读取 `ui://ipab-swarm-explorer/viewer`，返回
         `mimeType: "text/html;profile=mcp-app"`，HTML
         291,938 字节，无外部 CDN 引用。
       - 请求独立 Web UI `frame/index.html` 返回 HTTP
         `200`，页面包含同一准确根 CID。
       - 调用
         `session_close`（`save: false`）显式关闭 Session 成功；随后正常关停隔离 Daemon 与回环 Hub 并彻底删除临时目录。
2. **自动化发布级 E2E 回归（TC-07 / TC-08 / TC-09）**：
   - `apps/cli/test/explorer-session.test.ts`（真实 Daemon MCP
     Harness + 真实内置 CAR 子进程，零 Kubo 断言）：同时覆盖
     `session_exec builtin:app.swarm-explorer` 与 `session_open`
     默认回退、通用容器 `ui://ipab/session-host`、`session_ui_fetch`、独立 Web
     UI、客户端断连后 Session 进入 `detached`、跨客户端重连继续只读浏览恢复
     `active`、最终 `session_close` 清零活跃 Session，全部通过。
   - `bundles/swarm-explorer/test/app.test.ts` 与
     `test/runtime.test.tsx`：真实构建 CAR 启动与 SSR 水合回归全部通过。

## 用户验收指引

> 以下为 **TC-10：VS Code MCP App UI 验收**步骤；确认无误后，请明确回复接受
> `deployment`，再记录 `authority: "user"` 接受事件。

1. **准备本机最新 CLI 与 Daemon**：
   - 确认本机 `ipab` 指向最新构建（如需更新链接可在仓库根使用 Node `26.14.0`
     运行 `pnpm build` 与 `pnpm link-cli`），并确认 VS Code 已连接到本机 `ipab`
     MCP Server（若之前运行了旧版常驻 Daemon，先重启一次使新内置 CAR 生效）。
2. **验证零 Kubo 默认打开与原生 MCP App UI 渲染**：
   - 在 VS Code 对话中请 Copilot 调用 `ipab` MCP 的
     `swarm_meta`（`swarm: "local"` 或你已登记的自托管 Hub
     Swarm）获取准确根 CID，再分别尝试：
     - `session_open`（仅传该根 CID，验证不显式指定 App 时自动使用本机内置
       `builtin:app.swarm-explorer`）；
     - `session_exec`（传入
       `app: "builtin:app.swarm-explorer"`、`argv: ["<STATE_CID>"]`）。
   - **预期现象**：VS Code 在通用容器 `ui://ipab/session-host` 中直接渲染 Swarm
     Explorer 界面（亮/暗色主题均清晰可读），顶部显示只读标记，左侧文件夹树与右侧详情可离线浏览；打开过程不自动发起任何远端请求。
3. **验证自托管 Hub 三步显式授权与三层 CID 展示**：
   - 点击头部 **State and origin** 打开弹窗，在 **Self-hosted Hub** 区块：
     1. 点击 **Discover local Hub registrations**（或手动输入可信 Hub
        URL 与 Owner 公钥），点击 **Confirm source without connecting**
        —— 此时不联网，状态显示已选来源。
     2. 勾选单次授权复选框后点击 **Check Hub HEAD** —— 预期展示完整
        `Swarm ID`、`HEAD CID`、`Snapshot CID`、`Filesystem root CID`、`Sequence / Authority epoch`
        与 `Checked at`；页面当前浏览的根**不会**被自动切换，授权勾选自动复位。
     3. 如需查看新根，勾选单次元数据拉取授权后点击 **Fetch observed root
        metadata**，再点击 **View verified filesystem root**
        —— 预期切换到该次已观测的准确 `fsRootCid`，且不产生持久 Pin。
4. **验证 Artifact 区分、可用性与保留记录**：
   - 选中目录中的 Bundle / Artifact 条目点击 **Inspect selected
     target**，确认仅准确 Artifact 类型展示 `value`、`timestamp` 与 **Read one
     previous version locally** 按钮（逐级本地读取，不静默替换直接绑定）。
   - 点击 **Check local availability and retention
     records**，确认分别展示本地可用性状态（`complete`/`partial`/`missing`/`unknown`）与
     `pins`/`holds`
     脱敏记录及非持久确认提示；如需从已验证 Hub 拉取选中目标/payload/previous 元数据，使用下方单次授权控件。
5. **验证 Web UI 共享状态与托管生命周期**：
   - 打开 `session_open` / `show_explorer` 返回的本地 Web UI URL，确认与 MCP
     App 视图展示同一固定根快照；关闭视口或断开连接不结束 Session，最后在对话中调用
     `session_close` 显式结束 Session。

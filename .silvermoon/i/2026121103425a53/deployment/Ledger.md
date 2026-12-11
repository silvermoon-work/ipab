# 部署记录（Ledger）

> 本文件记录 Idea
> `2026121103425a53`（`open-session-reuse-uri-save`）的本地构建部署内容、Agent 端到端自测证据以及供用户亲手操作验收的指引。本阶段采用
> `consensus`，待用户亲手操作验证并明确接受后，再追加 `deployment` 的
> `accept`（`authority: "user"`）事件。

## 部署内容（部署了哪些东西）

- **代码提交**：分支 `agents/open-session-reuse-uri-auto-write`，实现 commit
  `e61118f6`
  及用户验收期间发现并修复的两笔提交：`326a9f6f`（Save/Checkpoint/Finish 前自动提交本地 dirty 草稿）与
  `a7e1c442`（Browser Host iframe 补齐 `allow-forms`
  且 Apply 按钮直接绑定 click 事件）。
- **本地构建产物**：
  - `@ipab/open-sdk`：`packages/open-sdk/dist/`
  - `@ipab/cli`：`apps/cli/dist/main.js`
  - `@ipab/open-note`：`bundles/open-note/dist/app.car`（`bafybeigo7nk5hrotnzklkdrou4fjeduzc6vm633cma3sup2p4jzpzsrxf4`）与
    `bundles/open-note/dist/note.car`（`bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`）
- **目标环境**：本机开发环境（隔离临时 `IPAB_STATE_DIR`
  启动的真实本地 Daemon，验证完成后已停止并清理临时状态目录；不修改仓库外全局状态）。
- **回滚说明**：本变更当前仅提交在独立工作树分支
  `agents/open-session-reuse-uri-auto-write`，未合并或推送至
  `origin/main`；如需回退，直接切换回 `main`（`7137abd`）即可。

## Agent 自测记录（验了哪些东西）

使用全新构建的 `node apps/cli/dist/main.js` 与
`bundles/open-note/dist/{app,note}.car`，在真实本地 Daemon（`http://127.0.0.1:62483/`）下完整执行了
`TC-E2E-01` 与 `TC-E2E-02`：

### 1. `TC-E2E-01`（CLI ↔ MCP 双向复用、即时返回、多端实时同步、分离不误杀）— **PASS**

- **CLI 即时打开**：执行
  `node apps/cli/dist/main.js open ipab://local/demo/note-e2e --no-open --json`，退出码
  `0` 立即返回：`sessionId: "s1"`, `reused: false`, `status: "active"`,
  `viewUri: "ui://ipab-open-note/editor"`。
- **MCP 双向复用**：调用 `POST /mcp` 的
  `session_open({ target: "ipab://local/demo/note-e2e" })`，返回**同一个**
  `sessionId: "s1"`，且 `reused: true`, `status: "active"`。
- **浏览器 Host SSE + MCP `session_call` 实时同步**：
  - 浏览器访问 `/ui/sessions/s1?token=...` 建立 `HttpOnly` Cookie，连接
    `GET /ui/sessions/s1/events` 收到初始
    `event: session_state`（`eventSeq: 2, revision: 0`）；
  - MCP 调用 `session_call(s1, "update_note", { title: "E2E Note Rev 1", ... })`
    后，`62ms` 内 SSE 即时推送
    `event: session_state`（`eventSeq: 3, revision: 1`），无需手动刷新。
- **`--new` 独立会话与分离不误杀**：执行
  `open --new ipab://local/demo/note-e2e --no-open --json` 返回新
  `sessionId: "s2"`（`reused: false`）；关闭 `s2` 后 `s1` 仍保持
  `active`（`revision: 1`）。

### 2. `TC-E2E-02`（可写 URI 多次主动 Save、重开继承最新版、CAS 3-way 冲突与 Finish 不隐式回写）— **PASS**

- **多次主动 Save**：
  - 第一次 Save（`revision: 1`）返回
    `status: "saved"`，`bundleCid: bafybeiase4cpl3punh6zqp6fbbuiaods3yyv4h5viik3jaz4azsqkwsfwu`，`fs stat`
    立即更新且 `s1` 保持 `active`；
  - 继续编辑（`revision: 2`）并执行第二次 Save，返回
    `status: "saved"`，`bundleCid: bafybeigjes5svnlpmpugnxnhqsj5ncbmsnyncnywgmhxs4uhh6zox75uda`，`previousCid`
    自动沿用第一次 Save 的 CID，`fs stat` 更新为最新版。
- **关闭重开继承最新版**：关闭 `s1` 后重新
  `session_open("ipab://local/demo/note-e2e")` 启动
  `s3`（`reused: false`），加载到的内容为
  `"E2E Note Rev 2"`（`bundleCid: bafybeigjes5svnlpmpugnxnhqsj5ncbmsnyncnywgmhxs4uhh6zox75uda`）。
- **CAS 冲突返回 3-way CID 并在线解决**：
  - 在 `s3` 中修改（`revision: 1`）但不 Save；外部通过
    `ipab --swarm local fs set demo/note-e2e bafybeiase4cpl3punh6zqp6fbbuiaods3yyv4h5viik3jaz4azsqkwsfwu --replace`
    制造远端并发更新（`remoteCid`）；
  - `s3` 调用 `save` 返回 `status: "conflict"`：
    - `uri`: `ipab://local/demo/note-e2e`
    - `baseCid`: `bafybeigjes5svnlpmpugnxnhqsj5ncbmsnyncnywgmhxs4uhh6zox75uda`
    - `localCid`: `bafybeie6lsntjkczyhzfmngxkbu2temgh7fbt4lnpicuy6a6icio4cvkaq`
    - `remoteCid`: `bafybeiase4cpl3punh6zqp6fbbuiaods3yyv4h5viik3jaz4azsqkwsfwu`
  - 此时 `fs stat` 仍为 `remoteCid`（未静默覆盖），`s3` 保持 `active`；传入
    `{ expectCid: remoteCid }` 重新 `save` 成功，`fs stat` 更新为 `localCid`。
- **Finish 不隐式回写**：在 `s3` 中再次编辑（`revision: 2`）并直接调用
  `finish`（不调用 `save`），产出
  `bundleCid: bafybeifmy5barlrrbz52tuh2jeorvpmvwigwbbcwho52gp27nqxlagqlp4`，`fs stat`
  仍保持上次 Save 的 `localCid` 未被隐式改写。

## 用户验收指引

你可以在本 worktree 中直接使用最新构建的 `node apps/cli/dist/main.js`（或执行
`pnpm run link-cli` 后使用 `ipab`）配合本机已准备好的
`ipab://local/demo/memo-doc` 或 `bundles/open-note` 进行亲手验收：

1. **CLI 即时返回与 CLI ↔ MCP 双向复用**：
   - 终端运行
     `node apps/cli/dist/main.js open ipab://local/demo/memo-doc`（确认立即返回退出码 0 并打开浏览器）；
   - 在 Agent 中调用 MCP
     `session_open({ target: "ipab://local/demo/memo-doc" })`，确认返回相同的
     `sessionId` 且 `reused: true`；
   - 任一端修改内容，观察另一端界面无需手动 F5 即可实时刷新（正在编辑的输入框触发 dirty 保护提示而不被覆盖）；
   - 尝试 `open --new ...` 确认可显式开启独立会话，尝试 `open --wait ...`
     确认可阻塞等待且 Ctrl+C 仅 detach 不杀共享会话。
2. **可写 URI 主动 Save 与 CAS 冲突处理（可使用 `bundles/open-note`）**：
   - 通过 `ipab://local/...` 打开 Note，点击界面 **Save**
     按钮多次保存（会话保持活跃），关闭后重新打开确认加载的是最新 Save 版本；
   - 打开期间在另一终端用 `ipab fs set` 修改同一 URI，再点击
     **Save**，确认界面弹出包含 `baseCid` / `localCid` / `remoteCid`
     的冲突条且不覆写远端，点击“覆盖保存”后写回成功；
   - 编辑后不点 Save 直接点 **Finish**，确认目标 URI 不会被隐式改写。

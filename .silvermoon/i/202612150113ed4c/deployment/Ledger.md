# 部署记录（Ledger）：统一 Session / Run 身份与可编辑便签

> **Idea ID**：`202612150113ed4c`（`session-run-id-and-notes`）
>
> **关联测试规格**：[test-spec/Spec.md](../test-spec/Spec.md)（`deploy-01`–`deploy-05`）
>
> **验证方式**：默认 `consensus` ——
> Agent 已在独立隔离状态目录下完成真实 Daemon、CLI、HTTP、Daemon MCP、System
> Console IPC 及 `open-note` 端到端自测；提交后由用户亲手操作验收并明确接受。

## 部署内容（部署了哪些东西）

- **工作区与提交版本**：
  - Worktree：`D:\Code\ipab.worktrees\session-run-id-notes-update`
  - 核心实现与文档 commit：
    - `4aa71d4ddbf51b909306fec565c62aafba8abbc4`（`@ipab/cli`：统一 Session /
      Run UUID 身份、v2 → v3 迁移与旧 `sN` 兼容/302 重定向、SQLite v3
      `session_notes` / `session_note_events` 原子存储、HTTP / CLI / MCP /
      Console IPC）
    - `436cfb064403fcffe5fba8324f6abc1cb03ca108`（`@ipab/system-console`：列表单行便签摘要、详情独立便签区与事实分层、全生命周期编辑、CAS 冲突恢复与变更历史分页）
    - `b102e577d9cd9eb980b30a3658e8f95a6acdf68f`（文档同步：`README.md`、`docs/reference.md`、`docs/open-app.md`、`skills/ipab/references/USAGE.md`）
- **构建产物与完整性校验**：
  - CLI 入口：`apps/cli/dist/main.js`（对应 `apps/cli/package.json` 中
    `"bin": { "ipab": "dist/main.js" }`；不存在 `dist/bin.js`）
  - System Console Bundle
    CAR：`bundles/system-console/dist/app.car`（`3,219,408`
    bytes），与 CLI 内嵌副本 `apps/cli/dist/builtins/app.console.car`
    大小及 SHA-256 完全一致（`634b289b564d6dfcdc39bae5b55870c3e428f59179732fe4af2d0ec802bf3215`）
  - System Console CAR Root
    CID：`bafybeiaqjaskdik4zx646pownwsirbhoz3t5i3leluo7s5xmcppbcvdiya`（`bundle inspect`：`definition: "valid"`、`storage: "verified"`、`entry.status: "validated"`）
  - 回归验证示例 Open
    App：`bundles/open-note/dist/app.car`（`bafybeid2qgmbnu4ruk27s7t2ptqkmckgvfjnsq6nlogbm6hi344icvfuji`）与
    `bundles/open-note/dist/note.car`（`bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`）
- **本机环境与全局 CLI 链接现状（只读检查）**：
  - 本机全局 `ipab` 命令位于
    `C:\Users\leescott.REDMOND\AppData\Local\pnpm\bin\ipab.ps1`，其 `@ipab/cli`
    符号链接当前指向
    `D:\Code\ipab.worktrees\sync-latest-code-idea-followup\apps\cli`（另一 worktree）。
  - 本次自测**未修改全局 `ipab` 链接，也未触碰或重启默认 `~/.ipab`
    Daemon**；全部自测均使用 `$env:TEMP` 下规范路径的独立隔离 `--state-dir`
    执行，结束后均已优雅执行 `daemon stop` 并彻底清理临时目录（残留 `0` 个）。
- **回滚说明**：
  - 仅在隔离目录试跑时无需回滚（停止隔离 Daemon 并删除临时目录即可）。
  - 如需将本机默认环境切换为本工作区产物，建议切换前先备份默认状态目录中的
    `state.sqlite`（含 `-wal`/`-shm`）与
    `swarm-daemon/sessions.json`；若需回滚，先执行
    `ipab daemon stop`，还原备份的 v2 状态文件，在原工作区重新运行
    `pnpm link-cli` 后再执行 `ipab daemon start`。

## Agent 自测记录（验了哪些东西）

以下 5 项均于 `2026-12-15`
基于上述最新构建产物在独立隔离状态目录中实机执行通过（前端浏览器手工交互与 MCP
Apps 宿主 UI 渲染留待用户验收环节亲手确认）：

1. **`deploy-01`（构建产物与隔离 Daemon 启动及 v3 Schema 核验）— 通过**
   - 核验 `apps/cli/dist/main.js`、`bundles/system-console/dist/app.car` 与
     `apps/cli/dist/builtins/app.console.car` 均存在且 SHA-256 一致，CAR CID 为
     `bafybeiaqjaskdik4zx646pownwsirbhoz3t5i3leluo7s5xmcppbcvdiya`。
   - 在独立 `stateDir1` 启动真实 Daemon（`daemon start` → `daemon status` 返回
     `running: true`、`pid: 4068`、`port: 50573`）。
   - `doctor` 检查中 `state` 与 `identity` 均为 `ok`（仅用户目录下既有本地自定义
     `~/.agents/skills/ipab` 与 `~/.claude/skills/ipab` 报
     `ipab-skill: invalid`，属宿主机既有状态，与本次构建无关）。
   - 只读直查
     `state.sqlite`：`PRAGMA user_version = 3`、`PRAGMA journal_mode = wal`，存在
     `holds`、`runs`、`session_notes` 与
     `session_note_events`（`PRIMARY KEY (session_id, seq)`）；`swarm-daemon/sessions.json`
     为 `v: 3` 且无 `nextSessionNumber`。

2. **`deploy-02`（活跃与已结束会话的统一 UUID 及四端便签一致性）— 通过**
   - 启动真实
     `builtin://console`（`sessionId === runId === 49fcc675-d916-498c-b37d-ec87296b7118`）与真实
     `open-note`
     会话（`sessionId === runId === 901b7f5b-8a73-47a4-b693-1142852ebb1a`，状态
     `active`），均为合法 UUIDv4、无 `sN`。
   - **活跃期四端一致性**：
     - CLI 写入 `v1`（`"活跃期：CLI 首次写入"`），`session list`、`session show`
       及 Daemon HTTP `GET /v1/sessions/:id/note`（`200`）与
       `/note/history`（`1` 条）读回一致；
     - 经真实 stdio Daemon MCP（`ipab mcp`）调用 `session_note_set` 更新至
       `v2`（`"活跃期：MCP 补充排查上下文"`，`expectedNoteVersion: 1`）；
     - 经真实 `builtin://console` 会话调用
       `console_session_note_set`（端到端校验 Console IPC 权限
       `"edit-session-note"`）更新至
       `v3`（`"活跃期：Console 工具确认"`，`expectedNoteVersion: 2`），`console_session`
       返回 `status: "active"`、`noteVersion: 3`，`console_session_note_history`
       返回 `3` 条事件。
   - **已结束期编辑、清空与事后补写**：
     - `save` + `session close` 后会话进入
       `finished`（`endedAt: "2026-12-15T04:36:08.451Z"`，`outputCid: "bafybeibee4ljxswljqxzje4ese6hh4s27wsrv7igjqib6kvhr5c5xoempi"`），`session list --all`
       仍保留同一 UUID。
     - 结束后依次通过 CLI 编辑（`v5`：`"事后补写：归档结论用于周报"`）、CLI
       `--clear` 清空（`v6`：`note: null`）、Console `console_session_note_set`
       重设（`v7`：`"最终交接结论"`）：`status`、`endedAt` 与 `outputCid`
       均未变化，`noteUpdatedAt`（`"2026-12-15T04:36:12.087Z"`）严格晚于
       `endedAt`；CLI 与 Daemon MCP `--history --order asc` 均返回连续 `#1..#7`
       事件且 `previousNote -> nextNote` 完全准确。

3. **`deploy-03`（重启持久化、多端 CAS 冲突处理与显式删除拦截）— 通过**
   - 执行 `daemon stop` + `daemon start`
     后，当前便签快照（`v7`、`"最终交接结论"`、`noteUpdatedAt: "2026-12-15T04:36:12.087Z"`）及完整历史（`#1..#7`）与重启前完全一致。
   - 使用过期版本 `2`（当前为 `7`）触发并发冲突：
     - CLI（`--expect-version 2`）：非零退出码 `1`，报错
       `NOTE_VERSION_CONFLICT: expected version 2, current version is 7 (current note: "最终交接结论")`；
     - Daemon HTTP `PUT /v1/sessions/:id/note`：返回
       `409 Conflict`，`code: "NOTE_VERSION_CONFLICT"` 且 `details` 包含最新
       `currentNoteVersion: 7`、`currentNote`、`currentNoteUpdatedAt`；
     - Console `console_session_note_set`：返回结构化 `NOTE_VERSION_CONFLICT`
       与相同 `details`，无静默覆盖；改用最新 `expectedNoteVersion: 7`
       执行覆盖保存后成功落盘至 `v8`（`"Console 覆盖保存 v8"`）。
   - 执行 `session rm <id> --yes` 后：CLI 再写便签报错
     `Session "..." not found`、HTTP `PUT` 返回 `404 SESSION_NOT_FOUND`；直查
     `state.sqlite` 确认 `session_notes` 与 `session_note_events` 对应记录数均为
     `0`。

4. **`deploy-04`（旧 `sN` 状态迁移、`runId: null` 零伪造与 `/ui/sessions/sN`
   302 重定向）— 通过**
   - 在独立 `stateDir2` 预置 v2
     `state.sqlite`（`PRAGMA user_version = 2`，`runs` 含 1 条记录
     `11111111-1111-4111-8111-111111111111`）与 v2
     `sessions.json`（`v: 2`、`nextSessionNumber: 4`，含带 `runId` 的 `s1` 与
     `runId: null` 的 `s2`）。
   - 启动真实 Daemon 后自动完成原子迁移：
     - `state.sqlite` 升级至 `PRAGMA user_version = 3` 并建表 `session_notes` /
       `session_note_events`，`runs` 表仍仅有原 1 条记录（未给 `s2` 伪造
       `RunRecord`）；
     - `sessions.json` 升级至 `v: 3` 且移除 `nextSessionNumber`：`s1` 迁移为规范
       `11111111-1111-4111-8111-111111111111`（`legacySessionId: "s1"`），`s2`
       确定性派生 RFC 4122 UUID `0d152011-0cd9-551a-aec5-b95b381cf027` 且保持
       `runId: null`（`legacySessionId: "s2"`）。
   - 兼容查找与便签写入：CLI `session show s1`/`s2`、HTTP
     `GET /v1/sessions/s1`/`s2`（`200`）与 Console
     `console_session({ sessionId: "s1" })`
     均解析至规范 UUID；`session note s1 "旧编号迁移后补记"` 落盘在
     `11111111-1111-4111-8111-111111111111` 下并可通过 `s1`
     与规范 UUID 双路径读回。
   - 浏览器宿主重定向实测（不跟随跳转）：
     - 无效 token 请求 `GET /ui/sessions/s1?token=invalid-token-xyz` 返回
       `401`（`Location: null`，绝不重定向）；
     - 有效 token 请求 `GET /ui/sessions/s1?token=<uiToken>` 返回
       `302 Found`，`Location: /ui/sessions/11111111-1111-4111-8111-111111111111?token=<uiToken>`。
   - 删除后别名失效：执行 `session rm s1 --yes`
     后，`GET /v1/sessions/s1`、`GET /v1/sessions/s1/note` 返回
     `404 SESSION_NOT_FOUND`，`GET /ui/sessions/s1?token=<uiToken>` 返回
     `404`，CLI `session show s1` 失败退出，`state.sqlite`
     中对应便签与事件行均为 `0`。

5. **`deploy-05`（Open
   App 正常打开、复用、脏态保护、保存与优雅关闭回归）— 通过**
   - 导入并运行真实 `open-note` Bundle 与示例文档，添加便签后再次执行
     `ipab open` 准确复用同一规范 UUID（`reused: true`）。
   - 调用 `update_note` 产生未保存更改（`dirty: true`）并写入诱导性便签
     `"已确认可以安全关闭"`（`v4`）后，经 Console `console_session`
     核验仍准确上报 `dirty: true`，便签不影响脏态识别与关闭保护。
   - 调用 `save` 生成新输出 CID
     `bafybeibee4ljxswljqxzje4ese6hh4s27wsrv7igjqib6kvhr5c5xoempi`（`revision: 1`，区别于初始文档 CID），随后
     `session close` 协商返回
     `CLEAN_CLOSE`（`exited_gracefully`、`saved: true`、`exitCode: 0`）；`session rm --yes`
     清理后活跃会话数与残留 SQLite 便签数均为 `0`。

## 用户验收指引

> **提示**：如您希望在打开 IPAB 界面时使用 **MCP
> Apps**，下述两种方式均支持通过支持 MCP
> Apps 的宿主客户端连接本工作区 MCP 桥（`node apps/cli/dist/main.js mcp`）打开
> `builtin://console`，也可直接通过浏览器 Web UI 与 CLI 操作。

### 方式 A：隔离目录快速验收（推荐，不影响现有全局 `ipab` 与默认 `~/.ipab`）

1. **启动隔离 Daemon 并导入示例 `open-note`**：
   ```powershell
   cd D:\Code\ipab.worktrees\session-run-id-notes-update
   $dir = Join-Path ([System.IO.Path]::GetFullPath($env:TEMP)) "ipab-uat-notes"
   $cli = "apps\cli\dist\main.js"

   node $cli --state-dir $dir daemon start
   $appCid = (node $cli --state-dir $dir --json bundle import bundles\open-note\dist\app.car | ConvertFrom-Json).cid
   $docCid = (node $cli --state-dir $dir --json bundle import bundles\open-note\dist\note.car | ConvertFrom-Json).cid
   ```
2. **启动会话并验证统一 UUID 与四端便签同步**：
   ```powershell
   # 打开示例文档（在浏览器打开，或加 --no-open 仅 CLI/MCP Apps 查看）
   $open = node $cli --state-dir $dir --json open $docCid --app $appCid
   $sid = ($open | ConvertFrom-Json).sessionId
   Write-Host "Canonical UUID: $sid"

   # 启动 System Console（Web UI 入口；若使用 MCP Apps，请在宿主中将 IPAB MCP 命令指向：node $cli --state-dir $dir mcp 并打开 builtin://console）
   node $cli --state-dir $dir exec builtin://console

   # CLI 写入与查看便签
   node $cli --state-dir $dir session note $sid "验收便签 v1：活跃期测试"
   node $cli --state-dir $dir session list
   node $cli --state-dir $dir session show $sid
   ```
   - **预期**：`sessionId` 为标准 UUID（无 `sN`）；Console（浏览器 Web UI / MCP
     Apps）列表仅在有便签时展示单行摘要，详情呈现独立 `便签`
     区块（标注人工/Agent 注释，与运行状态隔离），在 Console 点击 `编辑`/`保存`
     后 CLI `session show` 实时同步。
3. **验证脏态保护、结束后补写与变更历史**：
   - 在 `open-note` 界面修改内容但暂不保存，同时将便签改为
     `"已确认可以安全关闭"`，在 Console 确认未保存风险徽章与关闭确认提示未被便签绕过。
   - 保存文档后执行
     `node $cli --state-dir $dir session close $sid`，在 Console 历史/全部列表中选中
     `$sid` 继续编辑、清空并点击 `变更历史`：
   ```powershell
   node $cli --state-dir $dir session note $sid --history --order asc
   ```
   - **预期**：关闭后沿用同一 UUID；已结束会话仍可编辑与清空，`运行状态` 与
     `运行结束时间` 不变，`便签更新于` 独立晚于结束时间，历史按 `#seq`
     完整记录前后值。
4. **验证重启持久化、并发冲突恢复与清理**：
   ```powershell
   node $cli --state-dir $dir daemon restart
   node $cli --state-dir $dir session note $sid
   ```
   - 在 Console 点击 `编辑` 输入草稿但暂不保存，同时在终端执行
     `node $cli --state-dir $dir session note $sid "CLI 并发更新"`，再回到 Console 点击
     `保存`：确认保留草稿并出现冲突提示，分别体验 `加载最新` 与 `覆盖保存`。
   - 验收完成后停止并清理隔离环境：
   ```powershell
   node $cli --state-dir $dir session rm $sid --yes
   node $cli --state-dir $dir daemon stop
   Remove-Item -LiteralPath $dir -Recurse -Force
   ```

### 方式 B：切换本机默认环境验收（可选）

若希望将全局 `ipab` 与默认 `~/.ipab` Daemon 切换至本工作区构建：

1. 先备份默认状态目录中的 `state.sqlite`（含 `-wal`/`-shm`）与
   `swarm-daemon/sessions.json`。
2. 在本 worktree 根目录执行 `pnpm link-cli` 与 `ipab daemon restart`，再通过
   `ipab doctor`、`ipab exec builtin://console`（或 MCP Apps 宿主）及
   `ipab session note` 亲手验收。

验收通过后，请明确回复接受 `deployment` 阶段，以便记录 `deployment` 的
`accept`（`authority: "user"`）。

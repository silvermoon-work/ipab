# 部署记录（Ledger）

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **对齐用例**：[TC-12：全仓构建与真实 Daemon + `open-note` CLI / Browser Host 端到端全流程验收](../test-spec/cases/TC-12.md)
> **接受方式**：`delegated`（经用户显式授权委托 Agent 完成真实端到端自测后记录接受，并完整提供远程机器准备与命令行 /
> GUI 验收指引供用户后续亲手验收）

---

## 1. 部署版本与环境摘要

- **代码分支**：`agents/open-sdk-output-bundle-review`
- **核心实现 Commit**：
  - `0acd7a7016d1b2b3c0a6c34f74e98357e1044bc1`（`feat(open-sdk): unify Editor API, confirmed save/close lifecycle, and detached Hot Exit drafts`）
  - `1ffe441933ee01ab6a99e1874a82f249b6ec151a`（`fix(cli): schedule idle timeout for no-client open sessions and post-callTool reactivation`）
- **Node.js / 包管理器要求**：
  - 根目录 `.node-version`：`26.14.0`（引擎范围
    `^22.15.0 || >=23.5.0`；本次自测实测环境为 Node `v26.13.1` +
    `pnpm@12.29.0`）
  - 包管理器：`pnpm@12.29.0`
- **真实 CLI 可执行入口**：`node apps/cli/dist/main.js`（注：`apps/cli/package.json`
  的 `bin.ipab` 指向 `dist/main.js`；`dist/cli.js` 为库导出模块）
- **核心交付包与构建产物清单**：
  - `packages/open-sdk`（`@ipab/open-sdk`）：统一极简 Editor API（`defineEditor`
    / `runEditor` / `bootEditorView`）、唯一确认动作 `save`（Checkpoint +
    CAS 写回）、严格 `confirmedCid` 退出规则与 Hot Exit 草稿原语
  - `apps/cli`（`@ipab/cli`）：本地 Daemon / IPC `saveOpenDraft` /
    `getOpenDraft` / `clearOpenDraft`、`local`
    Swarm 对称草稿挂载（`ipab://local/.ipab/drafts/swarms/<swarmKey>/<path>`）、`IPAB_SESSION_IDLE_TIMEOUT_MS`
    空闲超时被动休眠与 Browser Host 优雅关闭 / 草稿恢复横幅
  - `bundles/open-note/dist/`：
    - `app.car`（`2,084,256`
      bytes，CID：`bafybeidqq6enp6z4gnqoicw3i5z6qabmxlpc7q4wr437glzr5quoerqjgi`）
    - `note.car`（`1,241`
      bytes，CID：`bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`，Note
      v1 Schema
      CID：`bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi`）
    - `note-v2.car`（`1,448` bytes）
  - 迁移的模板与内置 Bundle：`templates/open-app`、`bundles/template-viewer`、`bundles/testcase-viewer`、`bundles/swarm-explorer`、`bundles/system-console`

---

## 2. Agent 端到端自测证据（TC-12）

本次自测在独立隔离目录
`D:\Code\ipab.worktrees\open-sdk-output-bundle-review\.e2e-tc12-state`（通过
`IPAB_STATE_DIR` 注入，由 `ipab daemon start`
自动创建以满足账户私有权限校验）中运行，未污染开发机默认 IPAB 状态。

### 2.1 初始化与注册（真实输出）

1. **启动隔离 Daemon**：
   - 命令：`node apps/cli/dist/main.js daemon start --json`
   - 结果：`{"status":"started","pid":51444,"port":50391,"stateDir":"D:\\Code\\ipab.worktrees\\open-sdk-output-bundle-review\\.e2e-tc12-state"}`
2. **导入 `bundles/open-note/dist/app.car` 并检查 `note.car` Schema**：
   - `bundle import bundles/open-note/dist/app.car --json` →
     `appCid = bafybeidqq6enp6z4gnqoicw3i5z6qabmxlpc7q4wr437glzr5quoerqjgi`（63
     blocks，2,084,256 bytes，validated）
   - `bundle inspect bundles/open-note/dist/note.car --json` →
     `inputCid = bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`，`schemaCid = bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi`
3. **注册精确 Schema 绑定并挂载示例笔记**：
   - `binding set bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi bafybeidqq6enp6z4gnqoicw3i5z6qabmxlpc7q4wr437glzr5quoerqjgi --swarm local --replace --json`
     → 成功写入 `local` Swarm 绑定
   - `fs set docs/demo-note --source bundles/open-note/dist/note.car --swarm local --replace --json`
     → 挂载成功
   - `fs stat ipab://local/docs/demo-note --json` →
     `cid = bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`（初始
     `inputCid`），`isBundle = true`，`readOnly = false`

### 2.2 场景 A：显式 Save 与脏改后优雅关闭（全部通过）

| 子场景                             | 会话 ID | 关键操作                                                                                                                                                       | 实测关键字段与 CID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 结论     |
| ---------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| A0：从未 `save` 过直接脏改后关闭   | `s2`    | `open --no-open` → `update_note`（`"Dirty Never Saved"`）→ Browser Host RPC `session_state` → `session close s2`                                               | 关闭前 `meta.revision = 1`, `meta.dirty = true`, `meta.confirmedCid = bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`；关闭返回 `status = "finished"`, `saved = false`, **`outputCid = bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`**（严格等于 `inputCid`）；关闭后 `fs stat` 仍为 `inputCid`                                                                                                                                                                            | **PASS** |
| A1：显式 `save` 后再脏改并优雅关闭 | `s3`    | `open --no-open` → `update_note`（`"Saved Note V1"`）→ `save` → `fs stat` → 再次 `update_note`（`"Unsaved Dirty After Save"`）→ `session close s3` → `fs stat` | `save` 返回 `status = "saved"`, **`bundleCid (savedCid1) = bafybeichzegxm7qetqfkjx6d4rnfk5vsevb4iastjkkpp3rs7um6renwne`**, `uri = "ipab://local/docs/demo-note"`；`fs stat` 同步更新为 `savedCid1`；二次脏改后 `meta.revision = 2`, `meta.dirty = true`, `meta.confirmedCid = savedCid1`；`session close s3` 返回 `status = "finished"`, `saved = true`, **`outputCid = bafybeichzegxm7qetqfkjx6d4rnfk5vsevb4iastjkkpp3rs7um6renwne`**（严格等于 `savedCid1`，未泄漏脏态）；`fs stat` 仍为 `savedCid1` | **PASS** |

### 2.3 场景 B：短超时 `IPAB_SESSION_IDLE_TIMEOUT_MS=2000` 下的 `dirty` Hot Exit、对称草稿、重开恢复与自动清理

1. **重启 Daemon 注入短超时**：
   - `daemon stop --json`（停止 `pid: 51444`）→ 设置
     `IPAB_SESSION_IDLE_TIMEOUT_MS=2000` → `daemon start --json`（启动
     `pid: 18792`, `port: 56126`）。
2. **打开会话并制造未保存脏改**：
   - `open ipab://local/docs/demo-note --no-open --json` → `sessionId = "s4"`,
     `bundleCid = savedCid1`（`bafybeichzegxm7qetqfkjx6d4rnfk5vsevb4iastjkkpp3rs7um6renwne`）。
   - `session call s4 update_note`（title: `"Hot Exit Draft Title"`, text:
     `"Unsaved content preserved across idle timeout hibernation"`）→
     `meta.revision = 1`, `meta.dirty = true`, `meta.confirmedCid = savedCid1`。
3. **自测中发现并已修复的边界 Bug（已合入
   `1ffe441933ee01ab6a99e1874a82f249b6ec151a`）**：
   - **初测现象**：在 `0acd7a70` 上，纯无头模式（仅执行 `ipab open --no-open` +
     `ipab session call update_note`，从未连接过浏览器 SSE 或 Viewport）未进入空闲超时计时。
   - **根因与修复**：`apps/cli/src/daemon-session-registry.ts` 原先仅在
     `status === "detached"` 时调度空闲定时器且 `callTool` 重激活后未重排。在
     `1ffe4419` 中已修复为：只要 `open`
     会话无任何持久附着客户端（`attachedViewports.size === 0 && attachedBrowserClients.size === 0`），即基于
     `Math.max(detachedAt, lastActivityAt, createdAt)`
     调度/重排空闲超时定时器，并补充 `TC-12` / `TC-13`
     自动化回归测试（67/67 相关测试通过，CLI 构建与 typecheck 全绿）。
4. **模拟 Browser Host SSE 连接后断开（等同关闭浏览器标签页）并验证 Hot
   Exit 闭环**：
   - 连接 `GET /ui/sessions/s4/events`（HTTP
     `200`）300ms 后断开连接，观察状态机立即流转：`detached` → 约 2s 后
     `closing` → `finished`。
   - `session show s4 --json` 实测结果：
     - `status = "finished"`, `saved = false`, `reason.code = "idle_timeout"`
     - **`session.outputCid = "bafybeichzegxm7qetqfkjx6d4rnfk5vsevb4iastjkkpp3rs7um6renwne"`**（`=== savedCid1`）
     - **`run.outputCid = "bafybeichzegxm7qetqfkjx6d4rnfk5vsevb4iastjkkpp3rs7um6renwne"`**（`=== savedCid1`，绝非草稿 CID）
   - `fs stat ipab://local/docs/demo-note --json` → 仍严格为 `savedCid1`。
   - `fs ls ipab://local/.ipab/drafts/swarms/local/docs --json`
     → 存在对称挂载草稿 `demo-note`：
     - **`draftCid = bafybeicavvljcbsyjt7acbdh4t3k5vpogqxqqqy3hlvrcfapfk2obpyoay`**（`size = 748`,
       `isBundle = true`）。
5. **重开检测 `pendingDraft`、恢复草稿、显式 `save` 与自动清理**：
   - 重新 `open ipab://local/docs/demo-note --no-open --json` →
     `sessionId = "s5"`, `bundleCid = savedCid1`。
   - Browser Host RPC `session_state` → `meta.pendingDraft` 非空且字段完全一致：
     ```json
     {
       "baseCid": "bafybeichzegxm7qetqfkjx6d4rnfk5vsevb4iastjkkpp3rs7um6renwne",
       "draftCid": "bafybeicavvljcbsyjt7acbdh4t3k5vpogqxqqqy3hlvrcfapfk2obpyoay",
       "remoteCid": "bafybeichzegxm7qetqfkjx6d4rnfk5vsevb4iastjkkpp3rs7um6renwne",
       "updatedAt": "2026-12-13T05:02:51.207Z"
     }
     ```
   - Browser Host RPC `restore_draft` → 内存 `model` 完整恢复为
     `{"title":"Hot Exit Draft Title","text":"Unsaved content preserved across idle timeout hibernation"}`，`meta.revision = 1`,
     `meta.dirty = true`, `meta.confirmedCid = savedCid1`,
     `meta.pendingDraft = null`。
   - `session call s5 save --json` → 返回
     `{"status":"saved","bundleCid":"bafybeicavvljcbsyjt7acbdh4t3k5vpogqxqqqy3hlvrcfapfk2obpyoay","revision":1,"uri":"ipab://local/docs/demo-note"}`（记为
     `savedCid2`）。
   - `fs stat ipab://local/docs/demo-note --json` → 已更新为
     `savedCid2`（`bafybeicavvljcbsyjt7acbdh4t3k5vpogqxqqqy3hlvrcfapfk2obpyoay`）。
   - `fs stat ipab://local/.ipab/drafts/swarms/local/docs/demo-note --json` 与
     `fs ls ipab://local/.ipab/drafts/swarms/local/docs --json` → 均返回
     `Path ... does not exist.`，本机草稿及空父目录已自动清理。
   - `session close s5 --json` →
     `{"sessionId":"s5","status":"finished","saved":true,"outputCid":"bafybeicavvljcbsyjt7acbdh4t3k5vpogqxqqqy3hlvrcfapfk2obpyoay"}`。

### 2.4 临时环境清理确认

- `node apps/cli/dist/main.js daemon stop --json` →
  `{"running":false,"stopped":true,"pid":18792,...}`
- `node apps/cli/dist/main.js daemon status --json` → `{"running":false,...}`
- 删除 `.e2e-tc12-state` 目录 → `Test-Path .e2e-tc12-state` 为
  `False`，工作区无残留临时文件。

---

## 3. 验收准备 Instructions（供 Remote 机器上的 Agent / 开发者执行）

> 目标：在远程机器上拉取最新代码、构建交付产物、在**独立临时 `IPAB_STATE_DIR`**
> 中启动真实本地 Daemon（不污染现有用户数据）、导入并绑定
> `open-note`，最后输出可直接访问的 `webUrl` 与 CLI 路径。

### 步骤 3.1：同步代码并构建工作区

```bash
git fetch origin
git checkout agents/open-sdk-output-bundle-review
git pull --ff-only origin agents/open-sdk-output-bundle-review

# 确认 Node.js 版本符合根目录 .node-version（推荐 >=22.20.0 / 26.14.0）且 pnpm 为 12.29.0
node -v
pnpm -v

pnpm install
pnpm exec turbo run build
```

确认以下构建产物存在：

- `apps/cli/dist/main.js`
- `bundles/open-note/dist/app.car`
- `bundles/open-note/dist/note.car`

### 步骤 3.2：配置独立验收 `IPAB_STATE_DIR` 并启动 Daemon

> **重要提示**：请让 `ipab daemon start` **自行创建**
> `IPAB_STATE_DIR`（不要预先手动
> `mkdir`），否则在 Windows 等平台上可能因继承共享目录 ACL 而触发
> `State storage requires a dedicated, account-only regular directory` 错误。
> 如需验收 Hot Exit 自动休眠，建议将 `IPAB_SESSION_IDLE_TIMEOUT_MS` 设为
> `5000`（5 秒，默认 10 分钟）。

**Linux / macOS（Bash）：**

```bash
export IPAB_STATE_DIR="$PWD/.ipab-acceptance-state"
rm -rf "$IPAB_STATE_DIR"
export IPAB_SESSION_IDLE_TIMEOUT_MS=5000

node apps/cli/dist/main.js daemon start --json
```

**Windows（PowerShell）：**

```powershell
$env:IPAB_STATE_DIR = Join-Path (Get-Location) '.ipab-acceptance-state'
if (Test-Path $env:IPAB_STATE_DIR) { Remove-Item -Recurse -Force $env:IPAB_STATE_DIR }
$env:IPAB_SESSION_IDLE_TIMEOUT_MS = '5000'

node apps/cli/dist/main.js daemon start --json
```

### 步骤 3.3：导入并绑定 `open-note`，挂载演示笔记并输出访问入口

**Linux / macOS（Bash）：**

```bash
# 1. 导入 open-note App CAR 并获取 APP_CID
APP_CID=$(node apps/cli/dist/main.js bundle import bundles/open-note/dist/app.car --json | tail -n 1 | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.cid);")

# 2. 获取 note.car 的精确 Note v1 Schema CID
SCHEMA_CID=$(node apps/cli/dist/main.js bundle inspect bundles/open-note/dist/note.car --json | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.schemaCid);")

# 3. 注册精确 Schema → App 绑定到 local Swarm
node apps/cli/dist/main.js binding set "$SCHEMA_CID" "$APP_CID" --swarm local --replace --json

# 4. 挂载 note.car 到 ipab://local/docs/demo-note 并确认初始 inputCid
node apps/cli/dist/main.js fs set docs/demo-note --source bundles/open-note/dist/note.car --swarm local --replace --json
node apps/cli/dist/main.js fs stat ipab://local/docs/demo-note --json

# 5. 打开一个初始会话，输出 webUrl（发给用户直接在浏览器打开验收）
node apps/cli/dist/main.js open ipab://local/docs/demo-note --no-open --json
```

**Windows（PowerShell）：**

```powershell
# 1. 导入 open-note App CAR 并获取 APP_CID
$appCid = (node apps/cli/dist/main.js bundle import bundles/open-note/dist/app.car --json | Select-Object -Last 1 | ConvertFrom-Json).cid

# 2. 获取 note.car 的精确 Note v1 Schema CID
$schemaCid = (node apps/cli/dist/main.js bundle inspect bundles/open-note/dist/note.car --json | ConvertFrom-Json).schemaCid

# 3. 注册精确 Schema → App 绑定到 local Swarm
node apps/cli/dist/main.js binding set $schemaCid $appCid --swarm local --replace --json

# 4. 挂载 note.car 到 ipab://local/docs/demo-note 并确认初始 inputCid
node apps/cli/dist/main.js fs set docs/demo-note --source bundles/open-note/dist/note.car --swarm local --replace --json
node apps/cli/dist/main.js fs stat ipab://local/docs/demo-note --json

# 5. 打开一个初始会话，输出 webUrl（发给用户直接在浏览器打开验收）
node apps/cli/dist/main.js open ipab://local/docs/demo-note --no-open --json
```

准备好后，向用户汇报：

- `IPAB_STATE_DIR` 路径与 CLI 入口 `node apps/cli/dist/main.js`
- 演示笔记 URI：`ipab://local/docs/demo-note` 及初始 `inputCid`
- `open` 输出的 `sessionId` 与
  `webUrl`（若从本机访问远端机器，请通过 SSH 端口转发将 `127.0.0.1:<port>`
  映射到本地后打开 `webUrl`）

---

## 4. 验收操作 Instructions（供用户亲手通过 GUI 或 CLI 验收）

### 4.1 Browser GUI 验收步骤

1. **打开会话界面**：
   - 在浏览器打开步骤 3.3 输出的 `webUrl`。
   - **预期**：编辑器正常加载初始笔记；操作栏只保留统一的 **Save**
     按钮（无多余的 `Checkpoint` / `Save Target` 分裂按钮），顶部 Browser
     Host 栏可见 **Close Session** 按钮，状态区显示初始 `confirmedCid` 与
     `clean` 状态。
2. **编辑并显式 Save**：
   - 修改标题与正文。
   - **预期**：界面出现 **Unsaved / dirty** 标记且 `revision`
     递增；此时在终端执行
     `fs stat ipab://local/docs/demo-note --json`，目标 CID 仍为初始
     `inputCid`。
   - 点击 **Save** 按钮。
   - **预期**：保存成功后 `dirty` 清除，`confirmedCid` 更新为新的
     `savedCid1`；终端 `fs stat ipab://local/docs/demo-note --json`
     的 CID 同步变为 `savedCid1`。
3. **脏改后点击 Close Session（三选一确认框与严格 `outputCid`）**：
   - 再次修改正文制造未保存脏改（不要点 Save）。
   - 点击顶部 **Close Session** 按钮。
   - **预期**：弹出三选一确认框（**Save & Close** / **Discard & Close** /
     **Cancel**）。
   - 选择 **Discard & Close**。
   - **预期**：会话优雅关闭；在终端运行
     `node apps/cli/dist/main.js session show <sessionId> --json` 查看
     `outputCid`，**严格等于
     `savedCid1`**（绝非脏修改）；`fs stat ipab://local/docs/demo-note --json`
     仍为 `savedCid1`，且 `ipab://local/.ipab/drafts/swarms/local/docs`
     无残留草稿。
4. **Hot Exit 空闲超时休眠、重开恢复横幅与保存后自动清理**：
   - 在终端重新打开会话：`node apps/cli/dist/main.js open ipab://local/docs/demo-note --no-open --json`，在浏览器打开新的
     `webUrl`。
   - 修改标题/正文使其变为 **Unsaved / dirty**，**不要点 Save 也不要点 Close
     Session**，直接关闭该浏览器标签页。
   - 等待超过 `IPAB_SESSION_IDLE_TIMEOUT_MS`（如 5 秒，实际可等 7–8 秒）。
   - **预期**：
     - 终端 `session show <sessionId> --json` 显示状态已变为
       `finished`、`reason.code = "idle_timeout"`，且
       `outputCid === savedCid1`；
     - `fs stat ipab://local/docs/demo-note --json` 仍为 `savedCid1`；
     - `fs ls ipab://local/.ipab/drafts/swarms/local/docs --json`
       可看到对称挂载的草稿 `demo-note`。
   - 再次运行
     `node apps/cli/dist/main.js open ipab://local/docs/demo-note --no-open --json`
     并在浏览器打开新 `webUrl`。
   - **预期**：顶部出现**草稿恢复横幅**（展示检测到未保存草稿，提供 **Restore
     Draft** 与 **Discard Draft**）。
   - 点击 **Restore Draft**。
   - **预期**：编辑器内容立即还原为刚才未保存的修改，`dirty` 变为
     `true`，`confirmedCid` 仍为 `savedCid1`。
   - 点击 **Save**。
   - **预期**：目标 `ipab://local/docs/demo-note` 更新为新的
     `savedCid2`，同时终端检查
     `fs ls ipab://local/.ipab/drafts/swarms/local/docs --json`
     确认草稿已被自动清理。

### 4.2 CLI / MCP 验收步骤

确保当前终端已设置与步骤 3.2 相同的 `IPAB_STATE_DIR`：

```bash
# 1. 打开会话并记录 sessionId
node apps/cli/dist/main.js open ipab://local/docs/demo-note --no-open --json

# 2. 通过 MCP 工具修改内存模型（不会写回 Target）
node apps/cli/dist/main.js session call <sessionId> update_note \
  --args '{"title":"CLI Saved V1","text":"Confirmed via CLI"}' --json

# 3. 确认 Target 尚未变化
node apps/cli/dist/main.js fs stat ipab://local/docs/demo-note --json

# 4. 显式调用 save 写回 Target，记录返回的 bundleCid（即 savedCid1）
node apps/cli/dist/main.js session call <sessionId> save --json

# 5. 确认 Target 已更新为 savedCid1
node apps/cli/dist/main.js fs stat ipab://local/docs/demo-note --json

# 6. 再次修改产生未确认脏改（不调 save）
node apps/cli/dist/main.js session call <sessionId> update_note \
  --args '{"title":"CLI Unsaved Dirty","text":"Should NOT become outputCid"}' --json

# 7. 优雅关闭会话：预期 outputCid === savedCid1（绝非脏修改）
node apps/cli/dist/main.js session close <sessionId> --json

# 8. 再次确认 Target 仍为 savedCid1，且无残留草稿
node apps/cli/dist/main.js fs stat ipab://local/docs/demo-note --json
node apps/cli/dist/main.js fs ls ipab://local/.ipab/drafts/swarms/local/docs --json
```

> **提示**：在 PowerShell 5.1 中运行 `session call --args`
> 时，若遇到单引号内双引号被原生命令行剥离，请将 JSON 写入临时文件并改用
> `--args-file ./args.json`，或对内部双引号做反斜杠转义（`'{\"title\":\"...\"}'`）。

### 4.3 清理验收环境步骤

验收完成后，停止临时 Daemon 并删除独立的验收状态目录：

**Linux / macOS（Bash）：**

```bash
node apps/cli/dist/main.js daemon stop --json
node apps/cli/dist/main.js daemon status --json
rm -rf "$IPAB_STATE_DIR"
```

**Windows（PowerShell）：**

```powershell
node apps/cli/dist/main.js daemon stop --json
node apps/cli/dist/main.js daemon status --json
Remove-Item -Recurse -Force $env:IPAB_STATE_DIR
```

## 5. 本机交互验收记录（2026-12-13）

### 5.1 环境与修复基线

- `main` 已快进至 `598a9981ccd1063d95446ac868780c32d51a00fd`。
  本轮验收包含尚未提交的本地修复，不代表原始提交独立通过全部验收。
- Node `26.14.0`、pnpm `12.29.0`；冻结安装、`pnpm link-cli`
  全仓 19 包构建及最终根 `pnpm check` 通过。
- 使用既有默认状态目录 `~/.local/share/ipab`，未清空原有数据。
  Daemon PID `9765`、端口 `52478`，保留
  `IPAB_SESSION_IDLE_TIMEOUT_MS=15000` 供继续验收。
- 本轮修复：Host 将 App 相对 `assetEntry` 转换为静态资源子树相对路径；
  Open Note 移除 Apply、统一 Save、自动同步内存脏态并等待在途编辑后保存；
  Browser Host 关闭前等待在途 View 调用；
  Template Viewer 正确响应 Host 深浅主题并保留独立页面的系统主题回退。
- 最终 Open Note App：
  `bafybeiawigtc4zwq3anljnibpfay6rwfisuuuc6urjetiwvjj66owyrrme`。
  主题修复后的 Template Viewer App：
  `bafybeig37amwgewl5odh6ugrlvgxkay53rugqpdqf6rzzsem5p5l43xq6i`。

### 5.2 用户操作与独立核对

- 初始 `inputCid`：
  `bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`。
- 用户在 `s37` 编辑并 Save：`rev=7`、`dirty=false`，
  `confirmedCid` 与 `fs stat` 一致，记录 `savedCid1`：
  `bafybeigigpgj2qbsn5v5uyjl2b5mmhmfhdywj776ubv66kahnvmix3ynoq`。
- `s37` 再次脏改后由用户确认三选一并 Discard & Close：
  Session、Run 输出与路径 CID 均严格等于 `savedCid1`，脏改未落盘。
- 新会话 `s43` 只编辑、从未 Save 后 Discard & Close：
  `saved=false`，Session/Run `outputCid === inputCid === savedCid1`。
- `s44` 用户制造脏态后直接关闭页面；断开最后 Browser SSE 后
  约 `15.018` 秒以 `idle_timeout` 结束。Session/Run 输出与原路径仍为
  `savedCid1`；对称草稿挂载于
  `ipab://local/.ipab/drafts/swarms/local/docs/demo-note`。
- `s46` 用户 Restore Draft 后核对内容正确、`rev=1`、`dirty=true`、
  `confirmedCid=savedCid1`；用户 Save 后 `dirty=false`，原路径更新为
  `savedCid2`，对称草稿路径自动删除：
  `bafybeiguxi67l4qdkd3m77x4bxqof5yy7blzocunahdypq573xreax7bua`。
- 用户确认 Console `s36` 各面板正常，Explorer `s41` 浏览与选中正常；
  Testcase Viewer `s38` 只读、主题和 MCP App 焦点同步正常；
  新 Template Viewer `s47` 预览、只读与主题切换正常。
  两个 Viewer 均无 Save/写回入口，内容 CID 未变。

### 5.3 明确边界与环境保留

- MCP Apps 焦点上下文可进入对话。Browser Host 页面内选中与详情正常，
  但其 `ui/update-model-context` 目前仅缓存并确认，没有桥接到 MCP 对话。
  HTTP 200 不代表 Agent 已收到上下文；此跨 Host 能力未作为已实现项验收。
- Template Viewer 尚未实现焦点上下文上报，本轮经范围确认仅修主题，
  不新增该功能，也不宣称模板焦点同步通过。
- 已清理本轮专用预检挂载及其草稿；保留正式 demo 内容、活跃验收会话、
  Daemon 和未提交修复，未执行发布、提交或推送。
- 本轮使用默认状态目录，**不可套用上一节临时目录删除命令**。
  结束短超时测试后如需恢复常规空闲时间，应先确认没有未保存会话，
  再不带该超时环境变量重启 Daemon。

### 5.4 本轮用户 Confirm 与提交收口

- 用户在完成逐项手动验收后明确要求“帮我在 Idea Confirm 验收通过”，并要求
  按 Silvermoon 规则推进到底；另行明确授权普通提交并推送至 `origin/main`。
- 第 5.1、5.3 节的“未提交”描述为交互验收当时的状态；上述补充修复现已提交于
  `94ce0bcdc31688218cc9209da5948a87dac002f9`，并在包含该 commit 的
  工作区再次执行根 `pnpm check` 通过。
- 本轮 deployment 接受来源为用户本人，使用 `authority=user`；
  历史 delegated 策略与历史事件完整保留，不把用户接受改记为 Agent 自验。
- 为本轮更新后的 implementation/deployment 真实文件夹 tree 追加匹配的
  submit/accept 元组；implementation 的 delegate 接受以前述已提交版本验证
  为依据，deployment 的 user 接受以前述用户实际操作和明确 Confirm 为依据。
- 第 5.3 节的两项能力边界继续有效，不因 Confirm 而标记为已实现。
  最终完成状态仍须以材料与事件普通同步至 primary 后的
  `silvermoon check-idea 2026121208466388 --json` 结果为准；
  不发布 npm、不强推、不停止或清空保留的验收环境。

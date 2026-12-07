# 部署记录（Ledger）

> 本文件记录 `open-sdk-mcp-apps`（M2）在 `deployment`
> 阶段的交付产物基线、Agent 实际自测结果与待用户亲手操作验收指引。本记录严格区分
> **Agent 已完成自测（`TC-26`）** 与
> **待用户亲手操作验收（`TC-27`–`TC-29`）**，未执行的真实宿主／浏览器手工项均未标记为已通过；待用户亲手验收并明确接受后再记录
> `deployment` 的 `accept`（`authority: "user"`）。

## 1. 交付产物与环境基线

### 1.1 分支与代码基线

- 关键 M2 提交：
  - `c80f61d`：`feat(open-sdk): add MCP Apps server and browser view subpaths`
  - `47afc8d`：`feat(m2): add ipab mcp bridge and MCP Apps support to open-note and testcase-viewer`
  - `2e43a3d`：`docs(m2): update open-sdk docs and record implementation ledger`
  - `30e6918`：`fix(open-note): stop polling and switch to read-only snapshot when session ends`（VS
    Code 真实宿主实测反馈修复）
- 交付说明与发布边界：
  - 当前为**本地仓库工作区真实构建产物验证**；
  - **尚未执行任何 npm 远端发布**（遵循 npm 发布授权边界，不推送包、不移动远端 tag、不修改 dist-tag）。
- 包交付校验：
  - `@ipab/open-sdk` 与 `@ipab/cli` 均已通过 `publint --strict` 打包交付校验。
- 回滚／清理说明：
  - 本次部署验证仅涉及本地工作区构建产物与隔离临时目录，未改动远端注册表；如需撤销手工验收期间在本地 Swarm 中创建的关联，可执行
    `ipab register remove <SCHEMA_CID> --swarm <url-or-alias>`，或直接删除隔离测试使用的
    `--state-dir`。

### 1.2 真实构建产物与 CID 清单

| 产物路径                                                                 | 用途说明                                                   | 真实 CID                                                      | 大小（bytes） |
| ------------------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------------- | ------------: |
| `bundles/open-note/dist/app.car`                                         | `open-note` 可读写 App Bundle（含 `30e6918` 轮询收尾修复） | `bafybeifdexxwyrezlimlrunlocmoa22qnhj65tysj3wjt4yva74w2ulxly` |     2,184,361 |
| `bundles/open-note/dist/note.car`                                        | 样例 Note Bundle（v1）                                     | `bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm` |         1,241 |
| `bundles/open-note/dist/note-v2.car`                                     | 样例 Note Bundle（v2）                                     | `bafybeidfg5o3jn4isqmu2xnwbgkolqsi6nlpdjjuys5f4d7h4uvig5p3vu` |         1,448 |
| `bundles/testcase-viewer/dist/app.car`                                   | `testcase-viewer` 只读 App Bundle                          | `bafybeig7uhc2hpl6m3su5og44mdmylk7zxc3637x7z3sjmdcridhu4lss4` |     4,285,657 |
| 自测样例 `testcase.car`（源目录 `packages/testlab/examples/shell-case`） | 样例 Test Case Bundle                                      | `bafybeibhl75ecwcm4ze2eb323qorxl45pxausspyluxfmih755gscwqngm` |         7,888 |

## 2. Agent 实际部署自测结果

### 2.1 执行状态总览

| 用例                                          | 状态                                  | 说明                                                                                                                                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TC-26`（`ipab mcp` stdio 端到端联调）        | **已通过（Agent 实测）**              | 在隔离临时 `--state-dir` 下使用真实打包 CAR 与官方 MCP SDK stdio 客户端完成端到端联调                                                                                                                                                                                                         |
| `TC-27`（`basic-host` 浏览器互操作）          | **可选（已由真实 VS Code 宿主覆盖）** | 可选参考宿主交叉验证；用户已完成真实 VS Code 宿主端到端验收                                                                                                                                                                                                                                   |
| `TC-28`（VS Code `open-note` 读写闭环）       | **已通过（用户实测验收）**            | 用户在真实 VS Code Copilot Chat 中完成打开、分块共振（`block-0`/`title` 切换）、翻译迭代与动态刷新、发现并复测修复关闭后轮询收尾，以及两轮 Finish 存回新 CID（`bafybeibzigvnrme3aodrqjrn75falxkyweijq52fiu335wq4jub42ipwcq` → `bafybeibh5ahjuhjgfridby4gycxm2q3sdiit4m3dv6tgedf7jypwbhozma`） |
| `TC-29`（VS Code `testcase-viewer` 只读闭环） | **已通过（用户实测验收）**            | 用户在真实 VS Code Copilot Chat 中与 `s2` 并发打开 `s3` 只读视图（`ui://s3--ipab-testcase-viewer/viewer`），确认只读渲染且无写工具暴露                                                                                                                                                        |

### 2.2 `TC-26` 真实自测记录

- **执行环境**：完全隔离的临时 `--state-dir`，通过
  `node apps/cli/dist/main.js --state-dir <tmp> mcp` 拉起真实 `ipab mcp`
  进程，使用官方 `@modelcontextprotocol/sdk` 的 `Client` 与
  `StdioClientTransport` 驱动协议交互。
- **验证项与实测结果**：
  1. **stdio 信道隔离**：全过程 `stdout`
     零杂散输出（`transportErrors: 0`），诊断日志全部隔离输出至 `stderr`。
  2. **打开可读写样例 `note.car`（会话 `s1`）**：
     - `ipab_open` 成功创建会话 `s1`，返回
       `viewTool: "s1__show_note"`、`resourceUri: "ui://s1--ipab-open-note/editor"`，并暴露 7 个
       `s1__*` 工具。
     - `resources/read` 读取 `ui://s1--ipab-open-note/editor`，校验
       `mimeType === "text/html;profile=mcp-app"`，反向改写后的
       `contents[0].uri` 与请求 URI 一致；返回 HTML 大小 **38,242 bytes**，包含
       `#ipab-mcp-app-config` `toolMap`。
  3. **并发乐观锁与内容更新**：
     - 调用 `s1__update_note` 传入过期版本
       `expectedRevision: 99`，服务端原子拒绝并返回 `status: "conflict"`；
     - 传入当前版本 `expectedRevision: 0`，正常更新正文并推进至 `revision: 1`。
  4. **持久化快照与完成存回**：
     - 调用 `s1__checkpoint` 与 `s1__finish` 均成功执行，最终产出新 Bundle CID
       `bafybeiczjkoq7vtbwrh73hvzgkefhgupg3eazjto6rvah7klwmwfscko5q`（与原始
       `note.car` CID
       `bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`
       不同，原输入保持不可变）。
  5. **打开只读样例 `testcase.car`（会话 `s2`）**：
     - `ipab_open` 成功创建会话
       `s2`（`readOnly: true`、`resourceUri: "ui://s2--ipab-testcase-viewer/viewer"`）。
     - `resources/read` 返回 HTML 大小 **283,341 bytes**，包含对应会话的
       `#ipab-mcp-app-config` `toolMap`。
     - 工具列表仅暴露
       `s2__show_testcase`、`s2__read_testcase`、`s2__session_state`，不暴露任何写入工具或
       `checkpoint` / `finish` 等写生命周期工具。
  6. **会话生命周期与进程回收**：
     - 调用 `ipab_list_sessions` 与 `ipab_close_session(s2)` 正常关闭只读会话；
     - 关闭 stdio 客户端后，子进程干净退出、零残留进程。
- **边界说明**：`TC-26` 中涉及人工在桌面浏览器打开 `webUrl`
  观察渲染效果的部分，以及 `TC-27`–`TC-29` 的真实 VS Code / `basic-host`
  宿主界面交互，均留待用户按第 3 节指引亲手验收。

## 3. 待用户亲手操作验收指引（`TC-27`–`TC-29`）

### 3.1 配置 VS Code `.vscode/mcp.json`

在工作区 `.vscode/mcp.json` 中配置固定 `ipab mcp`
stdio 入口（无需为具体 Bundle 或 App 修改配置）。

- **方式 A：直接指向当前仓库构建产物（推荐本地验收）**

```json
{
  "servers": {
    "ipab": {
      "type": "stdio",
      "command": "node",
      "args": ["apps/cli/dist/main.js", "mcp"]
    }
  }
}
```

- **方式 B：若已在环境 PATH 中安装全局 `ipab` CLI**

```json
{
  "servers": {
    "ipab": {
      "type": "stdio",
      "command": "ipab",
      "args": ["mcp"]
    }
  }
}
```

> 若使用指定 Swarm 而非默认 Swarm，可在 `args` 中加入
> `"--swarm", "<url-or-alias>"`（置于 `"mcp"` 之前）。

### 3.2 注册样例 App 与导入样例数据到本地 Swarm

在仓库根目录执行以下 PowerShell 命令（将 `<url-or-alias>`
替换为本地已配置的 Swarm 别名或配置 URL，如 `work`；若已通过 `ipab swarm use`
设置默认 Swarm，可省略 `--swarm <url-or-alias>`）：

```powershell
# 1. 导入两个 App Bundle CAR 与样例 Note CAR
$openNoteApp = (node .\apps\cli\dist\main.js --json bundle import .\bundles\open-note\dist\app.car | ConvertFrom-Json).cid
$noteV1 = (node .\apps\cli\dist\main.js --json bundle import .\bundles\open-note\dist\note.car | ConvertFrom-Json).cid
$noteV2 = (node .\apps\cli\dist\main.js --json bundle import .\bundles\open-note\dist\note-v2.car | ConvertFrom-Json).cid
$viewerApp = (node .\apps\cli\dist\main.js --json bundle import .\bundles\testcase-viewer\dist\app.car | ConvertFrom-Json).cid

# 2. 构建并导入样例 Test Case Bundle（shell-case）
$testCase = (node .\apps\cli\dist\main.js --json bundle build .\packages\testlab\examples\shell-case | ConvertFrom-Json).cid

# 3. 查询各样例的精确类型 CID（查看输出中的 type / schema CID）
node .\apps\cli\dist\main.js bundle inspect .\bundles\open-note\dist\note.car
node .\apps\cli\dist\main.js bundle inspect .\bundles\open-note\dist\note-v2.car
node .\apps\cli\dist\main.js bundle inspect $testCase

# 4. 将精确类型 CID 注册到对应 App（将 <TYPE_CID_*> 替换为上一步查到的实际 CID）
node .\apps\cli\dist\main.js register set <TYPE_CID_NOTE_V1> $openNoteApp --swarm <url-or-alias>
node .\apps\cli\dist\main.js register set <TYPE_CID_NOTE_V2> $openNoteApp --swarm <url-or-alias>
node .\apps\cli\dist\main.js register set <TYPE_CID_TESTCASE> $viewerApp --swarm <url-or-alias>
```

### 3.3 三步手工验收清单

#### 步骤 1：VS Code 读写闭环（`TC-28`）

1. 在 VS Code Copilot
   Chat 中发送：`请用 ipab 打开 <$noteV1 或 bundles/open-note/dist/note.car>`，确认 Agent 调用
   `ipab_open` 并调用
   `s1__show_note`（若宿主未在同轮刷新动态工具列表，可在下一轮提示其调用
   `s1__show_note`）。
2. 确认对话流内直接渲染出 `ui://` 嵌入编辑视图（无外网请求、无控制台报错）。
3. **上下文共振**：点击视图中的某个 Markdown 分块使其高亮，随后在对话中发送：`把刚才选中的这一段改得更简洁`，确认 Agent 识别焦点块并调用
   `s1__update_note`，且嵌入 UI 在 `1.5s` 内自动刷新到新 revision。
4. **未保存草稿冲突保护**：在嵌入 UI 编辑框中输入未提交草稿（不点 Apply），同时让 Agent 再次调用
   `s1__update_note`
   修改正文；确认顶部出现冲突提示条且未覆盖本地输入，并依次验证“保留本地并强制应用”与（再次制造冲突后的）“放弃本地并重新加载”。
5. **关闭面板不等于 Finish**：关闭对话流中的嵌入 UI 面板，调用
   `ipab_list_sessions` 确认 `s1` 仍存活，再调用 `s1__show_note`
   验证可重新打开视图。
6. **显式 Checkpoint 与 Finish**：先让 Agent 执行
   `checkpoint`（确认返回中间 CID 且会话仍存活），再显式执行
   `finish`（确认返回最终新 Bundle CID 并关闭会话）；用
   `node .\apps\cli\dist\main.js get <FINAL_CID>` 核对内容与最终编辑一致。

#### 步骤 2：VS Code 只读闭环（`TC-29`）

1. 复用与步骤 1 完全相同的 `.vscode/mcp.json`，在 Copilot
   Chat 中发送：`请用 ipab 打开 <$testCase>`，确认 Agent 调用 `ipab_open` 与
   `<sessionId>__show_testcase`。
2. 确认对话流内渲染只读 `testcase-viewer`
   视图（含“只读查看模式”提示，无编辑／保存控件）。
3. **只读共振**：依次点击视图中的拓扑节点、执行步骤与断言源码区块，并在对话中直接提问（例如：`解释我刚选中的这一步和断言逻辑`），确认 Agent 能精准引用所选区块作答。
4. **写入拒绝**：在对话中要求 Agent 修改某条断言并 finish 保存，确认工具列表中不存在写入工具与
   `checkpoint` / `finish` 工具，Agent 明确拒绝修改，底层 Bundle 无变更。
5. 调用 `ipab_close_session` 关闭只读会话，确认 `ipab_list_sessions`
   不再列出该会话且无残留子进程。

#### 步骤 3：可选参考宿主交叉验证（`TC-27`）

如需与官方 MCP Apps 参考宿主交叉验证协议兼容性，可在独立终端启动单个 Open
App 的回环 `/mcp` 端点：

```powershell
# 启动 open-note 或 testcase-viewer，复制输出 JSON 中的 interfaces.mcp.url（http://127.0.0.1:<port>/mcp）
node .\apps\cli\dist\main.js open $noteV1 --no-open --swarm <url-or-alias>
# 或直接 exec：
node .\apps\cli\dist\main.js exec $openNoteApp $noteV1 --no-open
node .\apps\cli\dist\main.js exec $viewerApp $testCase --no-open
```

随后在独立临时目录启动 `@modelcontextprotocol/ext-apps` 的
`examples/basic-host`，将 `SERVERS` 指向上述 `http://127.0.0.1:<port>/mcp`，按
`test-spec/cases/tc-27.md` 核验
`ui/initialize`（`2026-01-26`）握手、离线 CSP、选区
`ui/update-model-context`、轮询刷新与草稿冲突条。

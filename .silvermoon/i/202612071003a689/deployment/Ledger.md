# 部署记录（Ledger）

> 对应 Idea：`202612071003a689`（`daemon-mcp-server`）。
> 阶段策略：`deployment` =
> `consensus`（默认），需由用户亲手验证真实部署结果后显式接受。
> 本文件记录 Agent 已完成的本地部署与自测证据，以及供用户逐条执行的验收步骤。

## 部署内容（部署了哪些东西）

| 项目        | 值                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------- |
| 版本        | `@ipab/cli@0.1.0-rc.17`（工作区构建，未发布到 npm）                                             |
| 功能提交    | 见下方“修订记录”（当前 HEAD 含测试与代理健壮性修复）                                            |
| 实现提交    | `cc2b106`（常驻 Daemon MCP Server + 极薄 stdio 代理）                                           |
| 分支 / 远端 | `main` → `origin/main`（`silvermoon-work/ipab`）                                                |
| 部署方式    | `pnpm link-cli` → `pnpm add --global @ipab/cli@link:<repo>`                                     |
| 部署目标    | 本机 pnpm 全局 bin：`%LOCALAPPDATA%\pnpm\bin\ipab.cmd`（实测 `ipab --version` = `0.1.0-rc.17`） |
| 回滚方式    | `pnpm add --global @ipab/cli@0.1.0-rc.14`（部署前的全局版本）                                   |

**已知环境问题（需用户注意）**：PATH 中排在前面的是 npm 全局安装的旧版
`C:\Program Files\nodejs\ipab.cmd`（`0.1.0-rc.14`，**不认识 `mcp`
子命令**）。因此直接敲
`ipab` 会命中旧版；要使用本次部署的能力，请使用
`%LOCALAPPDATA%\pnpm\bin\ipab.cmd`，或把该目录前置到 PATH，或把 npm 全局版本也升级到
`rc.17`。Agent 未擅自改动 npm 全局安装与 PATH 顺序。

## Agent 自测记录（验了哪些东西）

以下均为本机真实执行结果（非推断）：

1. **自动化测试**：`pnpm --filter @ipab/cli exec vitest run`（6 个新测试文件）
   → **54 passed (54)**；`pnpm --filter @ipab/cli test-ci` → **770 passed / 383
   skipped / 0 failed**；仓库根 `pnpm check` → **48/48 turbo tasks 成功，exit
   0**。
2. **全局安装生效**：`%LOCALAPPDATA%\pnpm\bin\ipab.cmd --version` →
   `0.1.0-rc.17`。
3. **`ipab mcp` 冷启动（对应 TC-49 的自动化等价物）**：在全新
   `--state-dir`（此前不存在
   Daemon、无 `endpoint.json`）下启动 `ipab mcp`，通过 stdin 发送
   `initialize` → `notifications/initialized` → `tools/list`：
   - 自动拉起常驻 Daemon，stderr 输出
     `IPAB daemon is running in the background. UI: http://127.0.0.1:<port>/`；
   - 生成受保护 `endpoint.json`，字段仅 `pid` / `port` /
     `token`（无明文 Token 写入任何
     Host 配置）；
   - `initialize` 成功返回 `serverInfo.name = "ipab-daemon"`；
   - `tools/list` 返回 **36 个工具 = 34 个模型可见 + 2 个
     `visibility: ["app"]`**
     （`session_ui_fetch`、`session_ui_call`）。
4. **回环安全边界（TC-44/45 自动化已覆盖并真实通过）**：`/mcp` 的
   `POST`/`GET`/`DELETE`
   缺失或错误 Bearer 一律 403；非回环 `Host`、非预期 `Origin` 一律 403；
   16 MiB 以上请求体返回 413；超过 `MAX_MANAGED_SESSIONS` 返回
   `MAX_SESSIONS_REACHED`。
5. **显式生命周期与空闲退出（TC-20/47/48 自动化已覆盖）**：视口 `DELETE /mcp`
   仅把
   Session 置为 `detached` 且不关闭 App 进程、不终结 run；`hasActiveWork()` 在
   `starting`/`active`/`detached` 与未关闭视口存在时为 `true`，全部 `finished`
   且视口
   关闭后为 `false`。
6. **代理容错（TC-40–TC-43 自动化已覆盖）**：冷启动发现端点并复用
   `Mcp-Session-Id`；遇到 401/403/404/连接中断时静默重建会话并对幂等请求重试一次；
   非幂等写返回 `DAEMON_RESTARTED_RETRYABLE` 而非静默重发；stdin 关闭时发送
   `DELETE /mcp` 后退出。

**未验证（需真实 Agent Host 与浏览器，属用户验收范围）**：真实 VS Code / Claude
Desktop
的 MCP 接入与工具列表显示、Daemon 手动重启后的无感重连、MCP Native
Frame 的真实渲染与
重复 `session_view` 焦点保持、纯文本宿主降级、跨终端 `ipab open`
接管、强杀进程后的
Console 展示。

## 修订记录

第二轮（同版本 `0.1.0-rc.17`，重新构建并通过 `pnpm check`
后全局链接自动生效）额外修复
两处代理健壮性缺陷，均已由新增用例覆盖：

1. Daemon 错误响应体携带
   `id: null`（如 413/403）时原样转发，导致发起请求的客户端 id
   永不回应而挂起；现补发绑定该 id 的 `UPSTREAM_HTTP_ERROR`。
2. `onShutdown` 清理回调抛错会让 `run()` 永不 resolve（进程挂起 + 未处理拒绝）；
   现捕获并记录诊断，保证正常退出。

同时复核了另一份报告提出的「`DELETE /mcp` 后 `viewports`
残留导致 Daemon 无法空闲退出」：
用真实 Daemon 复测（两个客户端 `terminateSession()` 后
`activeViewportCount() === 0`、
`hasActiveViewports() === false`）**未复现**，未改动该路径；建议在真实 Agent
Host 上
按 TC-55/TC-56 再观察一次。

第三轮（TC-35 / TC-39 修订）：

- TC-35 与技术规格明确区分 `session_ui_call`（App）与 `session_call`
  （模型），保留既有 SDK app-only 工具兼容性与原始 MCP 结果。
- `session_ui_fetch` 增加 `webUrl`，Shell 在加载期间提供回退入口；
  iframe 错误或 10 秒未完成 App 握手时明确提示降级，缺失／非法 URL 时提示
  `session_call`。重复视图不重载，切换 Session 不沿用旧链接。
- 补充实际 Shell 脚本执行回归和 app-only 路由测试。此轮不代表真实
  VS Code / Claude Desktop 验收通过，也不追加用户 `accept`。
- 本轮定向回归 **62/62**，根 `pnpm check` **48/48 tasks 成功**，
  CLI unit/mock **778 passed / 383 skipped / 0 failed**。
- 浏览器模拟宿主验证实际 Shell 与未修改 SDK 的初始化和 `session_state`
  UI 路由；内层 CSP 禁止脚本后出现超时降级提示，回环链接目标可访问。
  真实宿主的新窗口打开策略尚未验证。临时模拟服务已停止。
- 验证使用 Node **26.13.1** / pnpm **11.28.12**；指定的 Node **26.14.0**
  本机未安装，未在该准确版本复验。

第四轮（macOS 真实宿主验收与缺陷修复，提交 `7811f33`）：

- 在 macOS（Node **26.14.0** / pnpm **11.28.12**、`@ipab/cli@0.1.0-rc.17`）完成
  真实隔离与默认宿主验收，并修复实测暴露的 5 项问题（`save: true` 历史闭环、
  显式 `app` 的 `session_open` 参数、 `fs_search` 返回契约、`ipab mcp --help`
  文案及 Open Note 沙箱内联确认条），根 `pnpm check` 通过（exit 0）。
- 重启本机默认 Daemon 至最新构建（`pid 30823`，UI `http://127.0.0.1:52419/`），
  并在 VS Code User `mcp.json` 与 Copilot CLI `mcp-config.json`
  完成单次无凭据配置。
- 在真实 VS Code / Agents 宿主中完成端到端人工验收：
  1. 通过 `session_open` 打开
     `bundles/open-note/dist/note-v2.car`（`app.car`），
     内嵌 MCP Native Frame 正常渲染并通过 `ui/update-model-context` 传回
     `[IPAB Focus Context]`；
  2. 通过 `session_call(update_note)` 更新 6 国语言段落（`revision: 0 → 1`）；
  3. 通过 `session_close(save: true)` 保存关闭（产出 CID
     `bafybeibju5s2dvg6icux7tht7re5y43pvds3bnqicgmlvfv44f76yca7we`），`fs_history`
     记录 `status: "succeeded"` 且 `outputCid` 一致，`fs_get`
     验证 v2 格式与内容完整；
  4. 通过内置浏览器打开 Daemon 状态 WebUI（`http://127.0.0.1:52419/`）确认运行态可见。
- 用户已明确确认接受 `technical-spec`（`9984538` 修订）与 `deployment` 验收。

## 用户验收指引

前置：使用 `%LOCALAPPDATA%\pnpm\bin\ipab.cmd`（或在 PATH 中前置该目录）。

1. **TC-49 一次注册**：在 Agent Host 的 MCP 配置中只加
   `command = "<pnpm bin>/ipab.cmd"`, `args = ["mcp"]`，不写任何 Token/端口；
   重启 Host，确认自动拉起 Daemon，工具列表出现 7 域静态工具且**不含**
   `session_ui_fetch` / `session_ui_call`；确认 Host 配置文件中无明文 Token。
2. **TC-50 重启重连**：保持 Host 运行，手动结束 Daemon 进程（或
   `ipab daemon stop`，
   若可用），再调用一个只读工具（如
   `swarm_list`），确认自动恢复且无需重载 Host 配置。
3. **TC-51 跨终端接管**：在终端执行 `ipab open <可编辑 Bundle>`，在 Host 里用
   `session_list` 找到 `origin: "cli"` 的 Session，依次 `session_inspect` →
   `session_call`（改一次内容）→ `session_view` → `session_close`（`save: true`
   或
   `false`），确认终端 App 侧改动可见、关闭语义与选择一致。
4. **TC-52 多窗口隔离**：两个独立 Host 窗口分别操作不同 Session，确认工具列表一致、
   互不污染；浏览器 Web UI 与 MCP Frame 同时编辑同一 Session 时出现冲突提示。
5. **TC-53/54 渲染与降级**：在支持 `io.modelcontextprotocol/ui`
   的宿主中确认内嵌 UI
   可交互，重复 `session_view` 保留焦点与未提交内容；在纯文本客户端中用
   `session_call` 完成协作，并用返回的 `webUrl` 在独立浏览器打开同一 Session。
   额外在阻止内层 `srcdoc` 执行的宿主中确认：加载期间有 Web UI 入口，
   10 秒内未完成 App 握手则显示明确降级提示，入口指向同一 Session；
   无 Web UI 的 App 则提示通过 `session_call` 继续，不显示无效链接。
6. **TC-55/56 脱管与异常清理**：直接关闭 Host 窗口后确认 Session 变 `detached`
   且未
   保存内容不丢失，重开后可接管；强杀 App 进程或重启机器后，确认 `session_list`
   与
   `runtime-session-console` 都显示 `crashed` 并可显式清理归档。

验收通过后，请明确告知 Agent，由 Agent 追加 `deployment` 的
`accept`（`authority: "user"`）事件；未获明确接受前该阶段保持 `consensus`
待接受状态。

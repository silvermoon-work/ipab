# 核心设计：IPAB Daemon 常驻 MCP Server 产品协议规格

> 本文件聚焦回答 `research-scope` 中用户关注的 5 个产品协议问题；其余 3
> 个工程实现与安全细节见配套的 [Supplemental.md](./Supplemental.md)。

---

## 问题 1：7 域静态 MCP 工具接口的命名规范、职责边界与核心契约

### 1.1 命名规范与通用约定

- **静态稳定集合**：Daemon 对所有 MCP 客户端暴露固定、精简的工具集，不依赖
  `notifications/tools/list_changed`
  动态增删工具，避免多窗口上下文污染与宿主兼容差异。
- **命名格式**：统一采用 `<domain>_<action>`
  蛇形命名，其中 4 个核心实体域（`swarm_*`、`fs_*`、`session_*`、`profile_*`）与 3 个协议化资产域（`app_*`、`template_*`、`skill_*`）各自成族。
- **返回契约**：所有工具同时返回：
  - `content`：精简、可读的结构化摘要文本（保证纯文本宿主可理解）；
  - `structuredContent`：稳定、强类型的 JSON 对象（供 Agent 编排与 MCP
    UI 消费）；
  - 统一错误格式：业务错误返回 `isError: true` 并附带稳定错误码（如
    `NOT_FOUND`、`PATH_CONFLICT`、`SESSION_NOT_FOUND`、`VALIDATION_ERROR`）与可自纠提示。
- **寻址约定**：凡接受目标引用的工具，统一支持 `ipab://<swarm>/<path>`
  形式 URI，或显式 `swarm`（别名／URL，缺省使用当前默认 Swarm）+
  `path`；底层存储/快照操作支持精确 `cid`。

### 1.2 7 域工具清单与核心契约

#### 1) Swarms（共享域）

| 工具名          | 职责                                       | 核心入参     | 核心 `structuredContent`                                 |
| --------------- | ------------------------------------------ | ------------ | -------------------------------------------------------- |
| `swarm_list`    | 列出本机已注册的全部 Swarm（含 `local`）   | 无           | `{ defaultSwarm, swarms: [{ alias, cid, url, local }] }` |
| `swarm_status`  | 查看指定 Swarm 的同步与连接状态            | `{ swarm? }` | `{ swarm, headCid, syncedAt, reachable, transport }`     |
| `swarm_members` | 查询 Swarm 成员与角色                      | `{ swarm? }` | `{ swarm, members: [{ id, name, role }] }`               |
| `swarm_meta`    | 读取 Swarm 元信息（标题、描述、治理摘要）  | `{ swarm? }` | `{ swarm, title, description, schemaCid, headCid }`      |
| `swarm_sync`    | 触发一次 Swarm 远端状态同步／拉取最新 HEAD | `{ swarm? }` | `{ swarm, previousHeadCid, headCid, updated }`           |

#### 2) File System（通用内容与命名空间）

| 工具名       | 职责                                             | 核心入参                                       | 核心 `structuredContent`                                                             |
| ------------ | ------------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `fs_ls`      | 列出 Swarm 目录下的条目                          | `{ swarm?, path? }`                            | `{ swarm, path, entries: [{ name, path, kind, cid?, schemaCid? }] }`                 |
| `fs_stat`    | 读取路径的元信息与当前绑定 CID                   | `{ target }` 或 `{ swarm?, path }`             | `{ target, exists, kind, cid, schemaCid, updatedAt? }`                               |
| `fs_get`     | 检视 Bundle 结构或读取文件摘要／内容             | `{ target, filePath?, maxBytes? }`             | `{ cid, schemaCid, files, content?, truncated? }`                                    |
| `fs_set`     | 将指定 CID 绑定写入 Swarm 路径（支持路径乐观锁） | `{ target, cid, expectCid? }`                  | `{ target, previousCid, cid, headCid }`                                              |
| `fs_rm`      | 从 Swarm 命名空间移除路径绑定                    | `{ target, expectCid? }`                       | `{ target, removedCid, headCid }`                                                    |
| `fs_search`  | 在 Swarm 内检索名称、元信息与内容                | `{ query, swarm?, limit? }`                    | `{ items: [{ target, cid, schemaCid, snippet? }] }`                                  |
| `fs_pin`     | 管理本机持久化 Pin（`pin` / `unpin` / `list`）   | `{ action: "list" \| "pin" \| "unpin", ref? }` | `{ pins: [...] }` 或 `{ ref, cid, pinned }`                                          |
| `fs_history` | 查询运行历史与产物 CID 记录                      | `{ limit?, target?, status? }`                 | `{ runs: [{ runId, target, inputCid, outputCid, status, startedAt, finishedAt? }] }` |

#### 3) Sessions（活跃 App 工作台）

| 工具名            | 职责                                                                                                          | 核心入参                                           | 核心 `structuredContent`                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `session_open`    | 针对目标 Bundle／本地目录打开活跃 App Session（带 MCP Native UI 绑定）                                        | `{ target, swarm?, app?, refresh?, openBrowser? }` | `{ sessionId, mode: "open", status, target, bundleCid, appCid, readOnly, webUrl, viewUri, tools }` |
| `session_exec`    | 直接运行一个 App Bundle 进入活跃 Session（无需目标对象，如系统 Console／独立工具 App，带 MCP Native UI 绑定） | `{ app, swarm?, argv?, refresh?, openBrowser? }`   | `{ sessionId, mode: "exec", status, appCid, readOnly, webUrl, viewUri, tools }`                    |
| `session_list`    | 列出 Daemon 托管的全部活跃、脱管与异常退出 Session                                                            | `{ includeCrashed? }`                              | `{ sessions: [SessionSummary] }`                                                                   |
| `session_inspect` | 查看单个 Session 的详细状态、Checkpoint 与 App 工具完整 Schema                                                | `{ sessionId }`                                    | `{ session: SessionDetail, tools: [AppToolSpec], views: [AppViewSpec] }`                           |
| `session_call`    | 向指定 Session 转发一次 App 领域工具调用                                                                      | `{ sessionId, tool, arguments? }`                  | `{ sessionId, tool, result, isError? }`                                                            |
| `session_view`    | 在当前 MCP 宿主中（重新）唤起指定 Session 的 MCP Native UI                                                    | `{ sessionId, viewUri? }`                          | `{ sessionId, mode, status, webUrl, viewUri, summary }`                                            |
| `session_close`   | 显式关闭 Session，并在适用时选择是否保存结果                                                                  | `{ sessionId, save?, publishTarget? }`             | `{ sessionId, status: "finished", saved, outputCid?, published? }`                                 |

> 注：另保留两个仅对 MCP App iframe 可见、对 LLM 隐藏的内部静态工具
> （`_meta.ui.visibility = ["app"]`）：`session_ui_fetch` 返回视图 HTML
> 与该 Session 的 `webUrl`；`session_ui_call` 以 App 调用者语义转发领域工具，
> 详见问题 3。

#### 4) Profile（身份与本机宿主）

| 工具名           | 职责                                                | 核心入参                 | 核心 `structuredContent`                                         |
| ---------------- | --------------------------------------------------- | ------------------------ | ---------------------------------------------------------------- |
| `profile_get`    | 读取当前用户身份与资料                              | 无                       | `{ identityId, displayName, publicKey?, swarmsCount }`           |
| `profile_update` | 更新用户资料字段（如昵称／说明）                    | `{ displayName?, bio? }` | `{ identityId, displayName, updated }`                           |
| `config_get`     | 读取本机生效配置（脱敏，不暴露密钥）                | `{ key? }`               | `{ items: [{ key, value, source }] }`                            |
| `daemon_status`  | 查看 Daemon 运行态、端口、活跃 Session 数与健康信息 | 无                       | `{ pid, stateDir, startedAt, activeSessions, detachedSessions }` |

#### 5) Apps (Registry)（协议化应用注册与类型关联）

| 工具名          | 职责                                         | 核心入参                                                    | 核心 `structuredContent`                                    |
| --------------- | -------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| `app_list`      | 列出 Swarm 中已注册的 App 与类型关联         | `{ swarm? }`                                                | `{ apps: [{ name, cid, supportedSchemas, associations }] }` |
| `app_resolve`   | 根据目标 Bundle／Schema CID 解析默认打开 App | `{ target }` 或 `{ schemaCid, swarm? }`                     | `{ target, schemaCid, appCid, appName, source }`            |
| `app_associate` | 绑定或解除 Schema 类型与默认 App 的关联      | `{ action: "set" \| "remove", schemaCid, appRef?, swarm? }` | `{ schemaCid, appCid?, updated }`                           |

#### 6) Templates（协议化模板目录）

| 工具名             | 职责                     | 核心入参                                            | 核心 `structuredContent`                                  |
| ------------------ | ------------------------ | --------------------------------------------------- | --------------------------------------------------------- |
| `template_list`    | 列出可用模板清单         | `{ swarm? }`                                        | `{ templates: [{ name, cid, schemaCid, description? }] }` |
| `template_inspect` | 检视模板定义与输出目录树 | `{ template, swarm? }`                              | `{ name, cid, schemaCid, outputTree }`                    |
| `template_set`     | 注册或移除模板声明       | `{ action: "set" \| "remove", name, cid?, swarm? }` | `{ name, cid?, updated }`                                 |

#### 7) Skills（协议化技能目录与宿主同步）

| 工具名       | 职责                                   | 核心入参                                                        | 核心 `structuredContent`                                |
| ------------ | -------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------- |
| `skill_list` | 列出 Swarm 内的技能与按类型绑定的技能  | `{ swarm?, schemaCid? }`                                        | `{ skills: [{ name, cid, schemaCid?, description? }] }` |
| `skill_get`  | 读取指定技能的完整定义与正文           | `{ skill, swarm? }`                                             | `{ name, cid, content, metadata }`                      |
| `skill_set`  | 注册或移除技能绑定                     | `{ action: "set" \| "remove", name, cid?, schemaCid?, swarm? }` | `{ name, cid?, updated }`                               |
| `skill_sync` | 将 Swarm 技能同步到本机 Agent 技能目录 | `{ swarm? }`                                                    | `{ synced: [...], skipped: [...] }`                     |

---

## 问题 2：静态 `Sessions` 元工具如何发现、描述并路由 App 领域工具与参数校验

### 2.1 发现与描述（减少 LLM 调用跳数）

1. **打开即内联（1 跳可用）**：`session_open` / `session_exec` 启动并握手下游
   App 后，Daemon 立即拉取该 App 的 `tools/list`（仅保留 `visibility` 包含
   `"model"` 的工具）与 `resources/list`（`ui://`
   视图），并在返回结果中内联精简工具清单（`name`、`description`、简化参数摘要；当工具数
   `<= 8` 时直接内联完整 `inputSchema`）。
2. **按需完整检视**：对于接管已有 Session 或工具较多的 App，Agent 调用
   `session_inspect({ sessionId })` 获取完整 `inputSchema`、`annotations`、当前
   Session 状态与最新 Checkpoint。

### 2.2 路由与参数校验协议

`session_call({ sessionId, tool, arguments })`（模型）与
`session_ui_call({ sessionId, tool, arguments })`（App）在 Daemon 侧共享四步确定性路由：

1. **Session 状态校验**：检查 `sessionId` 是否存在且处于可调用态（`active` 或
   `detached`）；若处于 `detached`，本次调用自动将其切回 `active`
   并刷新活跃时间戳。
2. **工具存在性与可见性校验**：在 Daemon 缓存的该 Session 工具表中查找
   `tool`，并按入口分别校验 `model` / `app` 可见性。若不存在或对调用者不可见，
   返回 `TOOL_NOT_FOUND` 并仅附带该调用者可见的工具名列表。
3. **前置 Schema 校验与自纠提示**：Daemon 使用缓存的 `inputSchema` 对
   `arguments` 做 JSON Schema 校验；校验失败时不向下游发送脏请求，直接返回
   `INVALID_ARGUMENTS` 并把该工具的精确 `inputSchema` 附在错误信息中。
4. **转发与结果归一化**：将请求转发至下游 App 的内部 MCP
   Server（`tools/call`）。UI 入口原样透传其 `content` / `structuredContent` /
   `isError`；模型入口按工具表返回文本摘要及
   `{ sessionId, tool, result, isError? }`
   结构，保留错误标志。两者同步更新 Daemon 记录的 Session 观测状态（如最新
   revision / checkpoint）。

---

## 问题 3：静态工具集下的 MCP Native Frame 接入、Web UI 共存与降级协议

### 3.1 核心挑战与选型结论

在官方 MCP Apps 规范（`io.modelcontextprotocol/ui`，版本 `2026-01-26`）中：

- Agent Host 在 `tools/list` 阶段静态读取工具的
  `_meta.ui.resourceUri`，并在调用该工具时通过 `resources/read`
  加载对应 HTML 渲染进沙箱 iframe；
- 现有 `@ipab/open-sdk/mcp-apps` 的前端视图（`connectMcpAppView`）通过
  `window.parent.postMessage` 向宿主发送
  `ui/initialize`、`tools/call({ name, arguments })`、`ui/update-model-context`
  与 `ui/message`。

为同时满足 **“工具集 100% 静态”**、**“优先 MCP Native Frame”** 与
**“App 侧零改动”**，采用 **Unified Session Host Shell（统一会话外壳）** 协议：

```
Agent Host (VS Code / Claude / ...)
   │  tools/list: 静态工具 session_open / session_exec / session_view
   │              均绑定 _meta.ui.resourceUri = "ui://ipab/session-host"
   │
   ▼  resources/read("ui://ipab/session-host")
┌─────────────────────────────────────────────────────────────┐
│  Outer iframe: IPAB Session Host Shell (CSP: 全默认严格隔离)  │
│  1. 完成与外层 Host 的 ui/initialize 握手，缓存 hostContext    │
│  2. 从 ui/notifications/tool-result 拿到 { sessionId, viewUri }│
│  3. 调隐藏工具 session_ui_fetch({ sessionId, viewUri })       │
│     (visibility: ["app"], 对 LLM 不可见，零网络请求)           │
│  4. 将 App HTML 渲染进内层 <iframe srcdoc="...">              │
│  5. 作为透明 postMessage 桥接器：                              │
│     - 内层 ui/initialize → 立即回复外层 hostContext           │
│     - 内层 tools/call(tool, args)                            │
│       → 外层 tools/call("session_ui_call", {sessionId,...})  │
│     - 透传 update-model-context / ui/message / teardown       │
└─────────────────────────────────────────────────────────────┘
```

### 3.2 关键协议保障

1. **App 侧完全零改动**：下游 App 依然通过 `@ipab/open-sdk/mcp-apps` 声明
   `ui://` 视图与工具，前端依然调用
   `connectMcpAppView()`，无需感知自己被托管在常驻 Daemon 中。
   Shell 使用 `session_ui_call`，Daemon 按 `caller: "app"` 校验工具可见性，
   原样返回下游 `content` / `structuredContent` / `isError`，包括默认 app-only
   `session_state` 的调用结果。模型仍经 `session_call` 按 `caller: "model"`
   调用，不放宽 app-only 工具的模型可见性。
2. **零额外网络权限（严格 CSP 兼容）**：Shell 通过 MCP 原生
   `tools/call`（`session_ui_fetch`）经 `postMessage` 获取 App
   HTML，不需要沙箱 iframe 访问 `127.0.0.1` 或任何外部域名，`connectDomains`
   保持为空。
3. **支持同一 Session 跨窗口重开视图与多 iframe 隔离**：
   - **多 Session 并发不串台**：`ui://ipab/session-host` 仅将 `sessionId`
     保存在当前 iframe 实例的内存闭包中（绝不通过
     `localStorage`、`sessionStorage` 或 `BroadcastChannel`
     跨实例共享）。在对话内联卡片型宿主中，连续打开或 `session_view` 多个不同
     Session 会各自生成独立 iframe，互不覆盖。
   - **同 Session 重复 `session_view`
     与单面板宿主防误重载**：在对话内联卡片型宿主中，对同一
     Session 再次调用 `session_view`
     会在最新回复下创建新视口，与旧视口共享同一个下游 `OpenSession`
     实例及乐观锁状态（并借助 `visibilitychange` 节流与
     `ui/resource-teardown` 清理资源）；在按 `resourceUri`
     复用单面板的宿主中，Shell 收到重复 `ui/notifications/tool-result` 时比对
     `sessionId` 与 `viewUri`：若未变化则不重建内层 `<iframe srcdoc>`
     （仅透传通知，保留编辑焦点与输入内容），若切换为新 Session 则平滑切换挂载。
4. **Web UI 共存与两级降级**：
   - **一级（优先）**：宿主声明支持 `io.modelcontextprotocol/ui`
     时，原生呈现 MCP Frame；同时在 `structuredContent` 中保留 `webUrl`
     供用户按需在大屏独立浏览器打开。
   - **二级（自动降级）**：宿主不支持 MCP Apps（或受限宿主阻止嵌套
     `srcdoc`）时，`session_open` / `session_view`
     仍返回完整的结构化文本摘要、可用工具列表与本地回环
     `webUrl`，Agent 可无损回退为纯文本 `session_call` 协作，人类可点击 `webUrl`
     使用同一 Session 的 Web UI。
   - **Shell 内受限回退**：加载期间保留 Web UI 入口；`session_ui_fetch`
     同时返回该 Session 的 `webUrl`。赋值 `srcdoc` 抛错、iframe 触发
     `error` 或 10 秒内未收到内层 `ui/notifications/initialized` 时，显示明确
     降级提示与入口，不把赋值成功当成 App 已就绪。仅接受无凭据的
     `http://127.0.0.1:<port>` 链接；无有效链接时提示使用 `session_call`，
     不伪造 Web UI。teardown 与 Session 切换清理旧计时器和链接，
     同 Session／视图的重复通知不触发重载。

---

## 问题 4：显式 Session 生命周期协议（绝不静默回收）

### 4.1 状态机定义

Session 的产品隐喻为**常驻工作台（已打开的编辑器标签页或独立运行的应用实例）**，覆盖
`mode: "open"`（面向目标对象）与 `mode: "exec"`（独立运行 App
Bundle）两类形态；MCP
连接只是接入工作台的视口：

| 状态       | 含义                                                                            | 进入条件                                                             | 退出条件                                                                                                              |
| ---------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `starting` | App 进程启动与握手阶段                                                          | `session_open`、`session_exec` 或 CLI `ipab open` / `ipab exec` 发起 | 握手成功 → `active`；启动失败 → `failed`                                                                              |
| `active`   | 正常运行中，至少存在一个活跃视口（MCP 或 CLI 终端）                             | 启动完成，或 `detached` 收到新的 `session_view`/`session_call`       | 全部视口断开 → `detached`；显式关闭 → `closing`；进程异常退出 → `crashed`                                             |
| `detached` | 视口已断开，但工作台保留待接管（**不静默超时回收**）                            | Agent 窗口关闭／MCP 断连，或用户主动 detach                          | 任意宿主调用 `session_view`/`session_call` → `active`；显式调用 `session_close` → `closing`；进程异常退出 → `crashed` |
| `closing`  | 正在执行显式关闭与收尾                                                          | `session_close` 或 CLI 显式结束                                      | 完成收尾 → `finished`                                                                                                 |
| `finished` | 已显式关闭并释放进程（通过 `saved: boolean` 与 `outputCid` 区分是否保存了结果） | `session_close` 或 CLI 显式结束完成                                  | 终态（归档入 `fs_history`）                                                                                           |
| `crashed`  | App 进程非预期退出或宿主异常中断，保留现场元数据供显式清理                      | 子进程非正常退出或 Daemon 重启发现未闭合运行记录                     | 显式调用 `session_close` 清理记录 → `finished`                                                                        |

### 4.2 关闭协议与一致性规则

1. **绝不静默回收**：关闭 MCP UI iframe、关闭 VS Code 窗口、或断开 `ipab mcp`
   stdio 连接，**绝不**自动结束 Session 或隐式保存，仅将 Session 标记为
   `detached`。
2. **统一终态 `finished`，按模式区分 `save` 语义**：
   - 对于可编辑的 `open` Session，`session_close` 要求显式传入
     `save: true | false`（不设隐式默认值）：
     - `save: true`：触发下游 App 提交最终产物（`/v1/runs/:runId/finish`，若指定
       `publishTarget` 则显式写入 Swarm 路径），返回
       `{ status: "finished", saved: true, outputCid }`；
     - `save: false`：不提交未保存改动（调用 `/v1/runs/:runId/cancel`
       收尾并终止进程），返回
       `{ status: "finished", saved: false, outputCid: null }`。
   - 对于只读 `open` Session 或 `exec` Session（无待保存编辑状态），`save`
     可省略，直接完成优雅关闭并进入 `finished`（若 `exec`
     App 产生了产物则如实记录
     `outputCid`）。
3. **CLI 与 MCP 行为一致**：
   - 终端 `ipab open` / `ipab exec` 正常退出或 `Ctrl+C` 结束时，均将 Daemon
     Session 推进至 `finished` 并准确记录 `saved` 与 `outputCid`；
   - 通过 MCP `session_close` 关闭一个终端发起的 Session 时，Daemon 通知对应
     CLI／App 执行相同的保存或不保存收尾流程。

---

## 问题 5：终端 `ipab open` / `ipab exec` 与 MCP `session_open` / `session_exec` 的统一注册与跨宿主接管

### 5.1 双来源、单注册表（Unified Session Registry）

Daemon 内部维护唯一的 `SessionRegistry`，同时承接 `open` 与 `exec`
两类模式以及两类来源的活跃 Session：

| 维度           | `origin: "daemon"`（由 MCP `session_open` / `session_exec` 启动） | `origin: "cli"`（由终端 `ipab open` / `ipab exec` 启动）                                                                                |
| -------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **进程托管方** | Daemon 直接拉起并托管 App 子进程                                  | 终端 CLI 进程拉起并托管 App 子进程（保留终端交互与日志流）                                                                              |
| **注册方式**   | Daemon 启动握手完成后直接写入 `SessionRegistry`                   | CLI 在 App 就绪后向 Daemon 内部 API 注册 `{ sessionId, mode, runId, mcpUrl, webUrl, target?, bundleCid?, appCid, pid }`，并在退出时注销 |
| **跨宿主发现** | 出现在所有宿主的 `session_list` 中                                | 出现在所有宿主的 `session_list` 中（标注 `origin: "cli"` 与 `mode`）                                                                    |
| **跨宿主接管** | 任意窗口 `session_inspect` / `session_call` / `session_view`      | 任意窗口 `session_inspect` / `session_call` / `session_view`（Daemon 通过已注册的 `mcpUrl` 透明转发）                                   |
| **关闭协同**   | Daemon 直接执行保存/放弃收尾并退出子进程至 `finished`             | MCP 调用 `session_close` 时，Daemon 向该 Session 发送受控关闭指令，由 App/CLI 完成收尾并更新至 `finished`                               |

### 5.2 跨宿主并发与视图隔离

- **无上下文污染**：由于所有宿主共享同一套静态
  `tools/list`，终端或窗口 A 新开 Session 不会向窗口 B 推送任何额外工具；窗口 B 仅在主动调用
  `session_list` 并选定 `sessionId` 后才介入该 Session。
- **并发编辑一致性**：多个视口（例如终端打开的 Web UI + VS Code 内的 MCP Frame +
  Agent 的 `session_call`）访问的均是下游 App 的同一个 `OpenSession`
  实例，天然复用 `@ipab/open-sdk` 既有的 `revision` 乐观锁与冲突提示机制。

# 部署记录（Ledger）：MCP Apps 薄壳嵌入 Daemon HTTP 只读静态资源宿主

> Idea ID：`2026121208140707`（`mcp-shell-http-host`）  
> 目标分支：`agents/mcp-apps-research-experiments`  
> 实现提交：`68a2b67c57f3626d05f4d421b75f3e8898896f9b`（附调研探针提交：`996b9df8`）

## 部署内容（部署了哪些东西）

- **交付版本 / 提交**：分支 `agents/mcp-apps-research-experiments`，核心实现提交
  `68a2b67c57f3626d05f4d421b75f3e8898896f9b`（`apps/cli` +
  `packages/mcp-apps-sdk`）。
- **核心部署变更**：
  1. IPAB Daemon 本地回环 HTTP 服务新增只读静态资源路由
     `GET/HEAD/OPTIONS /ui/r/:assetsBundleCid/<relPath>`，仅放行当前活跃会话（`active`/`detached`）声明的前端
     `resources/mcp` 子树 CID，输出独立 CSP（含 `'wasm-unsafe-eval'` 与
     `worker-src blob: http://127.0.0.1:<port>`）、无凭证只读 CORS 与
     `immutable` 强缓存，不提供任何业务 API 或动态 HTML；
  2. CLI 浏览器伪 Host（`/ui/sessions/:sessionId`）内层
     `<iframe sandbox="allow-scripts allow-forms">` 优先挂载
     `/ui/r/:assetsBundleCid/<entry>`，保持控制面 `/rpc` 与 `/events` Cookie +
     Origin/Header 边界不变；
  3. MCP 薄壳 `ui://ipab/session-host` 声明
     `frameDomains: ["http://127.0.0.1:*"]`，优先以 HTTP iframe 零
     `session_ui_fetch` 挂载
     `frameUrl`，在 CSP 阻断或 2500ms 握手超时时自动降级为
     `srcdoc`；所有业务 API 100% 保持走 MCP Tools。
- **回滚说明**：本变更尚未发布 npm 或合并至 `main`；如需回滚，切回
  `main`（或重新运行原已安装 `ipab`）并停止临时 `--state-dir`
  下的 Daemon 即可，不影响用户默认 `~/.ipab` 状态目录。

## Agent 自测记录（验了哪些东西）

于 2026-12-13 在构建产物 `apps/cli/dist/main.js` 上使用独立隔离临时
`--state-dir` 执行真实 Daemon 7 步端到端自测，全部通过：

1. **启动真实内置 App**：执行
   `node apps/cli/dist/main.js --state-dir <tmp> exec builtin://console --no-open`，成功拉起后台 Daemon（端口
   `55190`）与活跃会话
   `s1`（`appCid: bafybeifhqgyad3kpdy6b4xzjhigkpp4npm24z3kjxy74djnfra3s7gtuaq`）。
2. **校验薄壳 MCP 元数据**：经 `/mcp` 调用
   `resources/read`（`ui://ipab/session-host`），确认 `_meta.ui.csp` 为
   `{"connectDomains":[],"resourceDomains":[],"frameDomains":["http://127.0.0.1:*"],"baseUriDomains":[]}`。
3. **校验 `frameUrl` 自动推导**：调用 MCP
   `session_view`（`sessionId: "s1"`），确认返回
   `frameUrl: "http://127.0.0.1:55190/ui/r/bafybeid2g2e7z7zaamrhghat2w2w6cb7lfbkaht45bzum4wbaeiuyme5c4/console.html"`（零改动自动提取
   `resources/mcp` 子树 CID 与唯一入口 `console.html`）。
4. **校验静态路由方法与响应头**：
   - `GET frameUrl` →
     `200 OK`（717,785 字节），`content-type: text/html; charset=utf-8`，`cache-control: private, max-age=31536000, immutable`，`access-control-allow-origin: *`，无
     `x-frame-options`；
   - `content-security-policy`:
     `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' http://127.0.0.1:55190; style-src 'unsafe-inline' http://127.0.0.1:55190; img-src data: blob: http://127.0.0.1:55190; font-src data: http://127.0.0.1:55190; media-src data: blob: http://127.0.0.1:55190; worker-src blob: http://127.0.0.1:55190; connect-src http://127.0.0.1:55190; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`；
   - `HEAD` → `200`、`OPTIONS` → `204`、`POST` →
     `405`（`allow: GET, HEAD, OPTIONS`）。
5. **校验浏览器伪 Host 对齐**：`GET /ui/sessions/s1?token=...` →
   `200 OK`，确认内层 iframe 为
   `sandbox="allow-scripts allow-forms" src="/ui/r/bafybeid2g2e7z7zaamrhghat2w2w6cb7lfbkaht45bzum4wbaeiuyme5c4/console.html"`。
6. **校验安全隔离边界**：
   - 访问 `appCid` 根 `/ui/r/<appCid>/app.cjs` → `404 Not Found`；
   - 路径穿越 `/ui/r/<assetsBundleCid>/../app.cjs` → `400 Bad Request`；
   - 非法 `Host: evil.example:1234` → `403 Forbidden`。
7. **校验会话退出即时吊销**：经 MCP `session_close` 关闭 `s1` 后立即再次
   `GET frameUrl` → 返回 `404 Not Found`；清理临时 Daemon 与状态目录完毕。

---

## 异机验收指南（给本机 Agent 的 Setup 指令 + 用户操作验收清单）

> 本节面向用户在**另一台计算机**上完成最终部署验收（对应
> `TC-13`、`TC-14`、`TC-15`）：先将 **Part A**
> 交给本机 Agent 执行环境准备，再由用户本人按 **Part B** 通过 CLI、浏览器与 VS
> Code Desktop 逐项操作验收。

### Part A：给本机 Agent 的 Setup 指令（可直接交由本机 Agent 执行）

请在本机工作目录按以下步骤完成隔离环境搭建（**不要污染默认 `~/.ipab`
状态目录**）：

1. **同步并检出验收分支**（确认该分支已推送到远端
   `origin`，或按最新交付 commit 检出）：
   ```bash
   git fetch origin
   git checkout agents/mcp-apps-research-experiments
   git pull --ff-only origin agents/mcp-apps-research-experiments
   # 确认包含实现提交 68a2b67c（或其后续同一 Idea 提交）
   git log -n 5 --oneline
   ```
2. **安装依赖并构建 CLI 与核心 SDK**（使用本机既有 npm registry 与
   `.node-version` 对应 Node >=22.20 / pnpm 12.29）：
   ```bash
   pnpm install --frozen-lockfile
   pnpm --filter @ipab/mcp-apps-sdk build
   pnpm --filter @ipab/cli build
   ```
3. **准备隔离验收状态目录**（选取一个**尚不存在**的私人子目录，勿使用 `/tmp`
   或已存在共享目录，以便 IPAB 自动设置账号独占权限）：
   - macOS / Linux 示例：`ACCEPT_STATE_DIR="$HOME/.ipab-accept-cid-host"`
   - Windows
     PowerShell 示例：`$AcceptStateDir = "$env:USERPROFILE\.ipab-accept-cid-host"`
   - 若目录已存在旧数据，请先删除或换一个新路径。
4. **启动一条内置会话以拉起隔离 Daemon 并打印入口信息**：
   ```bash
   node apps/cli/dist/main.js --state-dir "$ACCEPT_STATE_DIR" exec builtin://console --no-open
   ```
   记录终端输出的 `sessionId`（如 `s1`）与
   `webUrl`（`http://127.0.0.1:<port>/ui/sessions/s1?token=...`），并告知用户。
5. **配置 VS Code Desktop 连接本次构建的隔离 IPAB MCP Server**：
   - 在本机工作区
     `.vscode/mcp.json`（或用户级 MCP 配置）中新增一条临时 server（例如命名为
     `ipab-accept-cid-host`，避免覆盖日常 `ipab`）：
   ```json
   {
     "servers": {
       "ipab-accept-cid-host": {
         "type": "stdio",
         "command": "node",
         "args": [
           "<本机仓库绝对路径>/apps/cli/dist/main.js",
           "--state-dir",
           "<ACCEPT_STATE_DIR 绝对路径>",
           "mcp"
         ]
       }
     }
   }
   ```
   - 若同时需要测试
     `TC-15`（受限宿主自动降级）或对比多宿主 CSP，可在另一终端可选启动调研探针仿真器：
     `node experiments/mcp-apps-probe/server.mjs --http 3947`
6. **（可选，强烈推荐）构建一个含相对路径 ESM + WASM + Blob
   Worker 的多文件验收 App 并导入隔离 Store**：
   - 使用 `templates/mcp-app`
     或创建一个最小多文件目录（`resources/mcp/index.html`、`./module.js`、`./worker.js`、`./add.wasm`），通过
     `node apps/cli/dist/main.js --state-dir "$ACCEPT_STATE_DIR" build ...`
     打包导入，并把生成的 `<multiFileAppCid>`
     提供给用户用于验证现代前端能力（相对 ESM / Blob Worker / WASM）。
7. **Setup 完成汇报**：向用户汇总输出：
   - `<ACCEPT_STATE_DIR>` 路径与当前 Daemon 端口 `<port>`；
   - 已打开的 `builtin://console` 的 `sessionId` 与 `webUrl`；
   - 可选 `<multiFileAppCid>`；
   - VS Code MCP server 名称 `ipab-accept-cid-host` 已就绪。

---

### Part B：用户亲手操作验收清单（CLI + 浏览器 + VS Code GUI）

#### 验收项 1：本地浏览器宿主闭环（对应 `TC-13`）

1. **打开浏览器伪 Host**：将 Agent 输出的 `webUrl` 粘贴到本机浏览器打开，确认
   `system-console` 界面正常渲染、无白屏，点击界面内刷新/筛选等交互正常。
2. **核查 DevTools（Elements & Network）**：
   - 在 Elements 中检查 `<iframe id="app-frame">`：
     - `sandbox` 必须为 `"allow-scripts allow-forms"`（**不含
       `allow-same-origin`**）；
     - `src` 必须为 `/ui/r/<assetsBundleCid>/console.html`（而非
       `/ui/sessions/s1/view?...`）。
   - 在 Network 中选中 `/ui/r/<assetsBundleCid>/console.html`：
     - 状态码 `200`，响应头包含
       `Cache-Control: private, max-age=31536000, immutable`、`Access-Control-Allow-Origin: *`，**没有
       `X-Frame-Options`**；
     - `Content-Security-Policy` 包含 `'wasm-unsafe-eval'` 与
       `worker-src blob: http://127.0.0.1:<port>`。
   - 确认所有业务数据加载均走外层页面
     `/ui/sessions/s1/rpc`，**内层 iframe 无任何直连业务 HTTP API 请求**。
3. **验证只读方法限制与安全边界**（在终端执行，替换 `<frameUrl>` 与
   `<appCid>`）：
   ```bash
   # 写方法应返回 405
   curl -i -X POST "<frameUrl>"
   # 访问 appCid 根应返回 404（不暴露 app.cjs）
   curl -i "http://127.0.0.1:<port>/ui/r/<appCid>/app.cjs"
   # 路径穿越应返回 400
   curl -i --path-as-is "http://127.0.0.1:<port>/ui/r/<assetsBundleCid>/../app.cjs"
   ```
4. **（若构建了多文件 App）验证相对 ESM / Blob Worker / WASM**：
   - 运行
     `node apps/cli/dist/main.js --state-dir "$ACCEPT_STATE_DIR" exec <multiFileAppCid>`
     打开浏览器，确认 `./module.js`、Blob Worker 与 `WebAssembly.instantiate`
     全部在 Console 无 CSP 报错正常运行；再开第二个同 App 会话确认静态资源命中浏览器缓存。
5. **验证关闭会话立即 404 吊销**：
   - 通过 CLI 或 Console 界面关闭会话 `s1`（或调用 MCP
     `session_close`），随后执行：
     ```bash
     curl -i "<frameUrl>"
     ```
   - **预期**：立即返回 `404 Not Found`。

#### 验收项 2：VS Code Desktop MCP Host 闭环与重启换端口弹性（对应 `TC-14`）

1. **在 VS Code Desktop 启动会话视图**：
   - 在 VS Code Copilot Chat 中使用 `ipab-accept-cid-host` 调用
     `session_exec`（参数 `app: "builtin://console"`）打开嵌入式 MCP App 面板。
   - **预期**：面板正常显示 System Console UI，且所有数据加载与交互正常。
2. **核查 VS Code Webview DevTools**：
   - 执行命令 `Developer: Open Webview Developer Tools`，在 Elements 中定位
     `<iframe id="ipab-app-frame">`：
     - 确认其 `src` 为
       `http://127.0.0.1:<port>/ui/r/<assetsBundleCid>/console.html`（走了
       **HTTP iframe 主路径**，而非 `srcdoc`）；
     - 确认 `sandbox="allow-scripts allow-forms"`；
     - 在 Network 面板确认内层 iframe 仅请求 `/ui/r/...` 静态资源，**零业务 HTTP
       API 请求**；所有工具调用通过 `postMessage` MCP Tools 完成。
   - 切换 VS Code 浅色/深色主题，确认嵌入式视图正常响应且交互不中断。
3. **验证 Daemon 重启换端口弹性（关键验证）**：
   - **保持 VS Code 不重启**（保留其缓存的 `ui://ipab/session-host` 及
     `frameDomains: ["http://127.0.0.1:*"]`）；
   - 在终端执行重启 Daemon：
     ```bash
     node apps/cli/dist/main.js --state-dir "$ACCEPT_STATE_DIR" daemon stop
     ```
   - 回到同一个 VS Code Chat 窗口，再次调用
     `session_exec`（`app: "builtin://console"`），会自动拉起绑定到**新随机端口
     `<port2>`** 的 Daemon。
   - **预期**：无需重启 VS Code，新会话仍以 HTTP
     iframe 主路径（`http://127.0.0.1:<port2>/ui/r/...`）无缝渲染与交互。

#### 验收项 3：受限宿主自动降级无白屏（对应 `TC-15`）

- 若在阻断 `http://127.0.0.1:*` 的外部宿主（或修改测试宿主将 `frame-src` 设为
  `'none'`）中打开 `ui://ipab/session-host`：
  - **预期**：薄壳检测到
    `securitypolicyviolation`（或 2.5s 握手超时）后自动切换至
    `session_ui_fetch` + `srcdoc` 路径，页面正常渲染不白屏、交互畅通，且保留
    `webUrl` 外部打开兜底入口。

#### 验收后清理

```bash
node apps/cli/dist/main.js --state-dir "$ACCEPT_STATE_DIR" daemon stop
# 按需移除临时 ACCEPT_STATE_DIR 及 .vscode/mcp.json 中的 ipab-accept-cid-host 条目
```

验收通过后，回复确认即可由 Agent 记录 `deployment` 阶段的
`accept`（`authority: "user"`）并按你的指令同步至 `main`。

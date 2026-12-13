# 测试范围：MCP Apps 薄壳嵌入 Daemon HTTP 只读静态资源宿主

> Idea ID：`2026121208140707`（`mcp-shell-http-host`）  
> 依据规格：`requirements/Spec.md`、`technical-spec/Spec.md`、`technical-spec/Supplemental.md`

## 实现测试（自动化）

- **`@ipab/mcp-apps-sdk` 静态入口元数据契约**
  - **视图 `assetEntry` 声明与规范化**
    - `TC-01`：`assetEntry` 声明校验与 `_meta.ui.assetEntry` 输出——验证可选
      `assetEntry` 的相对路径合法性校验、`_meta.ui.assetEntry` 在
      `resources/list` 与 `resources/read` 中的输出以及未声明时的向后兼容。

- **`SessionRegistry` 活跃资产白名单与入口解析**
  - **活跃 `assetsBundleCids` 派生声明与释放**
    - `TC-02`：活跃 Session 的 `assetsBundleCids` 派生声明与终态释放——验证从
      `appCid` 仅提取 `resources/mcp` 子树 CID，并确保 `hasActiveAssetBundleCid`
      在任一引用会话处于 `active`/`detached` 时返回 `true`、全部进入终态后返回
      `false`。
  - **入口路径解析与 `frameUrl` 下发**
    - `TC-03`：视图入口路径解析（`assetEntry` 与单 HTML 自动推导）及 `frameUrl`
      下发——验证显式 `assetEntry` 与单 HTML 自动推导规则，以及
      `session_open`/`session_exec`/`session_view`/`session_ui_fetch`
      正确返回或省略 `frameUrl`。

- **Daemon `/ui/r/:assetsBundleCid/*` 只读静态资源路由**
  - **静态资源读取与 MIME 映射**
    - `TC-04`：静态入口与相对路径子资源读取及 MIME 映射——验证 `GET`/`HEAD`
      访问目录根（`/` 映射
      `index.html`）、显式入口 HTML 与多类型相对路径子资源（`.js`/`.mjs`/`.css`/`.wasm`/`.svg`/`.json`
      及未知扩展名）的流式返回与精确 `Content-Type`。
  - **方法限制、CORS 与独立安全响应头**
    - `TC-05`：CORS 预检、`405` 方法硬拦截与只读安全响应头——验证 `OPTIONS` 返回
      `204` 与无凭证只读 CORS 头、写方法返回 `405`（含 `Allow`），以及强缓存、无
      `X-Frame-Options` 与含精确回环 Origin 及 `'wasm-unsafe-eval'`
      的独立 CSP 响应头。
  - **安全隔离与滥用防护边界**
    - `TC-06`：白名单隔离、目录禁列、路径穿越、`Host`
      校验与文件大小上限——验证未声明 CID/`appCid`
      根/用户文档 CID/已关闭会话 CID 返回
      `404`、禁止目录列举、拒绝路径穿越与编码分隔符、拒绝非法
      `Host`（`403`）及单文件体积超限保护。

- **CLI 浏览器伪 Host（`daemon-browser-host.ts`）对齐与隔离**
  - **静态路由挂载与多视图切换**
    - `TC-07`：浏览器伪 Host 挂载 `/ui/r/:assetsBundleCid/`
      与多视图 Tab 切换——验证外层页面内嵌无 `allow-same-origin` 的
      `<iframe sandbox="allow-scripts allow-forms">`
      加载统一静态路由，并在多视图 Tab 切换时更新 `frame.src`。
  - **遗留路径兼容与控制面保护**
    - `TC-08`：无 `assetsBundleCid`
      遗留回退与控制面 Cookie/Origin 安全边界——验证无不可变资产包 CID 的会话回退至
      `/ui/sessions/:id/view`，且外层 `/rpc` 与 `/events`
      持续受 Cookie 与 Origin/自定义头保护。

- **MCP 薄壳（`daemon-mcp-shell.ts` 与 `daemon-mcp.ts`）双模加载与自动降级**
  - **CSP 放行与 HTTP iframe 主路径**
    - `TC-09`：`SESSION_HOST_CSP` 声明与 HTTP iframe 主路径零 `session_ui_fetch`
      挂载——验证 `SESSION_HOST_CSP.frameDomains` 仅含
      `["http://127.0.0.1:*"]`（其余三项为空），以及薄壳收到 `frameUrl`
      后直接挂载 HTTP iframe 而不预先调用 `session_ui_fetch`。
  - **CSP 阻断即时降级与会话记忆**
    - `TC-10`：`securitypolicyviolation` 立即降级与 `httpFrameBlocked`
      会话记忆——验证外层触发 `securitypolicyviolation` 时薄壳立即降级为
      `session_ui_fetch` + `srcdoc` 并记忆 `httpFrameBlocked`
      以免后续视图重复等待。
  - **超时降级、状态保序与代际防串扰**
    - `TC-11`：2500ms 握手超时降级、初始消息保序与 `mountGeneration`
      代际防串扰——验证 HTTP iframe 在 2500ms 内未发送 `ui/initialize`
      时自动降级至 `srcdoc`、无损回放 `pendingToolInput`/`pendingToolResult`
      且不重复初始化，同时通过代际守卫丢弃过期计时器与异步响应。
  - **双向 MCP `postMessage` 全协议桥接**
    - `TC-12`：HTTP 主路径与降级路径下的双向 MCP `postMessage`
      全协议桥接——验证内层在无 `allow-same-origin` 沙箱下完整透传
      `tools/call`、`resources/read`、`ui/update-model-context`、`ui/message`、`ui/open-link`、`ui/notifications/size-changed`、`ui/notifications/host-context-changed`
      与 `ui/resource-teardown`。

## 部署测试（端到端／手工）

- **本地浏览器宿主与外部桌面 MCP Host 端到端验收**
  - **本地浏览器宿主闭环**
    - `TC-13`：本地浏览器宿主（`ipab open` /
      `ipab exec`）静态托管、现代前端能力与关闭失效验收——在真实浏览器中端到端验证
      `/ui/r/<assetsBundleCid>/`
      托管、相对路径 ESM/WASM/Worker 加载、跨会话缓存复用及会话关闭后返回
      `404`。
  - **VS Code Desktop MCP Host 闭环**
    - `TC-14`：VS Code Desktop MCP Host 嵌入 Daemon HTTP
      iframe 与重启换端口弹性验收——在真实 VS Code Desktop 中验证
      `ui://ipab/session-host` 嵌入 Daemon HTTP iframe、全量 MCP
      Tools 闭环（零直连 HTTP 业务 API）、主题/尺寸/上下文桥接及 Daemon 重启换端口后的无感恢复。
  - **受限宿主降级兜底**
    - `TC-15`：受限外部宿主阻断 `http://127.0.0.1:*`
      时的自动降级无白屏验收——在阻断本地回环 `frameDomains`
      的外部宿主环境中验证薄壳自动无感降级至 `srcdoc`、不白屏不卡死且保留
      `webUrl` 兜底打开能力。

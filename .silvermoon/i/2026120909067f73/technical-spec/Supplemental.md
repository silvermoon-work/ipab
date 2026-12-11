# 补充设计：Phase 3 — 内部架构、安全边界与全仓迁移清单（Q5–Q8）

> 所属总追踪 Idea：`202612090608be75`（App SDK Hierarchy 总追踪）。
>
> 配套核心设计：[Spec.md](./Spec.md)（Q1–Q4 使用方可感知变更清单）。
>
> 本文记录 `research-scope` 中由 Agent 补充调研的 **Q5–Q8** 的详细技术方案。

---

## Q5. 本地浏览器伪 Agent Host（Standalone MCP App Host）的内部架构与安全设计

### 5.1 架构设计

在 `IPAB Daemon`
既有的本地回环 HTTP 服务（`apps/cli/src/daemon.ts`）之上新增轻量 Browser
Host 处理器（例如 `apps/cli/src/daemon-browser-host.ts`），复用 Phase 2 已落地的
`SessionRegistry` 与 `Session Shell` 协议：

```text
系统浏览器
  └─ GET /ui/sessions/<sessionId>?token=<onceOrSessionToken>
       │  返回 Standalone Host HTML（内嵌 <iframe sandbox="allow-scripts" srcdoc="...">）
       │  外层 Host 脚本实现标准 MCP Apps Host postMessage 协议：
       │    - ui/initialize / ui/notifications/initialized
       │    - ui/size-changed / ui/update-model-context / ui/notifications/host-context-changed
       │    - tools/call / resources/read  ──▶ 同源 POST /ui/sessions/<sessionId>/rpc
       ▼
IPAB Daemon 本地回环 HTTP（127.0.0.1:<port>）
  └─ 验证 Host / Origin / Session UI Token
       └─ 直接转发至 SessionRegistry / DaemonMcpServer 中对应 <sessionId> 的 ipab.mcp 信道
            ▼
       App Process（@ipab/open-sdk + @ipab/mcp-apps-sdk，零 TCP 端口）
```

### 5.2 关键协议与复用点

1. **View 发现与渲染**：
   - Browser Host 打开时从 `SessionRegistry` 读取该 `sessionId` 的已发现工具与
     `ui://` 资源列表，优先选取带 `_meta.ui.resourceUri`
     的主入口 View（或首个注册的 `ui://` 资源），调用下游 `resources/read`
     获取 HTML 内容及 `_meta.ui.csp` / `prefersBorder`，注入
     `<iframe sandbox="allow-scripts" srcdoc="...">`。
   - 若该 Session 声明了多个 View，外层 Host 顶部提供轻量切换栏或按工具调用返回自动切换。
2. **协议保真**：
   - 复用 Phase 2 在 `apps/cli/src/daemon-mcp-shell.ts`
     中确立的 6 项协议保真规则（`structuredContent` / `isError`
     透传、`resources/read`
     转发、通知转发、错误帧 JSON-RPC 编码、大负载处理与生命周期清理）。
   - `ui/update-model-context`
     在无 Agent 连接时安全接收并返回成功（同时可选缓存最新上下文供后续接入的 Agent 读取）。
3. **CLI 接入与会话保活**：
   - `apps/cli/src/cli-daemon.ts` 在 CLI 发起 `open`（以及 `explore` /
     `console`）且未指定 `--no-open` 时，在 Session 进入 `ipab.mcp`
     就绪态后从 Daemon 申请该 Session 的 Browser Host URL，调用本地浏览器打开。
   - 浏览器页通过轻量的状态轮询或 SSE/事件流感知 Session 结束（`finished` /
     `cancelled` /
     `exited`）并显示终态横幅；关闭浏览器页不终止 App 进程，只有显式 `Finish` /
     `Cancel` 或 CLI 进程 `SIGINT`/`SIGTERM` 才结束 Session。

### 5.3 安全边界

- **仅限本地回环**：沿用 `daemon.ts` 的 `allowedLoopbackHost` 与
  `allowedLoopbackOrigin` 校验，严格绑定 `127.0.0.1`。
- **独立 Session UI Token（不暴露 Daemon 主 Bearer Token）**：
  - 为每个 Session 生成高熵随机 `uiToken`（仅限访问该 `sessionId` 的
    `/ui/sessions/<sessionId>` 与
    `/ui/sessions/<sessionId>/rpc`），避免将具备完整控制面权限的 Daemon 主
    `token` 暴露给浏览器地址栏或页面脚本。
  - 首跳 `GET /ui/sessions/<sessionId>?token=<uiToken>` 验证通过后，下发
    `HttpOnly; SameSite=Strict; Path=/ui/sessions/<sessionId>`
    Cookie（或内存短期凭证配合 `history.replaceState` 剥离 URL
    query 中的 token），并设置
    `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`。
- **Iframe 沙箱与 CSP**：
  - App View 运行在 `<iframe sandbox="allow-scripts">`（无
    `allow-same-origin`），无法读取外层宿主页面 Cookie 或直接调用 Daemon
    RPC，只能通过受控 `postMessage` 通道交互。
  - 外层 Host 页面设置严格 CSP（`default-src 'none'; script-src 'nonce-...'; style-src 'unsafe-inline'; connect-src 'self'; frame-src 'self' data: blob:;`）。

---

## Q6. `@ipab/open-sdk` 内部存储与上下文重构方案

### 6.1 宿主上下文与存储重构（`packages/open-sdk/src/host.ts`）

- 将 `OpenHostContext` 收敛为 `IpabAppContext & IpabOpenSessionExtension`（来自
  `@ipab/app-sdk`）。
- 入口处统一通过 `requireOpenExtension(options.context ?? getAppContext())`
  校验运行环境支持 `open-session` 能力。
- **`createHostStorage` 彻底基于 Layer 0 `context.get` 重构**：
  - `readFile(path)`：调用 `context.get(cid, path, { signal })`，校验返回
    `VfsNode.type === "file"` 后返回 `node.content`；
  - `files` 列举：通过递归调用 `context.get(cid, dirPath, { signal })`
    遍历目录树（设深度与条目上限防止恶意超深目录），生成排序后的相对文件路径列表，**彻底消除对旧
    `context.inspectBundle` 的依赖**；
  - `manifest` 与 `type` 校验：继续使用 `@ipab/bundle/data` 的
    `parseBundleManifest`、`parseBundleType`、`encodeSchema` 读取并校验
    `.bundle.yaml` 与 schema 类型，保证类型身份安全；
  - `save` / `submit` / `reportOpenSession`：直接调用 `IpabOpenSessionExtension`
    上的 `deriveBundle`、`submitBundleResult`、`reportOpenSession`。
- `readOpenFile` 内部直接委托 `@ipab/app-sdk` 的
  `readBoundedStream(stream, limit, options)`，移除重复的流读取实现。

### 6.2 MCP Apps 服务端与视图去重（`packages/open-sdk/src/mcp-apps/`）

- `packages/open-sdk/src/mcp-apps/view.ts`：删去全部重复实现的 JSON-RPC 客户端代码，简化为对
  `@ipab/mcp-apps-sdk/view` 的纯重导出（移除废弃的 `toolMap` /
  `MCP_APP_CONFIG_ELEMENT_ID` / `readToolMapFromDocument`）。
- `packages/open-sdk/src/mcp-apps/index.ts`：
  - 重导出 `@ipab/mcp-apps-sdk`
    的常量、类型、`normalizeCsp`、`hasMcpAppsUiCapability`、`createAppAssetReader`；
  - `createMcpAppServer(definition, session, options)` 将 Open 层的 `views` /
    `tools`（绑定
    `session`）与内置生命周期工具（`session_state`、`checkpoint`、`finish`、`cancel`）组装为 Layer
    1 `McpAppDefinition`，直接调用 `@ipab/mcp-apps-sdk` 的 `createMcpAppServer`
    完成资源与工具注册；
  - `runMcpApp` 调用重构后的 `runOpenApp`，底层通过 `@ipab/mcp-apps-sdk` 的
    `startMcpApp` 打开 `openChannel("ipab.mcp")` 零端口连接。
- **响应排空（Drain）与取消竞态保证**：
  - 当 `finish` 或 `cancel` 工具被调用时，确保工具调用的 JSON-RPC 响应已通过
    `IpabChannel.send()` 写回后再关闭 channel，并保留原有 `SIGINT`/`SIGTERM`
    中断撤销宿主结果（`cancelOpenSession`）的强一致性语义。

### 6.3 `@ipab/web-app-sdk` 对齐实现

- `packages/web-app-sdk/package.json` 增加 `"@ipab/app-sdk": "workspace:*"`。
- 在 `packages/web-app-sdk/src/index.ts` 内部增加
  `normalizeWebAppContext(context?: WebAppContext | IpabAppContext)`：
  - 若传入对象具备 `get` 方法（Layer 0
    `IpabAppContext`），适配为读取文件节点并返回 `node.content`；
  - 若传入旧 `WebAppContext`（具备 `readFile`），直接沿用；
  - 若省略 `context`，调用 `getAppContext()`。

---

## Q7. 仓库内置 Bundle 的单轨迁移范围与测试方案

| Bundle                    | 当前状态                                                                        | Phase 3 迁移方案                                                                                                                                                                                                         | 测试验证重点                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `bundles/open-note`       | 双轨（`src/browser.ts` + `renderNote` Web UI + `src/mcp-view.ts` MCP App View） | 移除 `src/browser.ts`、`renderNote`、`noteWeb` 及 `@ipab/web-app-sdk` 依赖；迁移至新版 `@ipab/open-sdk` + `@ipab/open-sdk/mcp-apps/view`（零 `toolMap`）；保留完整编辑、乐观锁冲突、Checkpoint/Finish/Cancel。           | 单元测试（模型、工具、MCP View）+ 集成测试（`openChannel("ipab.mcp")` 端到端 + CLI Browser Host 打开回归）。   |
| `bundles/swarm-explorer`  | 双轨（`startOpenApp` + `web` + `mcp`）                                          | 移除冗余 Web UI 入口与 `@ipab/web-app-sdk` 依赖；改为通过 `@ipab/open-sdk/mcp-apps` 单轨启动；`src/web/mcp-view.tsx` 移除 `toolMap` 依赖并直连标准 MCP App View；复用 `ExplorerHostContext` 扩展读取 Swarm 数据。        | 现有 `bootstrap`、`mcp-view`、`server` 测试迁移并通过，内置 `builtin:app.swarm-explorer` 打包与 CLI 打开验证。 |
| `bundles/system-console`  | 双轨（`startOpenApp` + `web` + `mcp`）                                          | 移除冗余 Web UI 入口与 `@ipab/web-app-sdk` 依赖；迁移至单轨 `@ipab/open-sdk/mcp-apps`；`src/web/mcp-view.tsx` 对齐标准 `/view` 客户端。                                                                                  | 现有 `bootstrap`、`mcp-view` 测试与内置 `builtin:app.system-console` 打包及 CLI 打开验证。                     |
| `bundles/testcase-viewer` | CID 模式走 `runMcpApp` + `web`，`--folder` 模式走 `@ipab/bundle-viewer-sdk`     | 移除 `@ipab/bundle-viewer-sdk` 与 `@ipab/web-app-sdk` 依赖，移除 `testcaseWeb` 与旧 `web` 入口；统一通过 `@ipab/open-sdk` 单轨 MCP App 打开（本地目录通过 `ipab open <dir>` 传入快照 CID，或按需保留轻量本地只读加载）。 | `app.test.ts`、`mcp-apps.test.ts`、`mcp-view.test.tsx`、`prepare.test.ts` 全绿。                               |
| `bundles/template-viewer` | 基于 `@ipab/bundle-viewer-sdk` 的只读 Viewer                                    | 移除 `@ipab/bundle-viewer-sdk` 依赖，迁移为基于 `@ipab/open-sdk` 的只读 MCP App（或验证 `apps/cli/test/template-bundles.test.ts` 对应场景）。                                                                            | 单元/构建测试通过且无 `@ipab/bundle-viewer-sdk` 残留引用。                                                     |

> 同时清理 `apps/cli/src/daemon-session-registry.ts` 中仅用于旧 `OpenDescriptor`
> 的测试辅助与冗余路径（如仍需兼容历史已构建的旧 Bundle，在 `technical-spec`
> 实施时明确仅保留最小只读兼容或在确认无外部旧包依赖后清理，避免与 `ipab.mcp`
> 冲突）。

---

## Q8. Workspace 构建图、交付清单与全仓文档同步范围

1. **Workspace 与构建配置**：
   - 删除 `packages/bundle-viewer-sdk/` 与 `templates/bundle-viewer/`；
   - 更新
     `apps/cli/src/template-source.ts`（`seedTemplateNames = ["node", "web-app"]`）与
     `apps/cli/test/template-bundles.test.ts`；
   - 更新 `packages/open-sdk/package.json`（移除 `@ipab/web-app-sdk`，添加
     `@ipab/app-sdk`、`@ipab/mcp-apps-sdk`）、`packages/web-app-sdk/package.json`（添加
     `@ipab/app-sdk`）及各迁移 Bundle 的 `package.json`；
   - 更新
     `pnpm-lock.yaml`、`turbo.json`、`apps/cli/turbo.json`（确认构建拓扑无循环且严格单向）。
2. **交付与冒烟清单**：
   - `scripts/package-smoke.mjs`：包数量断言从 `9` 更新为 `8`（移除
     `@ipab/bundle-viewer-sdk`）；
   - `.github/workflows/publish-npm.yaml`：从 `push.tags` 与
     `workflow_dispatch.inputs.package.options` 中移除
     `@ipab/bundle-viewer-sdk`。
3. **文档与 Skill 同步**：
   - 根
     [README.md](../../../../README.md)、[CONTRIBUTING.md](../../../../CONTRIBUTING.md)；
   - [docs/design-overview.md](../../../../docs/design-overview.md)、[docs/open-app.md](../../../../docs/open-app.md)、[docs/reference.md](../../../../docs/reference.md)、[docs/release-roadmap.md](../../../../docs/release-roadmap.md)、[docs/agent-project.md](../../../../docs/agent-project.md)、[docs/swarm-explorer.md](../../../../docs/swarm-explorer.md)；
   - 各 SDK
     README：[packages/open-sdk/README.md](../../../../packages/open-sdk/README.md)、[packages/web-app-sdk/README.md](../../../../packages/web-app-sdk/README.md)、[packages/app-sdk/README.md](../../../../packages/app-sdk/README.md)、[packages/mcp-apps-sdk/README.md](../../../../packages/mcp-apps-sdk/README.md)；
   - [skills/ipab/references/USAGE.md](../../../../skills/ipab/references/USAGE.md)；
   - 总追踪 Idea
     `.silvermoon/i/202612090608be75/{requirements,technical-spec}/Spec.md`。

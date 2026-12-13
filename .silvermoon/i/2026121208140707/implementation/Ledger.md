# 实现记录（Ledger）：MCP Apps 薄壳嵌入 Daemon HTTP 只读静态资源宿主

> Idea ID：`2026121208140707`（`mcp-shell-http-host`）  
> 实现分支：`agents/mcp-apps-research-experiments`  
> 主实现提交：`68a2b67c57f3626d05f4d421b75f3e8898896f9b`（`68a2b67c`）

## 实现内容（做了哪些东西）

### 1. `@ipab/mcp-apps-sdk` 静态入口声明（`packages/mcp-apps-sdk`）

- `packages/mcp-apps-sdk/src/types.ts`：`McpAppViewDefinition` 新增可选
  `assetEntry?: string` 字段。
- `packages/mcp-apps-sdk/src/server.ts`：`defineMcpApp` 中通过
  `normalizeAssetPath` 校验并规范化 `assetEntry`；`createMcpAppServer` 同时在
  `resources/list` 与 `resources/read` 的 `_meta.ui.assetEntry`
  中透出该静态入口路径，未声明时保持完全向后兼容。

### 2. `SessionRegistry` 活跃 Assets Bundle CID 派生与入口解析（`apps/cli`）

- `apps/cli/src/daemon-api.ts`：在 `DaemonService.createSessionRunHost()` 中实现
  `resolveAppAssetsBundle(appCid)`（仅解析 `resources/mcp` 子目录的规范化 UnixFS
  CID 与排序后的 `.html` 相对入口清单，不暴露 `appCid` 根）及有界读取
  `readAssetBundleFile(assetsBundleCid, relPath, { maxBytes })`（默认 64
  MiB 上限防 OOM）。
- `apps/cli/src/daemon-session-registry.ts`：
  - `AppViewSpec` 支持解析 `_meta.ui.assetEntry`；
  - `InternalSession` 记录
    `assetsBundleCids`、`primaryAssetsBundleCid`、`assetsHtmlEntries`，通过 in-flight
    Promise 合并并发解析、在 `appCid`
    变更时重置旧资产包字段、且不永久缓存瞬态失败；
  - 新增 `hasActiveAssetBundleCid(cid)`（实时遍历当前 `active`/`detached`
    会话派生白名单，零额外引用计数表）与
    `readActiveAssetBundleFile(cid, relPath, options)`；
  - 新增 `resolveViewFramePath` / `resolveViewFrameUrl`（显式 `assetEntry`
    优先；仅当 `session.views.length <= 1` 时启用 `index.html` / 唯一 `.html`
    自动推导，多视图未声明 `assetEntry` 时返回 `null` 安全回退 `/view` 或
    `srcdoc`）。

### 3. Daemon 只读静态资源路由 `/ui/r/:assetsBundleCid/*` 与双宿主对齐

- `apps/cli/src/daemon-static-assets.ts`（新增）：实现纯只读
  `/ui/r/:assetsBundleCid/<relPath>` 处理器：
  - 仅放行 `GET` / `HEAD` / `OPTIONS`，其他写方法硬性返回
    `405`（`Allow: GET, HEAD, OPTIONS`）；
  - 严格回环 `Host` 校验（非 `127.0.0.1:<port>` / `localhost:<port>` 返回
    `403`）；
  - 严格 CID 解析与 `registry.hasActiveAssetBundleCid`
    白名单检查（未声明/非法/终态会话一律 `404`）；
  - 原始路径反斜杠/编码分隔符/空字节/`..`
    穿越拒绝（`400`），目录节点禁列举（`404`），超限文件返回 `413`；
  - 显式 MIME 白名单、`Cache-Control: private, max-age=31536000, immutable`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、无凭证只读 CORS（`Access-Control-Allow-Origin: *`）、无
    `X-Frame-Options`、以及显式回环 Origin 独立 CSP（含 `'wasm-unsafe-eval'` 与
    `worker-src blob: http://127.0.0.1:<port>`）。
- `apps/cli/src/daemon.ts`：将 `/ui/r/` 路由与 `/ui/sessions/` 一并分派至
  `browserHostHandler`。
- `apps/cli/src/daemon-browser-host.ts`：接入
  `handleStaticAssetRequest`，外层伪 Host 的
  `<iframe id="app-frame" sandbox="allow-scripts allow-forms">` 优先挂载
  `/ui/r/:assetsBundleCid/<entry>` 并支持多视图 Tab 切换，无 `assetsBundleCid`
  时保留 `/ui/sessions/:id/view` 遗留回退；控制面 `/rpc`、`/status`、`/events`
  Cookie + Origin/Header 边界不变。

### 4. MCP 薄壳双模加载与自动降级

- `apps/cli/src/daemon-mcp-shell.ts`：
  - `SESSION_HOST_CSP.frameDomains` 更新为
    `["http://127.0.0.1:*"]`（其余三域保持空数组）；
  - 在 `createSessionHostController` 与内联 `renderSessionHostShellHtml()`
    中同步实现 HTTP iframe 主路径（零 `session_ui_fetch` 直接挂载
    `frameUrl`）、`securitypolicyviolation` 即时降级与 `httpFrameBlocked`
    会话记忆、2500ms 握手超时自动降级至 `session_ui_fetch` +
    `srcdoc`、降级前立即将旧 HTTP iframe 置空（`about:blank`）并在
    `ui/initialize` 上增加 `if (!mounted) return;` 守卫、通过 `mountGeneration`
    防止陈旧回调串扰、无损回放 `pendingToolInput` / `pendingToolResult`；保持
    `sandbox="allow-scripts allow-forms"`（不含 `allow-same-origin`）。
- `apps/cli/src/daemon-mcp.ts`：在
  `session_open`、`session_exec`、`session_view`、`session_ui_fetch` 的
  `structuredContent` 中输出可选 `frameUrl`。

### 5. 独立代码审查与修复

- 由独立 `code-review`
  Sub-Agent 审查全量 diff 后修复 3 项边界缺陷并补充回归测试：
  1. 多视图无 `assetEntry` 时禁止误回退单 HTML 推导；
  2. `ensureAppAssetsBundleResolved` 增加 in-flight Promise 并发合并、`appCid`
     变更旧值重置与失败不永久缓存；
  3. HTTP → `srcdoc` 降级期间立即置空旧 iframe 并对 `ui/initialize` 增加
     `mounted` 守卫防止晚到握手吞噬初始 payload。

## 测试用例变更记录

- **新增**：
  - `apps/cli/test/daemon-static-assets.test.ts`：覆盖
    `TC-02`–`TC-08`（活跃 CID 派生与终态释放、并发解析合并与瞬态失败重试、显式
    `assetEntry`
    与单 HTML 自动推导、多视图混合回退、MIME 映射、CORS/`405`/独立 CSP 响应头、白名单/禁列举/穿越/`Host`/大小上限、浏览器伪 Host
    `/ui/r/` 挂载与控制面保护）。
  - `packages/mcp-apps-sdk/test/define-and-assets.test.ts`：新增
    `TC-01`（`assetEntry` 规范化、非法路径拒绝、`resources/list` 与
    `resources/read` 的 `_meta.ui.assetEntry` 输出及未声明向后兼容）。
  - `apps/cli/test/daemon-mcp-shell.test.ts`：新增 `TC-09`–`TC-12`
    及晚到 HTTP 握手回归用例（`SESSION_HOST_CSP`、HTTP 主路径零
    `session_ui_fetch`、`securitypolicyviolation` 即时降级与 `httpFrameBlocked`
    记忆、2500ms 超时降级、`about:blank` 置空与 `ui/initialize`
    守卫、`mountGeneration` 防串扰、双向 MCP `postMessage`
    全协议桥接与内联 HTML 脚本行为校验）。
- **修改**：
  - `apps/cli/test/daemon-mcp-apps-phase2.test.ts`：更新
    `SESSION_HOST_CSP.frameDomains` 断言为 `["http://127.0.0.1:*"]`。
  - `apps/cli/test/daemon-mcp-branches.test.ts`：为测试 stub 补充
    `resolveViewFrameUrl` 返回值。
- **删除**：无。
- **提交 commit**：`68a2b67c57f3626d05f4d421b75f3e8898896f9b`

## 验证记录（验了哪些东西）

1. **定向包级构建、类型检查、Lint 与 Vitest**（包含 commit `68a2b67c`
   全部代码）：
   - `pnpm --filter @ipab/mcp-apps-sdk test`：**PASS**（4 个测试文件，19/19 通过）
   - `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/daemon-static-assets.test.ts test/daemon-mcp-shell.test.ts test/daemon-browser-host.test.ts test/daemon-mcp-apps-phase2.test.ts test/daemon-mcp-tools.test.ts test/daemon-mcp-branches.test.ts test/daemon-mcp-security.test.ts test/daemon-session-lifecycle.test.ts test/daemon-session-integration.test.ts test/daemon-session-registry-branches.test.ts`：**PASS**（10 个测试文件，155/155 通过）
2. **根仓全量质量门禁**（包含 commit `68a2b67c` 全部代码）：
   - 命令：`pnpm check`（依次执行
     `format-check`、`turbo run build`、`lint-package`、`typecheck`、`eslint --max-warnings=0`、`turbo run test-ci`）
   - 结果：**PASS**（退出码 `0`，38/38 Turbo 任务成功；其中 `@ipab/cli`
     72 个测试文件、729 条测试通过，0 失败）。

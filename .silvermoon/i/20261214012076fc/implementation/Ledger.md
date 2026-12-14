# 实现记录（Ledger）：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 对应技术规格：[technical-spec/Spec.md](../technical-spec/Spec.md)（`c62bbb6885853c670bd58b96b4383f295cc6c5ff`）、[technical-spec/Supplemental.md](../technical-spec/Supplemental.md)；对应测试规格：[test-spec/Spec.md](../test-spec/Spec.md)（`b4e2d7786d1fe8e123baa9f7b0c2892fe03f5893`）。

## 实现内容（做了哪些东西）

全部实现按模块分为 3 个功能 commit 与 1 个独立代码审查修复 commit，严格遵循「规范结构全必填 + 边界
`Partial` 一次展开 + 判别联合」「顶层 `EmbedSessionHandleBase`
与 Open 保存语义解耦」「100% HTTP(S) `/ui/r/` 挂载、零 `srcdoc` 回退与零
`embed_fetch_html`」以及既有安全隔离基线（无 `allow-same-origin`、无
`frame-ancestors *`）：

1. **`b3deb6a6` —
   `feat(mcp-apps-sdk): add embedded app session host bridge and deprecate legacy EmbeddedView`**
   - 新增 `packages/mcp-apps-sdk/src/embedded-session-types.ts`：定义
     `EmbedSessionOpenSpec` / `EmbedSessionOpenRequest`、按
     `uiKind`（`mcp-app | web-app | none`）判别的
     `EmbedSessionHandle`（`EmbedSessionHandleBase` 不含
     `dirty`/`confirmedCid`）、`EmbedControlParams` / `EmbedSizingPolicy` /
     `EmbedDetachOutcome` / `EmbeddedHostContextPayload` /
     `EmbeddedSessionFrameState` / Surface B `ipab:embed/v1`
     判别信封及全部纯函数规范化器。
   - 新增 `packages/mcp-apps-sdk/src/embedded-session-host.ts`：实现无框架依赖的
     `createEmbeddedSessionHostBridge`（严格
     `event.source === iframe.contentWindow` 校验、纯 HTTP(S) `frameUrl`
     挂载、`ui/initialize` 与浅 diff `ui/notifications/host-context-changed`
     投影、`ResizeObserver` 防抖宽度同步、`auto-height`
     有限值裁剪/死区/防抖与防震荡闭环、RPC 转发与局部错误隔离、长轮询事件同步、基于
     `securitypolicyviolation` + 3s/8s 超时的证据化降级状态机）。
   - 更新 `packages/mcp-apps-sdk/src/view.ts` 与 `src/index.ts`：增量补充
     `McpAppContainerDimensions` 与 `McpAppIpabHostExtension` 并导出新符号。
   - 更新 `packages/mcp-apps-sdk/src/embedded-view.ts` 与
     `src/embedded-view-host.ts`：为旧版单文件 `srcdoc` `EmbeddedView` 导出添加
     `@deprecated` JSDoc 标注，零运行时变更。

2. **`2ae1427a` —
   `feat(cli): implement embedded app session manager, CSP gate, embed shell, and IPC`**
   - 新增 `apps/cli/src/daemon-embed-session.ts`：实现
     `EmbedSessionManager`（特权 `kind: "session"` Attach 与 `kind: "target"`
     Attach-or-Spawn、`reuseKey` 与 `inFlightOpenByKey` 并发合并、旧式内联 HTML
     MCP App 视图物化为只读
     `/ui/r/<viewHtmlCid>/index.html`、跨类型目标分类及无 UI 临时会话自动回收、三层环路/Console 自递归/深度
     `MAX_EMBED_DEPTH = 1`/子树高度拦截、父级 `maxEmbedsPerParent = 4` 与全局
     `maxSessions` 配额、Attach 仅 detach
     / 临时 Spawn 宽限回收与外部附着升级及 Open 脏编辑保护、服务端 `readOnly`
     写工具拦截、有界长轮询事件流、256-bit 单作用域 `embedToken`
     SHA-256 校验与即时吊销）及 Layer 2 `"ipab.embed/v1"`
     `KernelChannelHandler`。
   - 更新 `apps/cli/src/daemon-session-registry.ts`：扩展
     `InternalSession`（`embeddedViewports`、`childEmbedIds`、`ephemeralLifecycle`、`embedDepth`、`inlineAssetViews`）、空闲计时器活跃客户端判定、外部客户端附着自动升级、父退出
     `graceMs: 0` 级联清理、`"embed_parent_cleanup"`
     退出原因码、`SessionReadOnlySnapshot` 观测字段与
     `isEmbedCapableAssetBundleCid`。
   - 更新 `apps/cli/src/daemon-static-assets.ts`：扩展 `buildStaticAssetCsp`
     支持 `StaticAssetCspPolicy`（默认保持 `frame-src 'none'` 与
     `immutable`，仅对活跃深度 0 可嵌入父资产放行环回 `/ui/r/` 并切换
     `cache-control: private, no-cache`）。
   - 更新 `apps/cli/src/daemon-browser-host.ts`：实现 Surface B 无 Chrome 路由
     `GET /ui/sessions/:id/embed`、`GET /embed/events`（`Last-Event-ID` 补齐与
     `embed_revoked`）与
     `POST /embed/rpc`（`frame-ancestors 'self'`、`X-Frame-Options: SAMEORIGIN`、`history.replaceState`
     剥离 `?embedToken=`、同源 `ipab:embed/v1` 桥接）。
   - 更新
     `apps/cli/src/system-console.ts`、`apps/cli/src/ipc.ts`、`apps/cli/src/context.ts`
     与 `apps/cli/src/daemon-api.ts`：新增仅授予 `builtin://console` 的
     `"embed-session"` 权限、4 项
     `embedOpen`/`embedDetach`/`embedRpc`/`embedEvents` 宿主 IPC 接线与
     `"ipab.embed/v1"` 最小权限通道注册。

3. **`05f8d4be` —
   `feat(system-console): add embedded app session tools and EmbeddedSessionFrame UI`**
   - 更新 `bundles/system-console/src/server/host.ts` 与
     `src/server/app.ts`：扩展 `SystemConsoleHostPort` 并注册 4 个
     `visibility: ["app"]`
     工具（`console_embed_open`、`console_embed_detach`、`console_embed_rpc`、`console_embed_events`）。
   - 新增 `bundles/system-console/src/shared/EmbeddedSessionFrame.tsx`：基于
     `createEmbeddedSessionHostBridge` 实现纯 HTTP(S)
     `<iframe sandbox="allow-scripts allow-forms">`
     嵌入面板（代际号取消过期打开、模式徽章、从快照/事件派生的 Open
     `Unsaved`/`confirmedCid`
     徽章、刷新/全屏/独立窗口打开、Open 临时脏会话三选一关闭确认、基于运行时证据的局部降级/错误卡片）。
   - 更新
     `bundles/system-console/src/shared/ConsoleApp.tsx`、`FileExplorerView.tsx`、`FileInspector.tsx`、`model.ts`、`src/web/mcp-view.tsx`
     与 `src/web/style.css`：在 Active
     Sessions 详情抽屉与 Files/Bundles 详情面板（含 `onOpenEmbeddedBundle`
     回调与双击入口）接入 `<EmbeddedSessionFrame>`，并透传实时主题切换。

4. **`270212df` —
   `fix(embed): resolve code-review revocation, promotion, dirty-save, TOCTOU, CSP, and close-stall issues`**
   - 修复独立 `code-review` 发现的 7 项高/中危边界问题：
     1. `revokeRuntime` / `pollEmbedEvents` 不再在 `eventSeq === afterSeq`
        时丢弃 `embed-revoked`，且 SDK `runEventLoop` 将
        `EMBED_REVOKED`/`EMBED_FORBIDDEN` 视为终态终止重试；
     2. `SessionRegistry.viewSession` 与外部 `callTool` 触发
        `promoteEphemeralSession` 升级；
     3. `dirtyPolicy: "save"` 校验保存工具存在性与 `!result.isError`（失败时保留
        `detached` 并抛出 `EMBED_SAVE_FAILED`），前端脏关闭显式传入 `graceMs: 0`
        并展示保存错误；
     4. `closeSessionVerified` 的 `discard`/`close` 路径完整执行
        `revokeAllForChild`、`detachAllForParent(graceMs: 0)`、资产释放与终态事件广播；
     5. `openEmbed` 在 `registerAttachment` 前零 `await` 同步重查
        `freshParent`/`freshChild`
        并复验配额/环路/深度，消除 TOCTOU 竞态与孤儿临时进程；
     6. `buildStaticAssetCsp` 在 `allowEmbedFrames: true` 时同时放行
        `127.0.0.1:<port>/ui/r/` 与 `localhost:<port>/ui/r/`；
     7. `daemon-browser-host.ts` 将长轮询 `console_embed_events` 排除出
        `pendingToolCalls`，消除关闭 Console 时长达 20s 的阻塞。

## 测试用例变更记录

- **新增**：
  - `packages/mcp-apps-sdk/test/embedded-session-host.test.ts`（覆盖
    `TC-E01`、`TC-E21`–`TC-E25` 及 `EMBED_REVOKED`/`EMBED_FORBIDDEN` 终态回归）
  - `apps/cli/test/daemon-embed-session.test.ts`（覆盖 `TC-E01`–`TC-E15`
    及外部升级、脏保存失败保护、`closeSessionVerified`
    级联清理、TOCTOU 并发防孤儿、`embed-revoked` 投递回归）
  - `apps/cli/test/daemon-embed-http.test.ts`（覆盖 `TC-E16`–`TC-E20` 及
    `localhost`+`127.0.0.1` 双环回 `frame-src`、长轮询不阻塞 Close
    Session 回归）
  - `bundles/system-console/test/embedded-session.test.tsx`（覆盖
    `TC-E26`–`TC-E29` 及 `dirtyPolicy: "save"` `graceMs: 0`
    与保存失败保留现场回归）
- **修改**：
  - `apps/cli/test/system-console.test.ts`（补齐 `SessionReadOnlySnapshot`
    新增只读观测字段 `embeddedViewportCount` / `ephemeralOwnerSessionId`）
  - `bundles/system-console/test/server.test.ts`（补齐 `SystemConsoleHostPort`
    4 个 `embed*` mock 方法）
- **删除**：无
- **提交 commit**：`b3deb6a6`、`2ae1427a`、`05f8d4be`、`270212df`

## 验证记录（验了哪些东西）

在最终实现 commit `270212df` 上执行了以下真实本地校验并全部通过：

1. **包级专项验证**：
   - `pnpm --filter @ipab/mcp-apps-sdk run build && typecheck && lint-package && test-ci` +
     `eslint`：6 个测试文件 / **56 passed**，0 errors / 0
     warnings，`publint --strict` 通过。
   - `pnpm --filter @ipab/cli run build && typecheck` +
     `eslint` + 定向 Vitest（`daemon-embed-session`、`daemon-embed-http`、`daemon-static-assets`、`daemon-browser-host`、`daemon-session-registry-branches`、`system-console`）：6 个测试文件 /
     **127 passed**，0 errors / 0 warnings。
   - `pnpm --filter @ipab/system-console run build && typecheck && test-ci` +
     `eslint`：4 个测试文件 / **44 passed | 1 skipped (45)**，`dist/app.car`
     打包校验通过，0 errors / 0 warnings。
2. **仓库全量门禁（`VITEST_MAX_WORKERS=1 pnpm check` on `270212df`）**：
   - `format-check`（`prettier --check .`）：**PASS**
   - `build`（全仓 19 个包）：**19/19 PASS**
   - `lint-package`（`publint --strict`）：**20/20 PASS**
   - `typecheck`（根 + 全部包）：**31/31 PASS**
   - `lint-workspace`（`eslint . --max-warnings=0`）：**PASS**（0 errors, 0
     warnings）
   - `test-ci`（全仓 38 个测试任务）：**38/38 PASS**（其中 `@ipab/cli`: 76 test
     files passed, **765 passed**；`@ipab/mcp-apps-sdk`: **56
     passed**；`@ipab/system-console`: **44 passed**）。

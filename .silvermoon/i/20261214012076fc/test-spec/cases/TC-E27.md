# TC-E27：Active Sessions 详情抽屉嵌入渲染、Open 快照派生徽章与代际号防串台

> 所属模块：System
> Console 宿主端口与前端嵌入式渲染面板（Console 后端工具与前端双落点集成）
> 建议测试落点：`bundles/system-console/test/console-embed-drawer.test.tsx`

## 前置条件

1. 在 jsdom + React Testing Library 环境中渲染 `ConsoleApp`（注入可控
   `console_embed_open` / `detach` / `rpc` / `events` mock）。
2. 会话列表包含：
   - `openSession`：`mode: "open"`、`supportsOpenSave: true`、`status: "active"`、初始
     `dirty: false`、`confirmedCid: "bafy_v1"`；
   - `execSession`：`mode: "exec"`、`supportsOpenSave: false`、`status: "active"`；
   - `consoleSelf`：当前 Console 自身会话。

## 测试步骤

1. 在 Active Sessions 列表中点击选中 `openSession`，触发详情抽屉打开，确认发起
   `console_embed_open({ kind: "session", sessionId: openSession.id })`（返回不含
   `dirty`/`confirmedCid` 的纯 `EmbedMcpAppSessionHandle`）。
2. 检查抽屉内的模式徽章、iframe `sandbox` 与 `src`、工具栏按钮，以及从
   `SessionReadOnlySnapshot` 派生的 `confirmedCid: bafy_v1` 展示。
3. 通过 `console_embed_events` 推送更新后的会话快照（`dirty: true`，随后保存为
   `dirty: false, confirmedCid: "bafy_v2"`），验证抽屉头部徽章实时刷新。
4. 切换选中 `execSession`，验证对 `openSession` 调用
   `console_embed_detach`（不调用 `close`），且 `execSession`
   抽屉仅展示通用状态而不展示 Open 专用 `Unsaved` / `confirmedCid` 保存徽章。
5. **代际号防串台测试**：让选中 `sA` 的 `console_embed_open`
   延迟 200ms 才 resolve，在 50ms 时快速切换选中 `sB`（立刻 resolve 挂载）；等待
   `sA` 的过期 Promise resolve 后检查画面与 `detach` 调用。
6. 选中 `consoleSelf` 或关闭详情抽屉，检查行为。

## 预期结果

1. 选中 `openSession` 挂载
   `<iframe sandbox="allow-scripts allow-forms" src={handle.frameUrl}>`，明确展示「已附着 · 关闭面板不终止原会话」徽章以及「刷新」「独立窗口打开」「全屏展开」按钮。
2. `dirty`（`Unsaved` 标签）与 `confirmedCid` 严格从 `SessionReadOnlySnapshot`
   与 `console_embed_events` 推送的会话快照派生并实时同步，不依赖
   `EmbedSessionHandle` 字段。
3. 切换至 `execSession` 时仅调用 `console_embed_detach` 释放旧
   `embedId`，**绝不**触发关闭/终止原会话接口；`execSession`
   抽屉不渲染 Open 保存专属徽章。
4. 过期异步打开 `sA` 返回的 `staleHandle` **绝不**覆盖当前正在显示的 `sB`
   iframe，前端立即异步调用
   `console_embed_detach({ embedId: staleHandle.embedId })` 清理服务端句柄。
5. 选中 Console 自身时不尝试嵌入自身；关闭抽屉时立即调用 `console_embed_detach`
   释放当前附着。

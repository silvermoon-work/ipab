# TC-E28：Files / Bundles 详情面板 Attach-or-Spawn 嵌入与 Open 脏编辑关闭确认

> 所属模块：System
> Console 宿主端口与前端嵌入式渲染面板（Console 后端工具与前端双落点集成）
> 建议测试落点：`bundles/system-console/test/file-inspector-embed.test.tsx`

## 前置条件

1. 在 jsdom + React Testing Library 环境中渲染 `FileExplorerView` /
   `FileInspector`，注入可控 `console_embed_*` mock。
2. 准备三个 Bundle 条目：
   - `reusedBundle`：点击打开时 `console_embed_open` 返回
     `attachMode: "attach"`；
   - `ephemeralOpenBundle`：点击打开时返回
     `attachMode: "ephemeral_spawn"`（目标支持 Open 保存
     `supportsOpenSave: true`）；
   - `unboundBundle`：点击打开时抛出 `EMBED_NO_APP_BOUND`。

## 测试步骤

1. 在 `FileInspector` 选中
   `reusedBundle`，点击主操作按钮「在面板中打开应用」（并单独验证通过
   `onOpenEmbeddedBundle(entry)` 回调触发同一路径）。
2. 选中 `ephemeralOpenBundle` 并点击「在面板中打开应用」，检查徽章文案；随后通过
   `console_embed_events` 推送快照 `dirty: true`。
3. 在 `dirty: true`
   状态下点击关闭嵌入面板或切换到另一文件条目，检查是否弹出轻量确认条，分别测试点击「保存并关闭」「丢弃修改并关闭」「保留在后台」时传给
   `console_embed_detach` 的 `dirtyPolicy`。
4. 模拟非 Open / `exec`
   临时会话（`supportsOpenSave: false`）关闭面板，验证直接干净卸载不弹 Open 确认条。
5. 选中 `unboundBundle`
   点击「在面板中打开应用」，检查错误引导与「进入内部文件」操作。

## 预期结果

1. `reusedBundle` 调用 `console_embed_open({ kind: "target", target, swarm })`
   成功渲染
   `<EmbeddedSessionFrame>`，展示徽章「已复用运行中会话 · 关闭面板不影响原会话」；`onOpenEmbeddedBundle`
   回调与按钮复用同一挂载路径。
2. `ephemeralOpenBundle` 展示徽章「临时会话 · 关闭面板自动回收」。
3. 当支持 Open 保存的临时会话观测到 `dirty === true`
   时，关闭/切换拦截并呈现三个明确选项：
   - 点击「保存并关闭」调用
     `console_embed_detach({ embedId, dirtyPolicy: "save" })`；
   - 点击「丢弃修改并关闭」调用
     `console_embed_detach({ embedId, dirtyPolicy: "discard" })`；
   - 点击「保留在后台」调用
     `console_embed_detach({ embedId, dirtyPolicy: "keep-detached" })`。
4. 非 Open / `exec` 临时会话关闭时直接调用默认
   `console_embed_detach`，不弹出 Open 保存确认条。
5. `unboundBundle` 收到 `EMBED_NO_APP_BOUND`
   后在预览区呈现可操作引导（「该 Bundle 尚未绑定默认应用，可点击『进入内部文件』浏览内容」），点击「进入内部文件」仍可正常进入 Bundle 目录。

# TC-06-reuse-viewport-and-open-browser：复用附着合并 Viewport、恢复 Detached 与按方控制浏览器

## 对应需求/技术规格

- 需求规格：目标一第 1、3 条；目标二第 3 条；验收标准 1
- 技术规格：`technical-spec/Spec.md` Q6 第 1 节（`attachedViewports`
  合并、`detached → active` 恢复、按本次调用方 `openBrowser`
  决定是否打开浏览器）

## 前置条件

1. 临时本地 Daemon 与 `SessionRegistry`
   已初始化，注入可观测的浏览器打开桩（记录每次浏览器唤起 URL 与次数）。
2. 目标 `ipab://local/demo/note` 指向有效 Open App 与 Content Bundle。

## 操作步骤

1. 模拟 MCP 端调用
   `openSession({ target: "ipab://local/demo/note", viewportId: "mcp-vp-1", openBrowser: false })`，创建会话
   `s1`。
2. 模拟 `mcp-vp-1` 断开连接，使 `s1` 状态转为 `detached`（进程保持运行）。
3. 模拟 CLI 端复用打开
   `openSession({ target: "ipab://local/demo/note", openBrowser: true })`。
4. 模拟另一 MCP 端复用打开
   `openSession({ target: "ipab://local/demo/note", viewportId: "mcp-vp-2", openBrowser: false })`。
5. 检查 `s1` 的 `status`、`attachedViewports`、`reused`、内存 `revision`
   以及浏览器唤起桩记录。

## 预期结果

1. 步骤 1 创建 `s1`（`reused === false`），浏览器唤起次数为
   `0`，`attachedViewports` 包含 `"mcp-vp-1"`。
2. 步骤 2 后 `s1.status === "detached"`，子进程仍存活。
3. 步骤 3 返回 `s1` 且 `reused === true`，`s1.status` 恢复为
   `"active"`，浏览器唤起次数增加 1 且目标 URL 为 `s1` 的有效 `webUrl`。
4. 步骤 4 返回 `s1` 且 `reused === true`，`attachedViewports` 包含
   `"mcp-vp-2"`，浏览器唤起次数保持不变（不因 CLI 先打开而再次弹窗）。
5. 全程 `s1` 的内存模型、`revision` 与 `targetBaseCid` 均完整保留，未被重置。

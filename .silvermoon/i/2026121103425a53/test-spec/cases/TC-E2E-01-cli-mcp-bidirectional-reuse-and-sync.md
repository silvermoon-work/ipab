# TC-E2E-01-cli-mcp-bidirectional-reuse-and-sync：CLI ↔ MCP 双向复用、即时返回与实时同步

## 对应需求/技术规格

- 需求规格：目标一（CLI ↔
  MCP 双向自动复用与实时同步）；目标二（CLI 即时返回与生命周期解耦）；验收标准 1、2、3
- 技术规格：`technical-spec/Spec.md` Q3、Q6；`technical-spec/Supplemental.md`
  Q1、Q2

## 前置条件

1. 本机运行最新构建的 `ipab` CLI 与本地 Daemon 服务。
2. 本地 Swarm 已发布可写目标 `ipab://local/demo/memo-doc`（指向初始
   `baseCid`），并已关联适配了本特性的 Open App（如临时目录
   `D:\Temp\ipab-phase3-demos\` 中的 `open-memo` 或内置 `open-note`）。
3. 具备可调用 IPAB
   MCP 工具（`session_open`、`session_call`、`session_inspect`、`session_close`）的 Agent 客户端与本机浏览器。

## 操作步骤

1. **CLI 先开 → MCP 后开**：
   - 在终端执行
     `ipab open ipab://local/demo/memo-doc --json`，观察终端是否立即返回；在浏览器中打开返回的
     `webUrl`。
   - 通过 MCP 调用
     `session_open({ target: "ipab://local/demo/memo-doc" })`，记录返回的
     `sessionId` 与 `reused`。
2. **多端免刷新实时同步（双向）**：
   - 通过 MCP `session_call` 调用写工具修改文档内容（使 `revision`
     递增），不刷新浏览器页面，观察浏览器视图变化。
   - 在浏览器视图中输入并提交一次修改，观察 MCP 嵌入式 Apps UI 视图（及
     `session_call("session_state")`）是否自动同步最新内容。
   - 在浏览器表单中输入未提交草稿（dirty），再通过 MCP `session_call`
     修改内容，观察浏览器是否保护未提交草稿并提示远端已更新。
3. **生命周期解耦与显式 `--new`**：
   - 关闭运行 CLI 的终端窗口并关闭浏览器标签页，通过 MCP `session_inspect`
     确认该共享 Session 仍存活。
   - 执行
     `ipab open ipab://local/demo/memo-doc --new --no-open --json`，确认创建了新的独立
     `sessionId`；随后关闭所有测试会话。
4. **反向验证（MCP 先开 → CLI 后开）**：
   - 先通过 MCP `session_open({ target: "ipab://local/demo/memo-doc" })`
     创建新会话 `s2`。
   - 再在终端执行 `ipab open ipab://local/demo/memo-doc --json`，确认复用 `s2`
     且按 CLI 默认唤起浏览器展示同一会话。

## 预期结果

1. 步骤 1 中 CLI 命令在会话就绪后立即返回退出码 `0`（不阻塞终端），输出
   `reused: false`；随后 MCP `session_open` 返回与 CLI 相同的 `sessionId` 且
   `reused: true`。
2. 步骤 2 中任一端提交修改后，另一端无需手动刷新页面即可实时看到最新内容与
   `revision`；dirty 本地草稿不被静默覆盖，页面明确提示远端已更新。
3. 步骤 3 中关闭终端与浏览器标签页不会杀死 Daemon 托管的共享 Session；`--new`
   成功创建全新独立的 `sessionId` 且 `reused: false`。
4. 步骤 4 中先 MCP 后 CLI 同样返回相同 `sessionId`（`s2`）且 CLI 输出
   `reused: true`，双向复用对称一致。

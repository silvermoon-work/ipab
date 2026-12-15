# auto-21：复用、双入口、关闭协商与脏保护无退化回归

- **用例 ID**：`auto-21-existing-flows-regression`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-1`、`AC-4`、`AC-8` / `Q1`–`Q8`
- **目标测试套件**：
  - `apps/cli/test/open-session-reuse-and-sync.test.ts`
  - `apps/cli/test/open-drafts-and-lifecycle.test.ts`
  - `apps/cli/test/daemon-browser-host.test.ts`
  - `apps/cli/test/daemon-mcp-apps-phase2.test.ts`
  - `apps/cli/test/daemon-embed-session.test.ts`
  - `apps/cli/test/daemon-session-integration.test.ts`
  - `bundles/system-console/test/embedded-session.test.tsx`

## 前置条件

- 已完成 Run / Session 规范 UUID 统一与 SQLite 便签全端接入。
- 已具备 `open-note` 测试 Bundle 与本地测试 Daemon 运行环境。

## 操作步骤

1. **会话复用与便签解耦回归**：
   - 使用 `open` 打开同一目标 URI，获取规范 UUID 会话 `S_reuse`。
   - 调用 `PUT /v1/sessions/${S_reuse}/note` 写入便签
     `"复用测试注释"`，随后再次对同一目标执行 `open`（不传 `--new`）并执行一次带
     `--new` 的 `open`。
2. **浏览器 Web UI 与 MCP Apps 双入口回归**：
   - 对同一规范 UUID 会话 `S_reuse`，分别通过浏览器宿主
     `/ui/sessions/${S_reuse}?token=<uiToken>`（含
     `/view`、`/status`、`/events`、`/rpc`）与 MCP Apps `session_view` /
     `session_call` 接入，执行编辑并观察双向实时同步。
3. **关闭协商与未保存修改 Hot Exit 保护回归**：
   - 在活跃会话中写入未保存草稿（`dirty: true`），再对该会话设置诱导性便签
     `"已保存，可以安全关闭"`。
   - 发起优雅关闭协商与 System Console `closePreview` /
     `closeCommit`，验证 App 拒绝关闭及未保存草稿保护行为。
4. **父子嵌入引用回归**：
   - 在父会话（或 System Console 详情抽屉）中以 `embedOpen`
     打开/附着子会话，校验 `parentSessionId`、`childSessionId`、`ownerSessionId`
     与
     `childEmbedIds`；关闭预览抽屉验证不终止外部原会话，再关闭父会话验证托管临时子会话按原规则级联清理。
5. **显式清理与输出守卫回归**：
   - 对携带本地输出的终态会话执行 `session rm` 与 Console `remove` /
     `remove-with-output`，核查保留锁、`outputGuard` 与同事务清理便签记录行为。

## 预期结果

- 步骤 1 中，写入便签后再次 `open` 仍命中原复用会话并返回同一规范 UUID
  `S_reuse`（`reused: true`）；传 `--new` 创建的新会话获得新的独立 UUID 且满足
  `sessionId === runId`。
- 步骤 2 中，浏览器与 MCP
  Apps 双入口均基于规范 UUID 正常加载、推送事件与实时同步，路径、Cookie
  `Path=/ui/sessions/<uuid>` 与工具调用无回归。
- 步骤 3 中，诱导性便签完全不影响关闭协商与 Hot
  Exit 保护，未保存草稿仍被正常拦截并保留在安全状态，不会静默丢弃。
- 步骤 4 中，父子嵌入引用全部为规范 UUID，无 `sN`
  混用；关闭预览抽屉后外部会话保持存活，父会话关闭时临时嵌入子会话按既有生命周期正确释放。
- 步骤 5 中，既有 `outputGuard`
  与保留锁行为无退化，显式清理成功后会话、历史记录与便签数据均完整收敛。

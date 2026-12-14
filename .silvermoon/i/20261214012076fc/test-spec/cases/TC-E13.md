# TC-E13：直接自嵌套、Console 自递归、间接环路、最大深度与复合会话子树高度拦截

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（权限隔离、环路与嵌套深度防护）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`

## 前置条件

1. 已启动隔离测试 Daemon，默认配置 `maxEmbedDepth: 1`。
2. 准备会话与目标夹具：
   - `console1` 与 `console2`：两个运行中的 `builtin://console`
     会话（`embedDepth === 0`）。
   - `appA`（具 `"session.embed"` 能力的深度 0 容器会话）与 `appB`（具
     `"session.embed"` 能力的运行中 MCP App 会话）。
   - `targetC`：普通可嵌入 MCP App Bundle。

## 测试步骤

1. **直接自嵌套**：`console1` 调用
   `openEmbed(console1.id, { kind: "session", sessionId: console1.id })`。
2. **Console 自递归（Attach 与 Target 双路径）**：
   - `console1` 调用
     `openEmbed(console1.id, { kind: "session", sessionId: console2.id })`；
   - `console1` 调用
     `openEmbed(console1.id, { kind: "target", target: "builtin://console" })`（或传
     `appCid: "builtin://console"`）。
3. **默认最大深度 `maxEmbedDepth = 1` 阻断**：`console1` 嵌入 `appB`（`appB`
   有效 `embedDepth` 升至 `1`），随后由 `appB` 尝试嵌入 `targetC`。
4. **间接环路（祖先检测）**：使用自定义配置 `maxEmbedDepth: 3`
   启动测试实例，构建链
   `appA(depth=0) -> appB(depth=1) -> appC(depth=2)`，然后由 `appC`
   尝试 Attach 到其祖先 `appA`（或 `appB`）。
5. **复合会话子树高度拦截**：在默认 `maxEmbedDepth = 1` 下，先让 `appA(depth=0)`
   嵌入
   `targetC`（`appA.childEmbedIds.size === 1`，`subtreeHeight(appA) === 1`），再由
   `console1(depth=0)` 尝试 Attach 到已有子嵌入的 `appA`。
6. 卸载 `console1` 对 `appB` 的全部父嵌入，验证 `appB` 有效深度回落至 `0`
   后恢复可嵌入能力。

## 预期结果

1. 步骤 1 返回 `EMBED_CYCLE_DETECTED`。
2. 步骤 2 的 Attach 另一 Console 与按目标 Spawn 新 Console 均返回
   `EMBED_SELF_APP_FORBIDDEN`，不启动新 Console 进程。
3. 步骤 3 中 `appB` 因
   `effectiveEmbedDepth(appB) === 1 >= maxEmbedDepth(1)`，被拒绝并返回
   `EMBED_MAX_DEPTH_EXCEEDED`。
4. 步骤 4 反向祖先遍历命中环路，返回 `EMBED_CYCLE_DETECTED`。
5. 步骤 5 校验
   `parent.embedDepth(0) + 1 + subtreeHeight(appA)(1) = 2 > maxEmbedDepth(1)`，拒绝并返回
   `EMBED_MAX_DEPTH_EXCEEDED`。
6. 步骤 6 卸载全部父嵌入后，`effectiveEmbedDepth(appB)` 自动回落至
   `0`，允许再次作为根容器嵌入 `targetC`。

# 补充设计

> 本文件聚焦回答 `research-scope/Spec.md` 中未勾选 `[ ]`
> 的补充调研问题，与同目录的
> [Spec.md](./Spec.md) 配套使用。

## 其他补充问题（调研结果）

### 补充问题 1：反引号序列的纯浏览器零依赖 CommonMark 代码围栏动态转义

#### 调研结论

依据 CommonMark 规范，fenced code block
的结束围栏须为至少与开始围栏等长的同字符反引号序列。为保证
`JSON.stringify(structuredContent, null, 2)`
内包含任意反引号（如字符串值内嵌套 Markdown 代码块 ` ``` `
）时不会提前截断代码块，需按内容中**最长连续反引号长度**动态选择围栏长度：

```text
fenceLength = Math.max(3, maxConsecutiveBackticks + 1)
```

#### 纯浏览器零依赖实现方案

在 `packages/mcp-apps-sdk/src/view.ts` 内新增两个纯函数（不引入任何
`node:*` 或第三方库）：

```ts
function computeBacktickFence(text: string): string {
  let maxRun = 0;
  let currentRun = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 96) {
      currentRun += 1;
      if (currentRun > maxRun) {
        maxRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function formatJsonCodeBlock(jsonText: string): string {
  const fence = computeBacktickFence(jsonText);
  return `${fence}json\n${jsonText}\n${fence}`;
}
```

- **复杂度与安全性**：单趟 `O(n)` 线性扫描，无正则回溯风险，无额外数组分配。
- **围栏范围**：仅需对围栏内部的 `jsonText` 扫描；`content`
  位于 JSON 围栏外部并以 `\n\n`
  分隔，其自身合法闭合的反引号不会干扰后续独立代码块。
- **边界验证**：
  - `jsonText` 含 0/1/2 个连续反引号 → 围栏为 3 个反引号（` ```json `）。
  - `jsonText`
    含 3 个连续反引号（` ``` `）→ 围栏升级为 4 个反引号（` ````json `）。
  - `jsonText`
    含 4 个连续反引号（` ```` `）→ 围栏升级为 5 个反引号（` `````json `）。
- **零依赖校验**：继续完全满足 `packages/mcp-apps-sdk/test/view.test.ts` 中对
  `src/view.ts` 编译产物零 `node:*` / `@ipab/*` / `@modelcontextprotocol/*` /
  `zod` 运行时导入的断言。

---

### 补充问题 2：单气泡折叠后 `lastSentContextKey` 去重、防抖、合并与清空交互分析

#### 调研结论

折叠逻辑完全收敛在 `normalizeModelContext` 内部，现有
`sendModelContextNow`、`scheduleModelContext`、`updateModelContext`
的状态机语义保持稳定且行为更一致：

1. **去重键计算**：
   - 非空载荷：`key = JSON.stringify(payload)`（其中
     `payload = { content: [{ type: "text", text }] }`），天然基于最终规范化的
     wire payload。
   - 空载荷：`key = null`。
   - **语义等价自动去重**：若两次输入结构略有差异但折叠后产出完全相同的最终
     `text`（例如
     `{ content: [{ type: "text", text: "A" }, { type: "text", text: "" }, { type: "text", text: "B" }] }`
     与 `{ content: [{ type: "text", text: "A\n\nB" }] }`），`key`
     相同，连续调用会被 `scheduleModelContext` 正确去重。
2. **清空交互不受影响**：
   - `null`、`{}`、`{ content: [] }` 及全空串 `content` 均产出 `key: null`。
   - `scheduleModelContext` 的去重条件为
     `key !== null && key === lastSentContextKey && !pendingContext`，因此清空请求**不会被去重跳过**；发送完成后
     `lastSentContextKey` 重置为
     `null`，后续再次上报之前的非空上下文仍可正常发送。
3. **防抖合并与立即刷新（flush）**：
   - 防抖窗口内连续调用仍取消旧定时器、合并 `waiters`，到期仅发送最后一次
     `params` 的折叠结果。
   - 若防抖队列 `pendingContext` 尚未触发，此时切回与 `lastSentContextKey`
     相同的值（`A -> B(pending) -> A`），因 `!pendingContext` 为
     `false`，不会被误跳过，而是以最新值覆盖待发任务。
   - `updateModelContext(params)`（无 `debounceMs`）仍立即取消 `pendingContext`
     并刷新发送，同时将挂起的 `waiters` 绑定到本次请求的完成/失败结果；传入
     `debounceMs` 时继续委托给 `scheduleModelContext`。
4. **实现细节优化**：
   - 当前 `scheduleModelContext` 在入队前调用一次
     `normalizeModelContext(params)`
     获取 `key`，定时器到期后 `sendModelContextNow(params)`
     会再次调用。实现时可将
     `sendModelContextNow` 拆分为接受已规范化结果的内部 helper（或在入队时缓存
     `normalized`），避免同一 `params` 被重复 `JSON.stringify`
     两次，同时保证不可序列化对象在调用点即抛出一致错误。

---

### 补充问题 3：仓内调用方、透传层、Daemon 转发层与现有测试的耦合核查

对仓库内所有涉及 `ui/update-model-context`、`scheduleModelContext`、
`updateModelContext` 的代码与测试完成逐项核查，结论如下：

| 层级 / 文件                                                                    | 现状核查                                                                                                                                       | 是否受影响 / 处理方式                                                                                                           |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `packages/open-sdk/src/mcp-apps/view.ts`（`./viewer/view`、`./editor/view`）   | `editorRuntime.scheduleModelContext` 与 `viewerRuntime.scheduleModelContext` 均直接透传至 `client.scheduleModelContext`，不解析或改写 `params` | **零耦合，自动生效**；建议在 `packages/open-sdk/test/viewer-view.test.ts` 补充 `content` + `structuredContent` 折叠透传回归测试 |
| `bundles/swarm-explorer/src/web/focus-context.ts` & `test/mcp-view.test.tsx`   | 传入 `content` + `structuredContent`；单测 mock `connectMcpAppView`，仅断言传入 SDK 的入参，不断言 wire payload                                | **零耦合，无需改动**                                                                                                            |
| `bundles/testcase-viewer/src/web/mcp-view.tsx` & `test/mcp-view.test.tsx`      | 仅传单条 `content` 文本；单测断言 `last.params.content[0].text`                                                                                | **零耦合，无需改动**                                                                                                            |
| `bundles/system-console`、`bundles/template-viewer` 单测                       | 仅 mock `scheduleModelContext`                                                                                                                 | **零耦合，无需改动**                                                                                                            |
| `templates/mcp-app/project/src/web/main.ts`                                    | 同时传入 `content` 与 `structuredContent`                                                                                                      | **零耦合，无需改动**（自动消除多余 `UI Data` 气泡）                                                                             |
| `packages/mcp-apps-sdk/src/embedded-session-host.ts`                           | 将 `ui/update-model-context` 加入 `FORWARDED_RPC_METHODS` 原样转发                                                                             | **零耦合，无需改动**                                                                                                            |
| `apps/cli/src/daemon-mcp-shell.ts`（TS 控制器 + 内联薄壳脚本）                 | 检查 `updateModelContext` 宿主能力后原样透传 `params`（所有 `structuredContent` 读取均属 `tools/call` / `resources/read` 响应）                | **零耦合，无需改动**                                                                                                            |
| `apps/cli/src/daemon-browser-host.ts` & `apps/cli/src/daemon-embed-session.ts` | 原样透传并缓存 `cachedModelContext.set(sessionId, rpcParams)`，回复 `{}`，无字段假设                                                           | **零耦合，无需改动**                                                                                                            |
| `apps/cli/test/daemon-*.test.ts`                                               | 直接构造 raw JSON-RPC 消息测试转发层，不经过 `connectMcpAppView`                                                                               | **零耦合，无需改动**                                                                                                            |
| **`packages/mcp-apps-sdk/test/view.test.ts`**                                  | 第 415 行附近断言 `scheduleModelContext({ structuredContent: { step: 2 } })` 的 wire `params` 等于 `{ structuredContent: { step: 2 } }`        | **需更新**：改为断言单条 fenced `json` `text` 块且不含 `structuredContent`，并补齐全部边界与动态围栏用例                        |
| **`packages/mcp-apps-sdk/README.md`**                                          | 现有示例仅展示传入 `content`                                                                                                                   | **需更新**：补充说明 `content` + `structuredContent` 自动单气泡 Markdown 折叠行为及省略 wire `structuredContent` 的规范         |

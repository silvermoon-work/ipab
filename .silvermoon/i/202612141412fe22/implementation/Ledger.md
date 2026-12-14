# 实现记录（Ledger）

> 本文件记录 Idea `202612141412fe22`（`mcp-model-context-markdown-collapse`）在
> `implementation` 阶段的代码交付、测试用例变更与本地验证结果。

## 实现内容（做了哪些东西）

- **提交 commit**：`ed392060f3d8c99aaaeb3251df49a42627449339`（`feat(mcp-apps-sdk): collapse model context into single-bubble Markdown`）
- **变更文件清单（4 个文件，+646 / -31）**：
  1. `packages/mcp-apps-sdk/src/view.ts`
     - 新增 `computeBacktickFence`、`formatJsonCodeBlock` 与
       `NormalizedModelContext` 内部辅助逻辑，保持纯浏览器零运行时依赖。
     - 重构 `normalizeModelContext`：将 `content` 与 `structuredContent`
       统一折叠为单条 `{ type: "text", text }` Markdown 块，并在
       `ui/update-model-context` wire 载荷中省略 `structuredContent`。
     - 过滤严格空字符串（`item.text.length === 0`）的文本项，非空文本项原样保留（不执行
       `trim()`、不添加 `# ` 标题前缀），并以 `"\n\n"` 拼接。
     - `structuredContent !== undefined` 时使用
       `JSON.stringify(structuredContent, null, 2)` 格式化，并用长度为
       `Math.max(3, maxBacktickRun + 1)` 的 CommonMark `json`
       围栏代码块包裹；若同时存在非空文本与 `structuredContent`，两者以
       `"\n\n"` 分隔。
     - 清空变体（`null`、`{}`、`{ content: [] }` 或仅含空字符串文本项且无
       `structuredContent`）统一归一化为 `{ content: [] }` 且 `key: null`
       （不触发去重抑制）。
     - 在 `scheduleModelContext` 与 `updateModelContext`
       入口提前同步执行规范化与异常捕获：不可序列化输入（如循环引用或
       `BigInt`）直接拒绝 Promise，不发送 RPC、不破坏 `pendingContext` 或
       `lastSentContextKey`；并改为 `sendNormalizedModelContextNow`
       避免防抖回调时二次序列化。
  2. `packages/mcp-apps-sdk/README.md`
     - 更新浏览器视图上下文上报示例，新增
       `Model Context Single-Bubble Markdown Collapse` 章节说明单气泡 Markdown
       折叠与清空规则。
  3. `packages/mcp-apps-sdk/test/view.test.ts`
     - 适配既有 `scheduleModelContext` 单测断言至折叠后的单条 Markdown
       载荷，强化 `TC-11` 纯浏览器零依赖（含动态 `import()`）检查，并新增
       `Model context single-bubble Markdown collapse` 测试套件覆盖
       `TC-01`..`TC-10`。
  4. `packages/open-sdk/test/viewer-view.test.ts`
     - 新增 `TC-12` 测试，验证 `@ipab/open-sdk` 的 Viewer 与 Editor
       视图运行时对单气泡折叠模型上下文的透传一致性。

## 测试用例变更记录

- **新增**：
  - `packages/mcp-apps-sdk/test/view.test.ts`（`Model context single-bubble Markdown collapse`
    套件）：
    - `TC-01`:
      `collapses simultaneous content and structuredContent into a single Markdown text block without wire structuredContent`
    - `TC-02`:
      `preserves single and multiline content verbatim without trimming or heading prefixes`
    - `TC-03`:
      `filters strictly empty text items and joins remaining items with double newlines`
    - `TC-04`:
      `formats structuredContent-only, empty object, empty text + structuredContent, and all-undefined properties`
    - `TC-05`:
      `sends { content: [] } for all clear payload variants without structuredContent`
    - `TC-06`:
      `rejects with TypeError on unserializable structuredContent without sending RPC or corrupting state`
    - `TC-07`:
      `dynamically expands CommonMark backtick fence length to Math.max(3, maxRun + 1)`
    - `TC-08`:
      `deduplicates semantically equivalent collapsed payloads and never suppresses clear payloads`
    - `TC-09`:
      `coalesces debounced updates and does not skip reverting to lastSentContextKey while pending`
    - `TC-10`:
      `immediate updateModelContext flushes pending debounce and debounceMs delegates to scheduleModelContext`
  - `packages/open-sdk/test/viewer-view.test.ts`：
    - `TC-12`:
      `viewer and editor view runtimes consistently pass through single-bubble collapsed model context`
- **修改**：
  - `packages/mcp-apps-sdk/test/view.test.ts`：
    - `emits zero node:* or server SDK runtime imports from src/view.ts (TC-11)`：补充标注
      `(TC-11)` 并扩展正则以同时检测静态 `from` 与动态 `import()`。
    - 既有防抖与去重测试中的 `ui/update-model-context` 载荷断言更新为单条 fenced
      `json` 文本块且不含 wire `structuredContent`。
- **删除**：无。
- **提交 commit**：`ed392060f3d8c99aaaeb3251df49a42627449339`

## 验证记录（验了哪些东西）

以下检查均在包含 commit `ed392060f3d8c99aaaeb3251df49a42627449339`
的工作区实际执行并全部通过：

1. **核心包构建与单测**：
   - 命令：`pnpm --filter @ipab/mcp-apps-sdk build && pnpm --filter @ipab/mcp-apps-sdk test`
   - 结果：通过（`6 test files, 66 tests passed`，exit code `0`）。
2. **核心包覆盖率与包结构检查**：
   - 命令：`pnpm --filter @ipab/mcp-apps-sdk build && pnpm --filter @ipab/mcp-apps-sdk lint-package && pnpm --filter @ipab/mcp-apps-sdk test-coverage`
   - 结果：`publint --strict`（v0.3.25）输出 `All good!`；测试 `6 passed (6)` /
     `66 passed (66)`；覆盖率汇总
     `Statements 96.55%`、`Branches 90%`、`Functions 99.07%`、`Lines 97.66%`（其中
     `src/view.ts` 为 `97.86% / 92.25% / 100% / 98.63%`），exit code `0`。
3. **下游视图运行时构建与单测**：
   - 命令：`pnpm --filter @ipab/open-sdk build && pnpm --filter @ipab/open-sdk test`
   - 结果：通过（`13 test files, 107 tests passed`，exit code `0`）。
4. **仓库全量门禁**：
   - 命令：`pnpm check`
   - 结果：`format-check`、`build`、`lint`、`typecheck`、`test-ci`
     全量通过（exit code `0`）。

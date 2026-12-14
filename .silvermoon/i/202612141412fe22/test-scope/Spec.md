# 测试范围：MCP Model Context 单气泡 Markdown 折叠

> **Idea ID**：`202612141412fe22`（`mcp-model-context-markdown-collapse`）
>
> **验收基准**：[需求规格](../requirements/Spec.md)、[核心设计](../technical-spec/Spec.md)与[补充设计](../technical-spec/Supplemental.md)。

## 实现测试（自动化）

- **`@ipab/mcp-apps-sdk/view`
  模型上下文折叠与规范化（`packages/mcp-apps-sdk`）**
  - **常规与组合输入折叠**
    - `simultaneous-content-and-structured-content`：同时传入 `content` 与
      `structuredContent` 时，输出单条 `text` 内容块且省略 wire
      `structuredContent`，首行保留原摘要纯文本（无 `# ` 前缀）并以 `\n\n`
      连接 fenced `json` 代码块。
    - `content-only-single-and-multiline`：仅传入单条文本块（含单行、多行及有意空白）时，原样输出单条
      `text` 内容块，不做 `trim()` 且不添加标题前缀。
    - `content-only-multiple-and-mixed-empty`：传入多条文本块（含混入空字符串项）时，过滤严格空串并按原序以
      `\n\n` 合并为单条 `text` 内容块。
    - `structured-content-only-and-empty-object`：仅传入
      `structuredContent`（含非空对象、空对象 `{}` 及搭配空串
      `content`）时，输出无前导空行的单条 fenced `json` `text` 块，空对象 `{}`
      不被视为清空。
  - **清空语义与异常边界**
    - `clear-payload-variants`：传入 `null`、`{}`、`{ content: [] }` 或全空串
      `content`（且无 `structuredContent`）时，统一发送清空载荷
      `{ content: [] }`。
    - `unserializable-structured-content-error`：传入不可序列化对象（如循环引用或
      `BigInt`）时，不静默吞没异常，沿返回 `Promise` 向上游抛出 `TypeError`。
  - **CommonMark 反引号围栏动态转义**
    - `dynamic-backtick-fence-length`：当 `structuredContent`
      序列化文本含 0–2 个、3 个或 4 个及以上连续反引号时，分别使用 3 个、4 个或
      `maxRun + 1` 个反引号围栏，确保嵌套代码块不被截断。
  - **去重、防抖合并与立即刷新状态机**
    - `semantic-deduplication-and-clear-reset`：连续上报折叠结果相同的不同输入结构时跳过重复 RPC；清空载荷不被去重跳过，且清空后再次上报先前非空上下文可正常发送。
    - `debounce-coalescing-and-revert-to-last-sent`：防抖窗口内连续更新合并为最后一次折叠结果，且队列存在待发任务时切回与
      `lastSentContextKey` 相同的值不会被误跳过。
    - `immediate-update-flush-and-debounce-delegation`：无 `debounceMs` 的
      `updateModelContext` 立即取消待发防抖任务并刷新发送折叠载荷，传入
      `debounceMs` 时正确委托给防抖调度。
  - **纯浏览器零依赖约束**
    - `view-browser-zero-runtime-deps`：校验 `packages/mcp-apps-sdk/src/view.ts`
      编译产物保持零 `node:*` 及外部服务端运行时依赖导入。
- **`@ipab/open-sdk` 视图运行时透传（`packages/open-sdk`）**
  - **Viewer 与 Editor 视图上下文透传一致性**
    - `open-sdk-view-runtime-passthrough`：经 `@ipab/open-sdk/viewer/view` 与
      `@ipab/open-sdk/editor/view` 上报 `content` 与 `structuredContent`
      时，底层 `ui/update-model-context` 请求一致输出折叠后的单条 `text`
      块且不含 wire `structuredContent`。

## 部署测试（端到端／手工）

- **VS Code MCP Apps 宿主单气泡实机验收**
  - **多字段上下文上报与清空闭环**
    - `vscode-host-single-bubble-display`：在 VS Code MCP
      Apps 宿主中打开同时上报 `content` 与 `structuredContent` 的 MCP
      App，确认仅展示单条按首行纯文本截断的附件气泡且不再出现多余的 `UI Data`
      气泡，上下文完整包含 fenced `json` 结构化数据。
    - `vscode-host-context-clear-and-update`：在宿主中切换视图焦点与清空上下文，确认单气泡内容随状态更新且清空后附件气泡正确移除。

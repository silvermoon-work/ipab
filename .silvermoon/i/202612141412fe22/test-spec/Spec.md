# 测试规格：MCP Model Context 单气泡 Markdown 折叠

> **Idea ID**：`202612141412fe22`（`mcp-model-context-markdown-collapse`）
>
> **验收基准**：[测试范围](../test-scope/Spec.md)、[核心设计](../technical-spec/Spec.md)与[补充设计](../technical-spec/Supplemental.md)。

## 公共测试环境与前置条件

- **实现测试**：在仓库工作区使用 Vitest 运行
  `packages/mcp-apps-sdk/test/view.test.ts` 与
  `packages/open-sdk/test/viewer-view.test.ts`，通过模拟 `postMessage` 宿主连接
  `connectMcpAppView`（或 `@ipab/open-sdk`
  的 Viewer/Editor 视图运行时），捕获并断言发往宿主的 `ui/update-model-context`
  JSON-RPC 请求。
- **部署测试**：具备支持 MCP Apps `updateModelContext` 能力的 VS
  Code 宿主环境，加载包含多字段模型上下文上报的 MCP App（如 `swarm-explorer` 或
  `templates/mcp-app` 示例）。

## 测试用例索引

| 编号  | 用例标识                                         | 所属分组                                                                | 测试类型 | 用例文档                     |
| ----- | ------------------------------------------------ | ----------------------------------------------------------------------- | -------- | ---------------------------- |
| TC-01 | `simultaneous-content-and-structured-content`    | `@ipab/mcp-apps-sdk/view` / 常规与组合输入折叠                          | 实现测试 | [TC-01.md](./cases/TC-01.md) |
| TC-02 | `content-only-single-and-multiline`              | `@ipab/mcp-apps-sdk/view` / 常规与组合输入折叠                          | 实现测试 | [TC-02.md](./cases/TC-02.md) |
| TC-03 | `content-only-multiple-and-mixed-empty`          | `@ipab/mcp-apps-sdk/view` / 常规与组合输入折叠                          | 实现测试 | [TC-03.md](./cases/TC-03.md) |
| TC-04 | `structured-content-only-and-empty-object`       | `@ipab/mcp-apps-sdk/view` / 常规与组合输入折叠                          | 实现测试 | [TC-04.md](./cases/TC-04.md) |
| TC-05 | `clear-payload-variants`                         | `@ipab/mcp-apps-sdk/view` / 清空语义与异常边界                          | 实现测试 | [TC-05.md](./cases/TC-05.md) |
| TC-06 | `unserializable-structured-content-error`        | `@ipab/mcp-apps-sdk/view` / 清空语义与异常边界                          | 实现测试 | [TC-06.md](./cases/TC-06.md) |
| TC-07 | `dynamic-backtick-fence-length`                  | `@ipab/mcp-apps-sdk/view` / CommonMark 反引号围栏动态转义               | 实现测试 | [TC-07.md](./cases/TC-07.md) |
| TC-08 | `semantic-deduplication-and-clear-reset`         | `@ipab/mcp-apps-sdk/view` / 去重、防抖合并与立即刷新状态机              | 实现测试 | [TC-08.md](./cases/TC-08.md) |
| TC-09 | `debounce-coalescing-and-revert-to-last-sent`    | `@ipab/mcp-apps-sdk/view` / 去重、防抖合并与立即刷新状态机              | 实现测试 | [TC-09.md](./cases/TC-09.md) |
| TC-10 | `immediate-update-flush-and-debounce-delegation` | `@ipab/mcp-apps-sdk/view` / 去重、防抖合并与立即刷新状态机              | 实现测试 | [TC-10.md](./cases/TC-10.md) |
| TC-11 | `view-browser-zero-runtime-deps`                 | `@ipab/mcp-apps-sdk/view` / 纯浏览器零依赖约束                          | 实现测试 | [TC-11.md](./cases/TC-11.md) |
| TC-12 | `open-sdk-view-runtime-passthrough`              | `@ipab/open-sdk` 视图运行时透传 / Viewer 与 Editor 视图上下文透传一致性 | 实现测试 | [TC-12.md](./cases/TC-12.md) |
| TC-13 | `vscode-host-single-bubble-display`              | VS Code MCP Apps 宿主单气泡实机验收 / 多字段上下文上报与清空闭环        | 部署测试 | [TC-13.md](./cases/TC-13.md) |
| TC-14 | `vscode-host-context-clear-and-update`           | VS Code MCP Apps 宿主单气泡实机验收 / 多字段上下文上报与清空闭环        | 部署测试 | [TC-14.md](./cases/TC-14.md) |

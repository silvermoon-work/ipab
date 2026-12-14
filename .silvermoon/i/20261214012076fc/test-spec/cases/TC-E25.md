# TC-E25：既有单文件 EmbeddedView @deprecated 标注及零回归与 web-app-sdk 零回归

> 所属模块：MCP Apps
> SDK 嵌入式宿主桥接（控制参数投影、尺寸防震荡与局部故障隔离）
> 建议测试落点：`packages/mcp-apps-sdk/test/embedded-view*.test.ts`、`packages/web-app-sdk/test/*.test.ts`

## 前置条件

1. 仓库依赖已就绪，`packages/mcp-apps-sdk` 与 `packages/web-app-sdk`
   已包含本次变更。

## 测试步骤

1. 静态检查 `packages/mcp-apps-sdk/src/embedded-view.ts` 与
   `packages/mcp-apps-sdk/src/embedded-view-host.ts`
   的公共导出声明，验证均带有 JSDoc `@deprecated`
   标注并说明迁移方向（引导新调用方使用基于 HTTP(S) URL 的 Embedded App
   Session）。
2. 检查 `packages/mcp-apps-sdk/src/view.ts` 导出清单，确认原有单文件
   `EmbeddedView` 导出与新导出的 Embedded App
   Session 符号（`createEmbeddedSessionHostBridge`、`resolveEmbedControlParams`、全部规范类型）共存无命名冲突。
3. 运行 `packages/mcp-apps-sdk` 既有 `embedded-view` 全部测试套件。
4. 运行 `packages/web-app-sdk` 全部测试套件并确认其源码无破坏性变更。

## 预期结果

1. `embedded-view.ts` 与 `embedded-view-host.ts` 的旧式单文件 `srcdoc`
   公共符号均明确包含 JSDoc `@deprecated` 注释。
2. `packages/mcp-apps-sdk` 原有 `embedded-view`
   运行时协议（`ipab.embedded-view/v1`）、静态 CSP 与测试 100% 通过，零回归。
3. `packages/web-app-sdk`（`ipab:connect` + `MessageChannel` +
   `ipab:port`）全部测试 100% 通过，零回归。

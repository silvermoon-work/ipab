# 实现记录（Ledger）

> 本文件记录
> `2026121202149c3f`（`mcp-apps-esm-viewer`）的实际实现交付物、测试用例变更与真实本地验证结果。

## 实现内容（做了哪些东西）

- **核心实现提交**：`e9630fbf9c2d036c11d7d82c898e4e94f6261251`（`feat(mcp-apps): add sandboxed embedded view support across SDKs, CLI host, and demo`）
- **交付文件清单**：
  - `@ipab/mcp-apps-sdk`
    - 新增 `packages/mcp-apps-sdk/src/embedded-view.ts`：定义
      `ipab.embedded-view/v1` 协议契约、session 级白名单
      `createEmbeddedViewRegistry()`、app-only 工具
      `createEmbeddedViewTool()`（含路径遍历/CID 白名单校验、安全限额与 mid-flight
      revocation 复检）及 viewer 侧运行时辅助。
    - 新增 `packages/mcp-apps-sdk/src/embedded-view-host.ts`：实现 Host 侧沙箱
      `srcdoc` 渲染器、`html` / `module`
      双模式支持、prolog-anchored 子 CSP 注入、zero-reload 热更新与 `mountSeq`
      竞态防抖、缓存与 `contentWindow` 空值防护。
    - 修改
      `packages/mcp-apps-sdk/src/index.ts`、`packages/mcp-apps-sdk/src/view.ts`：导出嵌入式视图公开 API 与视图桥接集成。
  - `@ipab/open-sdk`
    - 修改
      `packages/open-sdk/src/mcp-apps/index.ts`、`packages/open-sdk/src/mcp-apps/view.ts`：对齐并透传嵌入式视图 API（Server 侧与 View 侧封装）。
  - `apps/cli`（Daemon Browser Host & MCP Shell）
    - 修改
      `apps/cli/src/daemon-browser-host.ts`、`apps/cli/src/daemon-mcp-shell.ts`：声明
      `embeddedViews` Host 能力、安全桥接子 iframe 消息并落实沙箱 CSP 边界。
  - 可运行 Showcase Demo 与迁移指南
    - 新增 `examples/embedded-view-demo/run-demo.mjs`：自包含零端口 IPAB MCP
      App 演示脚本（使用 `esbuild` 打包前端，覆盖 Level 0 HTML、Level 1
      ESM、Level 2 故障隔离、缓存/快速切换压测及安全自检）。
    - 新增
      `examples/embedded-view-demo/README.md`：Demo 运行说明、6 步用户验收操作指南与
      `bundles/craft-app` 迁移指南。
- **提交前代码评审修复**：
  - 子文档 CSP 注入改为 prolog-anchored（`<!DOCTYPE>` /
    HTML 注释序言之后注入，避免破坏文档结构）；
  - `createEmbeddedViewTool()` 异步读取完成后增加 mid-flight revocation 复检；
  - Host 消息转发增加 `iframe.contentWindow` 空值防护；
  - Demo 前端入口改为 `esbuild` 打包确保浏览器端零外部依赖直接运行。

## 测试用例变更记录

- **新增**：
  - `packages/mcp-apps-sdk/test/embedded-view.test.ts`
  - `packages/open-sdk/test/embedded-view.test.ts`
- **修改**：
  - `apps/cli/test/daemon-browser-host.test.ts`
  - `apps/cli/test/daemon-mcp-shell.test.ts`
- **删除**：无
- **提交 commit**：`e9630fbf9c2d036c11d7d82c898e4e94f6261251`

## 验证记录（验了哪些东西）

1. **仓库根门禁（`pnpm check`）**：退出码 `0`
   - `format-check`：通过
   - `build`：19/19 通过
   - `lint-package`：通过
   - `typecheck`：通过
   - `lint`：通过（0 warnings）
   - `test-ci`：38/38 通过
2. **包级覆盖率验证**：
   - `@ipab/mcp-apps-sdk`（`test-coverage`）：5 个测试文件 / 34 个测试全部通过 —
     Statements `97.56%`、Branches `90.33%`、Functions `98.54%`、Lines
     `98.83%`。
   - `@ipab/open-sdk`（`test-coverage`）：10 个测试文件 / 71 个测试全部通过 —
     Statements `97.16%`、Branches `90.67%`、Functions `96.55%`、Lines
     `97.89%`。
3. **CLI 定向测试**：
   - `daemon-browser-host`、`daemon-mcp-shell`、`daemon-mcp-apps-phase2`：49/49 全部通过。
4. **真实无头 Google Chrome CDP 端到端验证**：
   - 针对真实运行中的 `examples/embedded-view-demo/run-demo.mjs`
     执行 6/6 场景全部通过，控制台 `0` 错误：
     - **Level 0（`mode: "html"`）**：沙箱与 CSP 自检拦截
       `window.parent.document`（`SecurityError`）及外网
       `fetch`（`connect-src 'none'`），样式未泄漏至宿主。
     - **Level 1（`mode: "module"`）**：原生 `<script type="module">`
       与 top-level `await`
       正常启动；切换 Content/Sample 触发零重载热更新（`renderCount 1 -> 2`，`frameId`
       与 `bootTimestamp` 保持一致）。
     - **Level 2（故障隔离与恢复）**：top-level `await`
       异常被隔离展示，宿主侧边栏保持可响应，切回 Level 0/Level
       1 命中缓存（`cache: HIT`）并顺利恢复。
     - **安全自检**：未授权 CID（已导入本地 Store 但未加入白名单）返回
       `DENIED`；路径遍历（`../secret.txt`、`%2e%2e%2fsecret.txt`）均返回
       `DENIED`。

# 补充设计：US-02 方便地切换 Swarm

> **Idea ID**：`202612131022a7d7`
>
> **配套核心设计**：[Spec.md](./Spec.md)

## 其他补充问题（调研结果）

### 补充问题 1：CSS 主题、窄屏响应式与无障碍样式适配

经查 `bundles/system-console/src/web/style.css`：

- 样式已内置完整明/暗主题变量（`:root`、`@media (prefers-color-scheme: dark)` 与
  `:root[data-theme="dark"]`）以及 `prefers-reduced-motion: reduce`
  规则，且全局焦点环使用
  `button:focus-visible, a:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }`。
- **新增样式规范**：
  1. 将 `select:focus-visible`
     加入全局焦点环规则，确保键盘切换到 Swarm 选择器时有清晰可见的聚焦外框。
  2. 新增
     `.swarm-bar`、`.swarm-select`、`.swarm-scope-badge`、`.global-scope-badge`、`.notice-banner`（警告/信息态使用
     `--warn-bg` / `--warn` 或 `--surface-alt` / `--border`，与错误态
     `.alert-banner` 视觉区分）。
  3. 窄屏响应（沿用既有 `@media (max-width: 760px)` 断点）：`.swarm-bar` 使用
     `display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center;`，`.swarm-select`
     设置
     `min-width: 0; max-width: 100%; flex: 1 1 220px;`，确保在窄屏浏览器或 MCP
     Apps 紧凑嵌入式卡片内不产生横向溢出或遮挡操作按钮。
  4. 长 URL、公钥与 CID 统一使用 `.mono` 与 `overflow-wrap: anywhere` /
     `text-overflow: ellipsis`，防止窄屏撑破布局。

### 补充问题 2：现有自动化测试与 Mock Fixture 兼容性

经查相关测试文件：

- `apps/cli/test/system-console.test.ts`：`makeMockHost()` 构造
  `SystemConsolePorts` 并在多处测试
  `overview`、`connections`、`refresh`、`closePreview`、`closeCommit`
  与权限校验。
- `bundles/system-console/test/server.test.ts`：测试
  `createConsoleService`、`startSystemConsole` 与 MCP 工具列表/调用。
- `bundles/system-console/test/console.test.tsx`：`makeFakeClient()` 实现
  `ConsoleClientPort` 并渲染 `<ConsoleApp>`。
- `bundles/system-console/test/mcp-view.test.tsx`：mock `connectMcpAppView` 与
  `callTool`，验证 `McpConsoleRoot` 启动与卸载。

**兼容性与测试增量策略**：

1. **宿主端口向后兼容**：在 `SystemConsolePorts`
   中将默认值读取端口定义为可选字段：
   - `getDefaultSwarmConfig?: () => string | null | undefined`
   - `getLegacyDefaultHubAlias?: () => Promise<string | null>`
     在 `DaemonService`（`apps/cli/src/daemon-api.ts`）中注入真实实现（分别读取
     `this.state.config({ includeSecrets: false })["swarm.default"]` 与
     `readRawDefaultHubSwarmAlias(this.stateDir)`）；在未注入该可选字段的既有单测中，默认按
     `unset` 处理（除非显式测试），无需大改既有测试代码。
2. **刷新参数向后兼容**：`SystemConsoleHost.refresh()` 同时保留
   `targets?: string[]`（alias）与新增 `identityKeys?: string[]`，既有 `refresh`
   测试全部无损通过。
3. **前端客户端与启动测试**：
   - 在 `ConsoleClientPort` 中新增 `swarms()`；同步更新 `console.test.tsx` 的
     `makeFakeClient()` 与 `mcp-view.test.tsx` 的 `callTool` mock（按工具名分发
     `console_overview` 与 `console_swarms`）。
   - `InitialConsoleBootstrap` 新增可选
     `swarms?: SwarmsResponse | null`，保持既有 `sampleBootstrap()`
     无需强制改动。
4. **需补充的针对性自动化用例**：
   - `apps/cli/test/system-console.test.ts`：`swarms` 查询四态（`resolved` /
     `unset` / `invalid` /
     `catalog-error`）、同名与无别名消歧、歧义默认值判定、`refresh({ identityKeys })`
     定向探测、未授权拒绝。
   - `bundles/system-console/test/server.test.ts`：`console_swarms`
     工具注册、参数校验与结构化返回。
   - `bundles/system-console/test/console.test.tsx`：顶层切换栏跨 Tab 呈现、键盘切换、作用域徽章区分、受控 Promise 模拟
     `A → B` 与 `A → B → A`
     竞态隔离（含旧成功/旧报错/旧 loading）、离线/无权限/不支持状态保留目标、登记刷新后「仅改别名」vs「消失/身份变化」对账、不修改 CLI 默认值与不触发关闭操作。

### 补充问题 3：内置 Console Bundle 构建与 CAR 打包验证链路

经查 `bundles/system-console/scripts/ipab-prebuild.mjs`、`scripts/build.mjs` 与
`apps/cli/src/builtin-apps.ts`：

- `bundles/system-console` 通过 `ipab.yaml`（`strategy: ipab-prebuild`）打包：
  1. `esbuild` 将 `src/server/main.ts` 打包为 `app.cjs`；
  2. `esbuild` 将 `src/web/mcp-view.tsx` 打包为浏览器 IIFE 并内联
     `src/web/style.css`，生成单文件 `mcp/console.html`；
  3. `scripts/build.mjs` 调用 `prepareApp` 与
     `apps/cli/dist/main.js bundle assemble` 生成
     `bundles/system-console/dist/app.car`。
- `@ipab/cli` 构建时会通过
  `apps/cli/src/builtin-apps.ts`（`name: "console", directory: "bundles/system-console", reserved: true`）将最新
  `app.car` 打包进
  `apps/cli/dist/builtins/app.system-console.car`，运行时据此计算精确的
  `currentBuiltinConsoleCid`。
- **实施期验证顺序**：
  1. 修改 `apps/cli` 与 `bundles/system-console` 源码及测试；
  2. 执行针对性构建与单测（`pnpm --filter @ipab/cli build`、`pnpm --filter @ipab/system-console build`、定向 Vitest）；
  3. 使用独立临时 `--state-dir` 启动测试实例，验证 Web UI 与 MCP
     Apps 双入口真实 GUI 体验（不触碰用户现有 Sessions）；
  4. 提交前运行项目根 `pnpm check`
     确认类型检查、Lint、格式、构建与全量测试全部通过。

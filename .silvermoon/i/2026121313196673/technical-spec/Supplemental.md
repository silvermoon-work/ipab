# 补充设计：US-01 在选定 Swarm 中找到内容

> **Idea ID**：`2026121313196673`
>
> **配套核心设计**：[Spec.md](./Spec.md)

## 其他补充问题（调研结果）

### 补充问题 1：Web 与受限 MCP Apps 宿主环境中的剪贴板复制与反馈机制

#### 1.1 现状与风险核查

经查 `bundles/swarm-explorer/src/shared/Explorer.tsx`，现有实现仅直接调用
`navigator.clipboard.writeText(value)`。在以下常见场景中该调用会直接拒绝或不可用：

- MCP Apps 宿主将 `console.html` 挂载于带 `sandbox` 且未授予 `clipboard-write`
  Permissions-Policy 的 iframe 内；
- 非安全上下文或失去用户手势上下文（如异步等待之后再触发复制）。

#### 1.2 三级剪贴板复制与诚实反馈策略

在 `bundles/system-console/src/shared/clipboard.ts` 中封装统一的
`copyTextWithFallback(text: string)`，严格遵循 **「绝不假报成功」** 原则：

1. **一级（标准 Clipboard API）**：若
   `typeof navigator !== "undefined" && navigator.clipboard?.writeText`
   存在，在点击事件的同步用户手势链中直接
   `await navigator.clipboard.writeText(text)`；成功返回
   `{ ok: true, method: "clipboard-api" }`。
2. **二级（受限环境降级 `execCommand("copy")`）**：当一级不可用或抛出
   `NotAllowedError` / `SecurityError` 时，在当前文档创建一个不可见但可聚焦的
   `<textarea readOnly>`（`position: fixed; opacity: 0; pointer-events: none`），写入
   `text`、`focus({ preventScroll: true })`、`select()`，执行
   `document.execCommand("copy")` 并立即移除节点；**仅当返回值严格为 `true` 时**
   才返回 `{ ok: true, method: "exec-command" }`。
3. **三级（显式失败提示 + 可手动复制只读框）**：若两级均失败，返回
   `{ ok: false, reason }`：
   - 立即在按钮旁通过 `role="status"` / `aria-live="polite"`
     显示明确失败提示（例如
     **「无法自动写入剪贴板（当前环境受限），请手动复制下方链接」**）；
   - 同时展开一个自动全选的只读文本框
     `<input type="text" readOnly value="ipfs://<CID>" />`，让用户可直接按 `⌘C`
     / `Ctrl+C` 完成交接；
   - 复制成功时展示即时成功反馈（例如「已复制 CID 内容链接」并在 ~2.5s 后恢复常态，不阻塞连续操作）。

---

### 补充问题 2：CAR 离线打包体积、样式隔离与窄屏响应式适配

#### 2.1 离线打包体积控制

经查 `bundles/system-console/scripts/ipab-prebuild.mjs`，前端产物通过
`esbuild`（`bundle: true, minify: true, format: "iife", target: "es2022"`）直接内联进
`resources/mcp/console.html` 并打入 `dist/app.car`：

- **依赖体积预算**：
  - `cmdk@1.1.1`（含 `@radix-ui/react-dialog`）：tree-shake 后约 `12–17 kB`
    min+gzip；
  - `radix-ui@1.8.2`（仅静态具名导入 `DropdownMenu`）：约 `10–14 kB` min+gzip；
  - `lucide-react@1.88.0`（仅按需导入 ~10 个图标）：约 `2–3 kB` min+gzip；
  - 总增量约 `25–35 kB`
    min+gzip，离线 CAR 体积可控，无任何外部字体/CSS/图片请求。
- **构建防膨胀约定**：禁止 `import * as Icons from "lucide-react"`
  或引入未使用的 Radix 组件；实施阶段打包后核查 `console.html` 与 `dist/app.car`
  体积，确保无意外打入开发依赖或双份 React。

#### 2.2 样式隔离与明暗主题复用

经查
`bundles/system-console/src/web/style.css`，现有样式已定义完整的明暗变量体系（`:root`、`@media (prefers-color-scheme: dark)`
与 `:root[data-theme="dark"]`）以及 `prefers-reduced-motion: reduce`：

- **统一复用现有 CSS 变量**：所有新增组件（三段式顶栏、下拉菜单、File
  Explorer、Inspector、Spotlight 浮层）严格使用
  `--bg`、`--surface`、`--surface-alt`、`--border`、`--ink`、`--muted`、`--accent`、`--accent-ink`、`--warn`、`--warn-bg`、`--danger`、`--danger-bg`、`--ok-bg`、`--ok-ink`、`--focus`、`--radius`，不硬编码颜色，保证 Web 与 MCP
  Apps `data-theme="dark" | "light"` 动态切换一致。
- **类名前缀隔离**：新增样式按模块使用语义前缀（`.topbar-*`、`.profile-menu-*`、`.explorer-*`、`.inspector-*`、`.spotlight-*`），避免污染既有
  `Overview` / `Runs` / `Connections` / `Storage` / `Diagnostics`
  表格与弹窗样式；同时将
  `input:focus-visible`、`[role="menuitem"]:focus-visible`、`[cmdk-item][data-selected="true"]`
  纳入统一的 `--focus` 可见焦点样式。
- **长文本防溢出**：深层路径、完整 CID、`ipfs://` 链接与简介统一使用 `.mono` +
  `overflow-wrap: anywhere` / `text-overflow: ellipsis`，防止在窄屏或 MCP
  Apps 紧凑视口下撑破容器。

#### 2.3 窄屏响应式适配（沿用 `760px` 断点）

- **宽屏（`> 760px`）**：
  - 顶栏为三段式 `grid-template-columns: 1fr auto 1fr`；
  - `Files`
    工作区为两栏并排：`grid-template-columns: minmax(0, 1fr) 340px`（左目录列表 + 右
    `FileInspector`）；
  - Spotlight 浮层为两栏：`grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr)`（左匹配列表 + 右实时预览）。
- **窄屏（`<= 760px`）**：
  - 顶栏自动折行：第一行左侧主导航 + 右侧 `Swarm & Profile`
    入口，第二行居中 Spotlight 触发框占满整宽；
  - `Files` 工作区切换为单栏：点击列表项后以详情抽屉/覆盖视图呈现
    `FileInspector`（顶部提供清晰的「← 返回列表」按钮，按 `Esc`
    也可关闭详情回到列表）；
  - Spotlight 浮层切换为单栏列表，每项提供简洁类型/路径/简介与行内「复制链接 / 定位」动作，或点击「预览」在单栏内切换详情视图，不产生横向滚动条。

---

### 补充问题 3：自动化测试、Mock Fixture 兼容性与内置 Bundle 构建验证链路

#### 3.1 既有测试与 Mock Fixture 兼容性策略

经查现有 4 个核心测试文件：

- `apps/cli/test/system-console.test.ts`（`makeMockHost()`）
- `bundles/system-console/test/server.test.ts`（`createConsoleService` /
  `startSystemConsole`）
- `bundles/system-console/test/console.test.tsx`（`makeFakeClient()` /
  `sampleBootstrap()`，含全部 US-02 验收用例）
- `bundles/system-console/test/mcp-view.test.tsx`（`connectMcpAppView` /
  `createMcpConsoleClient`）

**兼容性保障措施**：

1. **宿主端口可选化**：`SystemConsolePorts` 中
   `getProfile?`、`fsLs?`、`fsStat?`、`fsSearch?` 均为可选字段；未注入时
   `profile` 返回 `{ displayName: null }`，`fsLs`/`fsStat`/`fsSearch` 返回结构化
   `CONSOLE_UNAVAILABLE`，既有 `system-console.test.ts` 无需批量重写。
2. **配置与默认 Tab 演进**：`consoleConfigSchema.defaultTab` 扩展为
   `"files" | "overview" | "runs" | "connections" | "storage" | "diagnostics"`；生产
   `console-config.json` 设为 `"files"`，同时 `ConsoleApp`
   完整兼容旧测试 fixture 中传入的
   `defaultTab: "overview"`（既有 US-02 测试断言若以 `overview`
   启动仍可无损运行，并按新三段式顶栏交互调整选择器断言）。
3. **客户端 Mock 同步扩展**：在 `console.test.tsx` 的 `makeFakeClient()` 与
   `mcp-view.test.tsx` 的 `callTool` mock 中补充
   `profile`、`fsLs`、`fsStat`、`fsSearch` 的默认桩实现，使旧用例零回归。

#### 3.2 新增自动化测试分层规划

| 测试文件                                        | 核心覆盖用例                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/test/system-console.test.ts`          | `profile` 正常返回与空名降级为 `null`；`fsLs` 单层按需列举、Bundle 识别与 `title`/`description` 提取、`truncated` 分页上限、缺块条目 `available: false`；`fsStat` 详情与缺块语义；`fsSearch` 全 Swarm 搜索（覆盖 Bundle 名称/简介与 Bundle 内部普通文件路径、`hasMore`/`total` 截断）；非法 `identityKey` / 路径穿越 / 未授权 `ConsoleGrant` 拒绝。                                                                                                                                                                        |
| `bundles/system-console/test/server.test.ts`    | `console_profile`、`console_fs_ls`、`console_fs_stat`、`console_fs_search` 工具注册、strict Zod 参数校验、只读注解与 `structuredContent` 契约。                                                                                                                                                                                                                                                                                                                                                                            |
| `bundles/system-console/test/console.test.tsx`  | 三段式顶栏与「Swarm & Profile」下拉菜单（含未配置名称时降级 `Profile`）；本机全局视图替代主视图切换且切回 `Files` 保留原路径；目录逐层进入、返回上级与面包屑跳转；Bundle 单击选中看详情 vs 双击/按钮进入内部文件；Spotlight 浮层（`⌘K`/`Ctrl+K`、作用域提示、复制 `ipfs://<CID>`、定位到所在目录、`Esc` 无损关闭）；5 类边界态（空目录、搜索无匹配、读取失败+重试、截断提示、记录存在但内容不可用）；受控 Promise 模拟 Swarm 切换与连续搜索/快速翻页竞态隔离；US-02 既有切换语义不退化；剪贴板一级/二级/失败手动复制降级。 |
| `bundles/system-console/test/mcp-view.test.tsx` | `createMcpConsoleClient` 正确转发 `console_profile`、`console_fs_ls`、`console_fs_stat`、`console_fs_search` 参数与 `structuredContent`。                                                                                                                                                                                                                                                                                                                                                                                  |

#### 3.3 内置 Bundle 构建与 `@ipab/cli` 联动验证链路

由于 `@ipab/cli` 运行时依据 `apps/cli/dist/builtins/app.system-console.car`
计算精确的 `currentBuiltinConsoleCid`，实施期必须严格按以下顺序构建与验证：

1. 若 `bundles/system-console/package.json` 新增 `cmdk`（及复用工作区 `catalog`
   的 `radix-ui`、`lucide-react`），先执行 `pnpm install`
   更新锁文件并核查 peer 兼容性。
2. 构建 `@ipab/cli`（供 `bundles/system-console/scripts/build.mjs` 调用
   `bundle assemble`）：
   - `pnpm --filter @ipab/cli build`
3. 构建并重打内置 System Console CAR：
   - `pnpm --filter @ipab/system-console build`（产出最新
     `bundles/system-console/dist/app.car`）
4. 重新构建 `@ipab/cli` 将最新 `app.car` 嵌入
   `apps/cli/dist/builtins/app.system-console.car`：
   - `pnpm --filter @ipab/cli build`
5. 执行针对性单元测试与覆盖率检查：
   - `pnpm --filter @ipab/system-console test`
   - `pnpm --filter @ipab/cli test -- test/system-console.test.ts`
6. 提交前执行根级全量校验：
   - `pnpm check`
7. 部署验收阶段使用独立临时 `--state-dir`
   启动真实 Daemon，分别通过 Web 浏览器与 MCP
   Apps 宿主验证三段式顶栏、目录按需浏览、Bundle 内部进入、Spotlight 搜索与
   `ipfs://<CID>` 复制链路（不触碰用户日常 Sessions）。

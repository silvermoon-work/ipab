# 实现记录（Ledger）：US-01 File Explorer、Spotlight Search 与三栏 Header

> **Idea ID**：`2026121313196673`
>
> **实现提交**：`65b5998`（`feat(console): implement US-01 File Explorer, Spotlight search and 3-column header`）
>
> **验收反馈精修提交**：`38e78df`（蓝白/深灰蓝配色、Mac
> Finder 紧凑单行列表与 Inspector、顶栏去 Tab 并将 `Sessions`
> 归入下拉、点选 Swarm 自动刷新）、`b6347fa`（全屏固定无缝整窗与面板内滚动）、`04cfe59`（`apps/cli/src/mcp-bridge.ts`
> `ECONNREFUSED` 透明重连 + 单测）、`c9c8f68`（Mac Finder 风格 Glyph Icon 按钮）
>
> **基线说明**：基线已合并已验收的 US-02 提交 `9826052`。

## 实现内容（做了哪些东西）

- **宿主层（`apps/cli`）**：
  - `apps/cli/src/system-console-fs.ts`（新增）：实现 Console 文件浏览器与 Spotlight 搜索相关的只读文件系统查询与辅助能力。
  - `apps/cli/src/system-console.ts`：扩展 `SystemConsoleHost`
    查询与端口能力以支撑 US-01 文件浏览、检查与搜索。
  - `apps/cli/src/daemon-hub.ts`、`apps/cli/src/daemon-api.ts`：接入与转发新增宿主能力。
- **Console 服务端与共享契约（`bundles/system-console`）**：
  - `bundles/system-console/package.json`、`pnpm-lock.yaml`：复用 workspace
    `catalog` 中的 `radix-ui` 与 `lucide-react` 依赖。
  - `bundles/system-console/src/server/app.ts`、`bundles/system-console/src/shared/model.ts`、`bundles/system-console/src/web/mcp-view.tsx`、`bundles/system-console/scripts/ipab-prebuild.mjs`：扩展服务端工具注册、共享协议类型、MCP 视图客户端与预构建脚本。
- **Console 前端与样式（`bundles/system-console`）**：
  - 更新 `bundles/system-console/src/shared/ConsoleApp.tsx` 与
    `bundles/system-console/src/web/style.css`。
  - 新增
    `bundles/system-console/src/shared/clipboard.ts`、`CopyContentLinkAction.tsx`、`TopBar.tsx`、`SwarmProfileMenu.tsx`、`GlobalSystemView.tsx`、`FileExplorerView.tsx`、`FileInspector.tsx`、`SpotlightSearchModal.tsx`，交付三栏 Header、Swarm
    Profile 菜单、全局系统视图、File Explorer、File
    Inspector 与 Spotlight 搜索弹窗。

## 测试用例变更记录

- 新增与扩展（覆盖 `TC-01`–`TC-21` 及 US-02 回归）：
  - `apps/cli/test/system-console.test.ts`：覆盖 `TC-01`–`TC-05`。
  - `bundles/system-console/test/server.test.ts`：覆盖 `TC-06`。
  - `bundles/system-console/test/mcp-view.test.tsx`：覆盖 `TC-07`。
  - `bundles/system-console/test/console.test.tsx`：覆盖 `TC-08`–`TC-21`
    及 US-02 回归测试。
- 删除：无。
- 提交 commit：`65b5998`

## 验证记录（验了哪些东西）

- `pnpm --filter @ipab/cli build && pnpm --filter @ipab/system-console build && pnpm --filter @ipab/cli build`：PASSED（产出
  `console.html` `878K`、`bundles/system-console/dist/app.car` `2.7M`、嵌入
  `apps/cli/dist/builtins/app.console.car` `2.7M`）。
- `pnpm --filter @ipab/system-console test`：PASSED（3 files / 37 tests
  passed）。
- `pnpm --filter @ipab/system-console test-coverage`：PASSED（Statements
  `93.62%`、Branches `90.07%`、Functions `98.27%`、Lines `95.79%`，四项均
  `>= 90%`）。
- `pnpm --filter @ipab/cli test -- test/system-console.test.ts`：PASSED（86
  files / 1139 passed，1 skipped）。
- `pnpm build`（19 packages）：PASSED。
- `pnpm check-static`（31 tasks）：PASSED。
- `pnpm lint`（20 packages，`--max-warnings=0`）：PASSED。
- `pnpm test-ci`（38 tasks）：PASSED。
- `npx prettier --check bundles/system-console apps/cli`：PASSED。
- 备注：`pnpm format-check` 仅提示 `.silvermoon/`
  下既有文档的 Prettier 排版差异，所有业务源码与测试格式检查已 100% 通过。

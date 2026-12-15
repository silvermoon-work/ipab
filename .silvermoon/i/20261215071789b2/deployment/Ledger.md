# 部署记录（Ledger）：Bundle Preview `thumbnail` + `snapshots` 演进

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。

## 部署内容（部署了哪些东西）

- **目标分支与提交**：集成至 `silvermoon-work/ipab` 主分支
  `main`，包含核心实现提交
  `381dd484`（`@ipab/bundle`、`@ipab/bundle-preview-ui`、`wiki/artifact-bundle.md`）、`0269b48b`（`@ipab/bundle-builder`、`@ipab/open-sdk`）与
  `f3bd6daf`（`@ipab/cli`、`bundles/system-console`）。
- **交付范围**：
  - 本地构建产物已就绪：`packages/bundle/dist`、`packages/bundle-preview-ui/dist`、`packages/bundle-builder/dist`、`packages/open-sdk/dist`、`apps/cli/dist`
    与内置 `bundles/system-console`；
  - 本地 IPAB Daemon 已从最新构建 `apps/cli/dist/main.js`
    启动并处于就绪状态（同时服务 `/ui/preview/thumbnail/<cid>` 与
    `/ui/preview/snapshot/<cid>/<snapshotId>`）；
  - 本次未触发任何 npm 公网发版（按发版规范，公网发版由独立 `release/<target>`
    分支与用户显式授权执行）。
- **回滚说明**：通过 `git revert` 对应提交并重新执行 `pnpm build`
  即可回滚，不影响存量 Bundle 格式与 TID。

## Agent 自测记录（验了哪些东西）

1. **全量构建与交付包校验**：执行仓库根 `pnpm check`（40/40 任务通过），含
   `@ipab/bundle` 与新增公共组件包 `@ipab/bundle-preview-ui` 的 `tsc`
   构建、`publint --strict` 打包结构校验、ESLint 与 Prettier 格式校验。
2. **本地 Daemon 与 System Console 验证**：
   - 使用当前工作树最新构建的 `apps/cli/dist/main.js daemon start` 启动本机 IPAB
     Daemon，确认后台运行正常；
   - 通过 `apps/cli/test/card-preview.test.ts`（16/16）端到端验证
     `/ui/preview/snapshot/<cid>/<id>`
     的 loopback 校验、作用域鉴权、SVG 安全头（`Content-Type: image/svg+xml; charset=utf-8`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`）、`ETag`/`304`
     不可变缓存以及 `400`/`403`/`404`/`413`/`422` 错误映射；
   - 通过 `bundles/system-console/test/card-preview.test.tsx`（含 94/94
     Console 测试）验证 `ArtifactCard` 保持仅展示 `thumbnail`、`FileInspector`
     接入 `<BundleSnapshotsView mode="gallery" />`
     完成 SVG/光栅多快照切换与存量 Bundle 回退。

## 用户验收指引（对应 `TC-09`）

1. **启动本地 System Console**：
   - 在本仓库根目录运行 `node apps/cli/dist/main.js daemon ui`（或在支持 MCP
     Apps 的客户端打开内置 `system-console`）。
2. **验证多视图 SVG + 光栅 Bundle（`TC-09.1`、`TC-09.2`）**：
   - 在任意本地 Swarm 目录中发布一个带 `thumbnail`（光栅）与多条
     `snapshots`（如 UML State/Sequence `.svg` 或多页 Slides
     `.webp`/`.svg`）的 Bundle（可使用 `@ipab/bundle-builder` 的
     `withBundleCardPreview({ ..., snapshotFiles })` 或 `@ipab/open-sdk` 的
     `createCardPreviewPatch` 构建）；
   - 打开浏览器 DevTools Network 面板浏览目录列表：确认卡片仅请求
     `/ui/preview/thumbnail/<cid>`，**无任何 `/ui/preview/snapshot/*` 请求**；
   - 点击选中该 Bundle 打开右侧 `FileInspector`：确认通过公共组件
     `<ipab-bundle-snapshots>`
     清晰渲染首张快照，支持上/下翻页、键盘左右方向键与视图标签/下拉切换，SVG 缩放无损锐利，Network 响应头包含
     `image/svg+xml; charset=utf-8`、`nosniff` 与
     `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`，二次切换命中缓存/`304`。
3. **验证存量无 `snapshots` Bundle 回退（`TC-09.3`）**：
   - 选中仅含 `thumbnail`、不含 `snapshots` 的存量 Bundle：确认 `FileInspector`
     平滑回退显示单张 `thumbnail`，隐藏翻页控件，无破图与控制台报错。
4. **验收确认**：确认符合预期后，回复确认 **accept `deployment`**，我将记录
   `deployment` 的用户接受事件并完成 `silvermoon check-idea` 全生命周期闭环。

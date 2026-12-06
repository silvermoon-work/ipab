# Hub Owner-facing Loopback Hub Web UI 实现台账

## 实现改动

- `apps/cli/src/hub-ui.ts`：实现 Owner-facing loopback Hub UI BFF 服务、API
  与白名单静态资源路由（`/assets/hub-ui.js`、`/assets/hub-ui.css`）。
- `apps/cli/src/hub-ui-html.ts`：实现轻量 HTML 壳（注入 CSRF token、转义
  bootstrap JSON 与带 nonce 的外部模块脚本）并保留 `HubOwnerUiSnapshot` 与
  `redactHubUiText` 导出。
- `apps/cli/src/hub-ui-app/`：新增基于 **React 19 + Radix UI (`radix-ui`) +
  Tailwind CSS v4 + Lucide React**
  的现代化运维控制台组件树（`App.tsx`、`api.ts`、`styles.css`、`tsconfig.json`、`components/ui/primitives.tsx`、`components/{ToastStack,ConfirmDialog,ShortcutsDialog}.tsx`、`views/{Overview,Requests,Members,Authority}View.tsx`），修复弹窗进入动画定位、卸载浮层状态防泄漏、带标点姓名首字母提取与
  `MonoValue` 单行排版。
- `apps/cli/scripts/build.mjs`：在 `tsc --project tsconfig.build.json` 后集成
  Vite 8 + `@tailwindcss/vite` 离线单包构建，输出 `dist/hub-ui/hub-ui.js` 与
  `dist/hub-ui/hub-ui.css`（零运行时依赖、零外链 CDN/字体）。
- `apps/cli/src/hub-cli.ts` / `apps/cli/src/cli.ts`：接入 `ipab hub ui`
  命令、参数处理与帮助信息。
- 上述改动对应实现提交：初始实现
  `322fdde75327557f6b97f6052888c9b30b23c3dd`，组件库升级与审查修复
  `fb0423036bf8a6f6a2e2bb3e4714ed9cad5abe0f`，Option A Owner
  UI 精简（侧边栏、Overview KPI 与 Hub
  Authority 视图以授权 Hub 数量与活跃状态替代主表面 Epoch 术语，同时保留底层
  `authorityEpoch` 并发保护与次级 `Revision #N`
  元数据）`6189de0d8fed10a3ee1b5ff4458b54312da18c3e`。
- 范围严格收口于核心包 `apps/cli`（及工作区 `pnpm-workspace.yaml` /
  `pnpm-lock.yaml` 构建期 `devDependencies`）。`ipab hub serve`
  未挂载任何 UI 路由；TC-01 对此有回归断言。

## 测试用例变更记录

新增 `apps/cli/test/hub-ui.test.ts`，14 个测试均随实现提交
`322fdde75327557f6b97f6052888c9b30b23c3dd` 提交：

- `TC-01`：loopback 绑定、Host/Origin/Sec-Fetch-Site、JSON Content-Type、32
  KiB 限制；确认 `hub serve` 不提供 UI。
- `TC-02`：CSRF token、逐响应 nonce CSP、XSS 安全 DOM 渲染及不泄露私钥。
- `TC-03`：只读模式阻止所有写入 BFF endpoint，同时保留读取视图。
- `TC-04`：Overview 两跳信任链、历史变化、重复轮询缓存，以及对不可信／篡改 Hub 写入的阻止。
- `TC-05`：无 `--hub-dir` 时准确呈现 remote-only 范围；有 `--hub-dir`
  时准确呈现只读存储统计。
- `TC-06`：处理加入请求（批准 RW、批准 RO、拒绝且不递增 seq）及 404
  `REQUEST_NOT_FOUND`。
- `TC-07`：成员管理、Owner 不可变约束、加入成员时清除待处理请求、晋升／移除及拒绝修改 Owner。
- `TC-08`：HubAuthority 授权／撤销／原子替换、阻止零密钥自锁、提示活动 Hub 撤销及处理 epoch 冲突。
- `TC-09`：区分非 Owner 已批准成员（M1）与未加入成员（X1），读取降级及写入返回 403
  `OWNER_REQUIRED`。
- 另有 5 个测试覆盖 7 项代码审查安全／交互回归：CLI 参数解析与帮助；完整 IPAB-Ed25519
  Authorization
  header（含 key、ts、nonce、sig）脱敏；阻止跨 swarm 签名请求 oracle；对不可信 Hub 跳过 members/requests/history 并阻断写入；校验上游
  `info.limits`；畸形 HubAuthority 数据不导致崩溃；拒绝 `--hub-dir`
  元数据及本地存储遥测中的 symlink。

## 验证记录

以下命令均已在包含最新实现提交 `6189de0d8fed10a3ee1b5ff4458b54312da18c3e`
的工作树中实际运行：

- `pnpm --filter @ipab/cli build`：通过，生成 `dist/hub-ui/hub-ui.js`
  （408,264 B）与 `dist/hub-ui/hub-ui.css`（59,077 B），零警告。
- `pnpm --filter @ipab/cli lint-package`（`publint --strict`）：通过，0 warnings
  / 0 errors。
- `pnpm check`（全仓
  `format-check`、`build`、`check-static`、`lint`、`test-ci`）：48/48
  任务全部通过，其中 `@ipab/cli:test-ci` 51 个测试文件通过（688 passed、0
  failed；含 `test/hub-ui.test.ts` 14/14 及 Option A UI 表面与
  `INVALID_AUTHORITY_EPOCH` 回归断言；15 个文件／383 个用例按套件标签跳过）。

注：pnpm 命令输出了全局配置中 `globalPackagesConfig`
未识别的提示；上述命令均以退出码 0 完成，该提示不是 lint 诊断。

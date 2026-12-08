# 实现记录（Ledger）

## 实现内容（做了哪些东西）

- **代码提交 commit**：`5df9910a13120d99ba700f90bb1ea276497e785e`（`feat(explorer): support self-hosted Hub browsing, MCP Apps UI, and built-in CAR`）
- **可扩展 Built-in App CAR 通用管线（供后续 M3-bc `system-console`
  直接复用）**：
  - 新增 `apps/cli/src/builtin-apps.ts` 声明数组（首项 `swarm-explorer`），由
    `apps/cli/scripts/build.mjs` 在 `@ipab/cli` 构建时通用编译打包为
    `apps/cli/dist/builtins/app.<name>.car` 并立即自验；同步调整
    `apps/cli/turbo.json` 任务依赖与输入范围。
  - 更新 `apps/cli/src/builtins.ts`，新增 `loadBuiltinApps`
    校验单根、CID、自足内容、准确 Node App 类型、入口与
    `supportedSchemas`，以只读 Pin（`builtin:app.swarm-explorer`）、只读内置块源与四种精确 State 类型（v7/v6/两类 v5）本地默认映射暴露给运行时，不强制写入远端 Swarm。
  - 更新 `apps/cli/src/daemon-api.ts`，通过 `withBuiltinSource`
    为本地 coordinated Store 提供内置块只读回退；`open`
    支持在无选中 Swarm 时按本地只读关联解析 State 自身 Registry 定制或回退本机内置 Explorer，损坏的定制关联显式报错，不静默回退。
- **本地只读宿主桥接与自托管 Hub 协议适配**：
  - 新增 `apps/cli/src/explorer-host.ts`（`ExplorerHost`），经
    `apps/cli/src/context.ts` 与 `apps/cli/src/ipc.ts` 暴露 `explorerRead`
    能力；默认仅读本地普通数据目录、内置块与独立
    `hub-cache`，不继承执行 Store 的远端 gateway。
  - 区分本机登记发现（`sources`，只读
    `hub-swarms.json`、不联网不写盘）、显式授权 HEAD 验证（`check`：验证 Owner/Authority/Hub 签名链并校验已知 epoch、seq 水位，拒绝 seq 回退或同 seq 不同 HEAD，返回三层准确 CID：`headCid`
    / `snapshotCid` / `fsRootCid`）、单次授权限额元数据取块（`block` / `inspect`
    / `file`，64 KiB 单块 / 4 MiB 累计 /
    20s 超时，不永久 pin）及本地可用性与保留记录查询（`status`：独立报告
    `complete` / `partial` / `missing` / `unknown` 与 `pins`/`holds` 脱敏记录及
    `retentionConfirmation: "recorded-only"`）。
  - 提取共享 `artifactType` / `Artifact` 定义至
    `packages/bundle/src/swarm-state-contract.ts`，由 `apps/cli/src/swarm.ts`
    复用导出，保持准确类型 CID 不变。
- **Swarm Explorer MCP Apps + Web UI + 文本共享 Session 双形态**：
  - 新增
    `bundles/swarm-explorer/src/server/app.ts`、`src/server/host.ts`、`src/shared/HubPanel.tsx`、`src/web/actions.ts`、`src/web/mcp-view.tsx`，接入已落地的
    `@ipab/open-sdk/mcp-apps`，由 `scripts/ipab-prebuild.mjs` 预构建无外链内联
    `resources/mcp/viewer.html`（`ui://ipab-swarm-explorer/viewer`）。
  - 通过 Daemon `session_open` / `session_exec` 与通用外壳
    `ui://ipab/session-host` 渲染原生 MCP App UI，同时提供独立 Web
    UI 与纯文本工具（`show_explorer`、`explorer_action`、`explorer_cancel`），三者共享固定根导航状态；视口卸载或取消单次请求（含提前取消竞态保护）不关闭 Session。
  - 更新
    `bundles/swarm-explorer/src/server/explorer.ts`、`src/shared/Explorer.tsx`、`src/shared/model.ts`、`src/web/style.css`：识别并禁用 M1 占位
    `configUrl` 自动检查，保留历史 Scope 快照兼容；严格区分 direct FS
    binding 与 Artifact 包装，按需逐级读取
    `previous`（循环检测、64 级上限）；在检查器提供选中目标/payload/previous 的单次授权元数据取块、本地可用性/保留记录查看与暗色主题适配。
- **直接相关文档更新**：更新 `bundles/swarm-explorer/README.md` 与
  `docs/swarm-explorer.md`，同步说明 Built-in
  CAR、零 Kubo 离线只读边界、三层 Hub
  CID、三步授权、Artifact 与 retention 区分以及双形态生命周期。

## 测试用例变更记录

- **新增**：
  - `apps/cli/test/builtin-apps.test.ts`（`unit`）：覆盖 TC-06（通用 Built-in
    App CAR 打包加载、四类型默认映射、不恢复 runtime template/skill
    pins、非法/重复/缺失声明拒绝、State Registry 优先与损坏定制关联拒绝、本地
    `partial`/`complete` 可用性判断）。
  - `apps/cli/test/explorer-session.test.ts`（`release-e2e`）：覆盖 TC-07 /
    TC-08 / TC-09（零 Kubo 下通过真实 Daemon MCP
    `session_exec builtin:app.swarm-explorer` 与 `session_open` 打开实包、校验
    `show_explorer`
    文本回退、`session_view`、`ui://ipab/session-host`、`session_ui_fetch`
    原生 MCP HTML、独立 Web UI、客户端断开 `detached` 后跨客户端重连并经
    `session_close` 显式关闭）。
  - `bundles/swarm-explorer/test/mcp-view.test.tsx`（`mock`）：覆盖 TC-07 /
    TC-09（MCP
    App 视口连接、主题同步、动作转发、错误展示、单次请求取消与视口卸载不结束 Session、缺少挂载点报错）。
- **修改**：
  - `apps/cli/test/hub-mvp.test.ts`（`unit`）：新增零 Kubo + 回环假 gateway 监听断言用例（TC-01
    / TC-02 / TC-03 /
    TC-04），验证本机登记发现不联网不写盘、无授权拒绝、三层 CID 严格区分、缺块不触发 gateway、显式单次元数据取块后本地读取成功、`status`
    永不联网且独立报告可用性与保留记录。
  - `bundles/swarm-explorer/test/explorer.test.ts`、`test/model.test.ts`、`test/browser.test.tsx`、`test/bootstrap.test.tsx`、`test/server.test.ts`、`test/fixture.ts`：覆盖 TC-01..TC-05 与 TC-07（Artifact 绑定与单步历史并发/循环/代数防护、Hub 三步授权与过期状态丢弃、缺失桥接不降级普通 host 读取、M1 占位 URL 识别、MCP 工具提前取消竞态、UI 表单与双授权单次消费及隔离 fixture
    Daemon 清理）。
- **删除**：无删除既有测试。
- **提交 commit**：`5df9910a13120d99ba700f90bb1ea276497e785e`

## 验证记录（验了哪些东西）

以下验证均在 Node `26.14.0`、pnpm `11.28.12` 本地环境下真实执行并通过（含 commit
`5df9910a13120d99ba700f90bb1ea276497e785e` 对应的全部代码变动）：

1. **全仓根质量门禁 `pnpm check`**（`format-check` + `build` + `lint-package` +
   `typecheck` + `lint` + `test-ci`，且在 `git push origin HEAD:main` 推送
   `5df9910a13120d99ba700f90bb1ea276497e785e` 时由 pre-push
   hook 再次完整通过）：
   - `48 successful, 48 total`（exit code `0`）；其中 `@ipab/cli#test-ci`
     `63 passed | 16 skipped (79)`、`881 passed | 384 skipped (1265)`，`@ipab/swarm-explorer#test-ci`
     全部通过。
2. **Explorer 完整覆盖率与真实 CAR / SSR 端到端测试
   `pnpm --filter @ipab/swarm-explorer test-coverage`**：
   - `8 passed (8)`、`58 passed (58)`（包含真实 CAR `test/app.test.ts`
     与 SSR 水合 `test/runtime.test.tsx`），四项全局覆盖率全部达标（阈值 90%）：
     - Statements: `96.76%`（928/959）
     - Branches: `90.26%`（677/750）
     - Functions: `99%`（200/202）
     - Lines: `98.66%`（890/902）
3. **CLI 零 Kubo Hub、Built-in CAR 与真实 Daemon MCP 容器 E2E**：
   - 命令：`pnpm --filter @ipab/cli exec vitest run --root . --config ..\..\vitest.config.ts test\builtin-apps.test.ts test\hub-mvp.test.ts test\explorer-session.test.ts`
   - 结果：`3 passed (3)`、`26 passed (26)`（exit code `0`）。

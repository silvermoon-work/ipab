# 实现记录（Ledger）：将自托管 Hub 服务端拆分为独立 App（`@ipab/hub`）

## 实现内容（做了哪些东西）

- **`2cbe058`** —
  `feat(hub): extract @ipab/hub-protocol and standalone @ipab/hub app`
  - 新增共享协议包 `packages/hub-protocol`（`@ipab/hub-protocol`）：迁移原
    `hub-protocol.ts`（含
    `Identity`、`HubError`、Ed25519 签名/验签、`NonceReplayCache`、DAG-CBOR 与 CAR 编解码）及子路径
    `./unixfs`（`normalizeSwarmFsPath`、`applyUnixfsMutations`、`resolveUnixfsPath`、`listUnixfsDirectory`、`createJsonBundle`），配置
    `deliverable.yaml`、`publint` 与 `publish-gate`。
  - 新增独立 Hub 服务端应用 `apps/hub`（`@ipab/hub`，bin：`ipab-hub`）：迁移原
    `hub-server.ts`，保持
    `<hubDir>/hub-identity.json`、`hub-state.json`、`blocks/`
    与既有目录 100% 兼容；实现精简 CLI（`ipab-hub init [--dir DIR] [--name NAME] [--json]`、`ipab-hub serve [--dir DIR] [--listen HOST:PORT] [--trust-proxy] [--join-code CODE | --no-join-requests] [--json]`、全局
    `-h/--help`、`-v/--version`、`--json`、环境变量覆盖、互斥/空值/已移除参数退出码
    `2`、优雅关闭信号处理）；最小依赖隔离，不含任何客户端宿主重依赖。
  - 重构 `apps/cli`（`@ipab/cli`）：接入 `@ipab/hub-protocol`、删除
    `hub-server.ts` 与 `hub-protocol.ts`；从 `--help` 与 `hub --help` 移除
    `hub init` / `hub serve`，执行时返回退出码 `2`
    的清晰迁移引导错误；保留全部 Owner 远程管理命令（`hub request/member/authority/ui`）与客户端命令；仅在
    `devDependencies` 中引入 `@ipab/hub` 供跨包联调测试。
  - 更新 `turbo.json` 与 `pnpm-lock.yaml`。
- **`08dee6b`** —
  `chore(delivery): wire @ipab/hub into publish-npm, package-smoke, and self-hosted Hub docs`
  - 更新 `.github/workflows/publish-npm.yaml`（纳入 `@ipab/hub-protocol@*` 与
    `@ipab/hub@*` Trusted Publishing 触发及 `workflow_dispatch` 选项）。
  - 更新 `scripts/package-smoke.mjs`（交付包数量 9 → 11，新增独立 `@ipab/hub`
    在无 `@ipab/cli` 临时环境下的 `ipab-hub init` / `ipab-hub serve` /
    `GET /v1/info` 验证）。
  - 新增 `docs/self-hosted-hub.md`（单人 2–3 台设备 / Agent
    Team 自托管 HTTPS 接入指南：Cloudflare Tunnel、Tailscale
    Serve/Funnel、Caddy/Nginx 反向代理、`systemd` 保活与 Owner 私钥隔离）并完善
    `apps/hub/README.md`，同步更新
    `README.md`、`docs/reference.md`、`docs/release-roadmap.md`、`docs/agent-project.md`、`skills/ipab/references/USAGE.md`。

## 测试用例变更记录

- 新增：
  - `packages/hub-protocol/test/protocol.test.ts`（TC-01：签名验签、重放保护、CAR/DAG-CBOR 编解码、URL/权限解析）
  - `packages/hub-protocol/test/unixfs.test.ts`（TC-02：路径规范化、UnixFS 并发树变更、冲突与初始 Root
    Bundle）
  - `apps/hub/test/cli.test.ts`（TC-03/TC-04/TC-07：精简 CLI 参数、前置
    `--json`、环境变量优先级、空值/互斥/已移除参数退出码
    `2`、优雅关闭、依赖隔离断言）
  - `apps/hub/test/server.test.ts`（TC-04：`HubEngine` /
    HTTP 服务端与既有数据目录零迁移兼容启动）
- 修改：
  - `apps/cli/test/hub-mvp.test.ts`（TC-05/TC-06：切换至独立 `@ipab/hub`
    跨包联调，并验证 `ipab hub init`/`serve` 返回退出码 `2` 迁移提示）
  - `apps/cli/test/hub-ui.test.ts`（TC-06：切换至独立 `@ipab/hub` 启动测试 Hub）
  - `apps/cli/test/system-console.test.ts`（同步帮助与命令面断言）
  - `scripts/package-smoke.mjs`（TC-07：11 包打包安装与独立 `@ipab/hub`
    运行验证）
- 删除：无
- 提交 commit：`2cbe058`、`08dee6b`

## 验证记录（验了哪些东西）

所有验证均在包含 `2cbe058` 与 `08dee6b` 完整改动的工作树上真实执行并通过：

1. `pnpm --filter @ipab/hub-protocol run test-coverage`：2 文件 /
   12 用例全过（Stmts `99.54%` / Branch `90.81%` / Funcs `100%` / Lines
   `100%`）。
2. `pnpm --filter @ipab/hub run test-coverage`：2 文件 / 10 用例全过（Stmts
   `95.79%` / Branch `91.35%` / Funcs `92.38%` / Lines `96.9%`）。
3. `pnpm --filter @ipab/cli run test-ci`：67 文件 / 618 用例全过。
4. `pnpm run lint-package`：全部 11 个交付包 `publint --strict` 均输出
   `All good!`。
5. `pnpm check`：全仓
   `format-check`、`build`、`typecheck`、`lint`（`--max-warnings=0`）、`test-ci`
   全部通过（exit code `0`）。
6. `pnpm run test-package-smoke`：`Package smoke passed: 11 packages installed and verified.`（包含无
   `@ipab/cli` 独立安装运行 `ipab-hub init` / `ipab-hub serve` / `GET /v1/info`
   校验）。

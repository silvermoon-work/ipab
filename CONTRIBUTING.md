# Contributing

感谢参与 **IPAB（InterPlanetary Artifact Bench）** 核心仓开发。本仓严格定位为
**L1 Host
Daemon（`@ipab/host`）及其访问层（`@ipab/host-client`、`@ipab/cli`）**，
当前交付 **3 个公开 npm 包**（外加私有内嵌 `@ipab/gateway`）：

- **L1 宿主与访问层核心包（当前同仓）**：`@ipab/host`、`@ipab/host-client`、`@ipab/cli`
- **已迁出并通过 npm catalog 消费的外部包**：`@ipab/app-protocol`（Kernel ABI
  1.0.0 §5.1–§5.2 子进程纯协议原语包）、`@ipab/bundle` 与
  `@ipab/bundle-builder`（离线 UnixFS Artifact Bundle 校验与 CAR 构建器）

长期协议与仓库分工遵循**“协议跟随能力提供方”**原则：L0 子进程传输 ABI 归
`ipab-kernel`，上层宿主与 App 协议（含当前 Host API 及未来 Host 提供的 Open /
MCP 等上层协议能力）归本仓 Host，`silvermoon-work/ipab-sdk`
仅消费契约并维护[脚手架模板](https://github.com/silvermoon-work/ipab-sdk/tree/main/templates)
与 SDK 封装，不拥有协议定义。旧版
`@ipab/hub`、`@ipab/hub-protocol` 与 `@ipab/ipfs-store`
已退出本仓源码与交付（历史记录与迁移注意事项见
[旧自托管 Hub 退役与迁移说明](docs/self-hosted-hub.md)）。

上层 SDK（`ipab-sdk`）、官方应用（`ipab-apps`）、离线 Testlab（`ipab-testlab`）
与领域生态仓独立维护，详见 [正式版路线图与仓库拆分](docs/release-roadmap.md)。
维护代理请先阅读 [AGENTS.md](AGENTS.md) 与
[项目维护指南](docs/agent-project.md)。

## 环境准备与快速开始

安装 Git、[`.node-version`](.node-version) 指定的 Node 版本（消费者最低
`>=22.20.0`）与 [`package.json`](package.json) `packageManager` 指定的 pnpm：

```sh
git clone https://github.com/silvermoon-work/ipab.git
cd ipab
pnpm install
pnpm check
pnpm link-cli
ipab --version
```

## Workspace 结构

pnpm workspace 仅包含 `apps/*` 与 `packages/*`（根包保持 `private: true`）：

- `packages/`：3 个库包——L1 宿主与访问层核心包（`@ipab/host`、`@ipab/host-client`）与私有可选 mTLS
  Gateway 库（`@ipab/gateway`，`private: true`，仅构建时嵌入 `@ipab/host`，
  不独立发布到 npm）。`@ipab/app-protocol`、`@ipab/bundle` 与
  `@ipab/bundle-builder` 由 `ipab-kernel` 维护，主仓通过 npm catalog 消费。
- `apps/`：`@ipab/cli` 提供 CLI 与内置 stdio MCP 控制桥；
  私有 `@ipab/tray` 包含本机 IPC 观测、现有 System Console 打开逻辑及三平台
  原生托盘预览和受管限定控制，不发布到 npm。参见
  [桌面伴侣开发说明](docs/tray-preview.md)。
- `skills/ipab`、`scenarios/`：配套 Agent Skill 规范与 Tier 2 黑盒 Scenario
  Bundles（非代码 workspace）。

共享第三方依赖统一在 [`pnpm-workspace.yaml`](pnpm-workspace.yaml) `catalog`
中声明，跨包依赖使用 `workspace:*`；所有代码包与根包统一声明
`engines.node: ">=22.20.0"`。请勿将个人 registry 镜像或凭据写入共享锁文件。

## 常用工程命令

| 命令                      | 用途                                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `pnpm build`              | Turbo 按依赖顺序构建全部工作区包                                                                           |
| `pnpm typecheck`          | 严格检查根配置及全部代码包类型                                                                             |
| `pnpm lint`               | 全仓 type-aware ESLint（`--max-warnings=0`）                                                               |
| `pnpm format-check`       | 只读 Prettier 格式检查（内容缓存）                                                                         |
| `pnpm format`             | 有意修改格式时运行 Prettier 写回                                                                           |
| `pnpm lint-package`       | 对全部 3 个交付包执行 `publint --strict`                                                                   |
| `pnpm test`               | 单轮执行全部成员测试（不含覆盖率）                                                                         |
| `pnpm test-ci`            | 执行成员 `unit`/`mock` 白名单测试（日常 CI 范围）                                                          |
| `pnpm test-coverage`      | 执行全部测试并强制检验四项 90% 全局覆盖率门槛                                                              |
| `pnpm test-package-smoke` | 打包 3 个 tarball 并在隔离消费目录验证公开导出与二进制入口                                                 |
| `pnpm check`              | 提交前日常验证：`format-check` + `build` + `lint-package` + `typecheck` + `lint` + `test-ci`               |
| `pnpm check-release`      | 发布前只读全量验证：静态检查 + 全量 `test-coverage` + `test-package-smoke`                                 |
| `pnpm install-hooks`      | 显式安装本地 `pre-push` Git hook（冲突时 fail-closed）                                                     |
| `pnpm clean`              | 清理根与成员的 `dist`、`coverage`、`.turbo`、`.test-work`、`.cache`、`.release-artifacts`、`*.tsbuildinfo` |

对单个包执行依赖感知局部检查：

```sh
pnpm exec turbo run test-ci --filter=@ipab/cli
pnpm exec turbo run typecheck --filter=@ipab/host
```

## 本地 Git Hook（`prepare` 与 `pre-push`）

- 执行 `pnpm install` 时，`prepare`（`scripts/prepare.mjs`）会自动以**软模式**
  尝试安装 `.githooks/pre-push` 启动器：
  - 在 `CI` 环境自动跳过；
  - 在非 Git 目录、已配置自定义 `core.hooksPath` 或已存在第三方 `pre-push`
    hook 时，**不会覆写已有 hook，也不会阻断 `pnpm install`**，仅输出指引
    warning 后正常退出。
- 如需显式安装或严格检查冲突，运行 `pnpm install-hooks`（遇到自定义
  `core.hooksPath` 或第三方 `pre-push` 时 fail-closed 并提示手动整合
  `.githooks/pre-push`）。
- `.githooks/pre-push` 仅在推送目标包含远端 `refs/heads/main` 时运行
  `pnpm check`；推送开发分支、`release/*` 或 tag 时自动跳过。若工作区存在未提交
  修改或非交互 shell PATH 缺少 `pnpm`，hook 会给出明确提示。

## 构建产物与包安装 Smoke

- `pnpm build` 100% 离线执行，仅编译 `packages/*` 与 `apps/cli`
  的 TypeScript 产物（含 ESM 代码、类型声明、source map 与 declaration
  map）。0.3.0 已彻底剥离 `template` 与 `skill` 子命令，不再随 `@ipab/cli`
  离线打包模板或 Skill CAR 资产。脚手架模板、MCP Apps 探针和 Bundle 示例见
  [非 npm 资产](README.md#非-npm-资产)，均不参与主仓构建与 npm 交付。
- `pnpm test-package-smoke` 通过 `@silvermoon-work/devtool.package-smoke` 将 3
  个公开包分别打包为 tarball 并在隔离临时目录安装，执行
  [`scripts/package-smoke.mjs`](scripts/package-smoke.mjs) 验证公开 `exports`
  加载、`@ipab/host-client` 与 `@ipab/app-protocol` 零运行期依赖契约、CLI
  `bundle build` / `bundle inspect` 与 `@ipab/bundle` 离线同根 CAR 校验以及
  `host service-spec`
  输出（不安装已退役三包）。所有验证均通过公开包导出与二进制入口完成，不绕过
  `exports`。

## 测试分类与覆盖率纪律

共享 Vitest 配置（[`vitest.config.ts`](vitest.config.ts)）在每个代码包目录以
`--root . --config ../../vitest.config.ts` 运行，全局强制 **90%** 四项覆盖率
门槛（statements / branches / functions / lines，含未测试源码）。

每个测试用例或纯同类 suite 必须声明标签（未标记用例不会进入 `test-ci`）：

- `unit`：隔离函数、解析/校验、内存数据结构与本地文件适配器（不启动真实服务或
  构建链）。
- `mock`：替换外部进程、网络或存储端口（spy 后仍调用真实进程/服务不算 mock）。
- `release-e2e`：真实 `tsc`/`esbuild` 构建、子进程启动、真实 HTTP 服务、SQLite
  持久保留与恢复等集成测试（仅在 `test` / `test-coverage` / `check-release`
  运行）。

工程注意：

- 同一 worktree 中请顺序执行 `test-coverage` / `check-release`，避免 Vitest
  共享 `coverage/` 锁冲突；资源受限环境可设置 `VITEST_MAX_WORKERS=1`。
- 禁止通过删除测试、跳过用例、排除源码或放宽 90% 门槛获取通过结果。
- 集成测试夹具退出前必须终止并等待子进程与在途操作关闭，再释放 State/Store 并
  清理临时目录。

## CI、发布验证与单包 npm 发布

**IPAB 所有 npm 发布仅从专用 `release/*` 分支（如 `release/0.1.1`、
`release/0.2.0`）执行，绝不直接从 `main` 发布。**`release/*` 分支不合并回
`main`，发布分支上的缺陷修复按需选择性 `cherry-pick` 回 `main`。

1. **日常 CI（`.github/workflows/ci.yaml`）**：对 `main` 与 `release/*` 的推送
   以及目标为 `main` / `release/*` 的 PR 运行默认 Node（Linux + Windows）及
   Node `22.20.0` / `24.11.1` 矩阵的冻结安装与 `pnpm check-ci`，全部通过产生
   `CI verification (v2)`。原生内容往返矩阵另在 Windows、Linux、macOS
   构建并执行 Host、Core 和 Bundle 原生快测。Ubuntu 的 H6 自动/受控 GC
   真实窗口长测仅由独立 `h6-real-gc.yaml` 手动触发，不进入日常汇总。见
   [H6 基线与复现](docs/h6-phase3-baseline.md)（日常汇总不是完整发布证据）。
2. **发布分支完整验证（`.github/workflows/release-validation.yaml`）**：发版从
   基线拉出独立 `release/<x.y.z>` 分支锁定发布线，在该分支上完成版本准备与 gate
   failure 修复。准备就绪后，仅允许从目标 `release/*` 分支手动触发完整验证（从
   `main` 或其他非发布分支触发会被显式拒绝），核对
   `inputs.sha === GITHUB_SHA === HEAD` 及 `origin/${GITHUB_REF_NAME}`
   祖先关系，
   在三 Node 环境（默认、`22.20.0`、`24.11.1`）× 三分组（`static`、`cli`、
   `workspace`）执行全部 `test-coverage`、E2E 与 3 包安装 smoke，全部通过才产生
   `Release verification (v2)`。
3. **单包 npm Trusted Publishing（`.github/workflows/publish-npm.yaml`）**：经
   明确授权后，按依赖顺序逐包推送唯一映射 tag（`@ipab/<pkg>@<version>`），通过
   GitHub `npm` environment OIDC Trusted Publishing 直接发布（不使用静态 npm
   token；稳定版 `x.y.z` 用 `latest`，`x.y.z-rc.n` 从 `rc.0` 连续增长用 `rc`）。
   手动 `workflow_dispatch` 仅允许从 `release/*` 分支触发（显式拒绝 `main` 及
   其他非发布分支）且固定 `--dry-run`，绝不隐式发布、移动 tag 或批量发包。

### 发布分支门禁（`scripts/lib/publish-gate.mjs`）

全部 3 个公开 npm 交付包（`packages/{host-client,host}` 与 `apps/cli`；私有内嵌
`packages/gateway` 不独立发布）均声明
`deliverable.yaml`（`type: npm`），并在各自
`package.json` 准确配置：

```json
{
  "scripts": {
    "prepublishOnly": "node ../../scripts/lib/publish-gate.mjs check --workflow ci.yaml --workflow release-validation.yaml"
  }
}
```

`publish-npm.yaml` 在 checkout 后显式拉取
`+refs/heads/release/*:refs/remotes/origin/release/*`，通过
`node scripts/lib/publish-gate.mjs target --json` 选择唯一包，构建并 lint 后由
native pnpm 目录发布执行真实 `prepublishOnly` 生命周期（不能发布 tarball 绕过
钩子）。门禁强制校验：

- **发布分支专用**：`workflow_dispatch` 仅接受 `refs/heads/release/*` 且要求
  `inputs.sha === GITHUB_SHA === HEAD`、强制 `--dry-run`；tag 推送要求
  `HEAD === GITHUB_SHA`、tag 指向精确提交且该提交是至少一个
  `refs/remotes/origin/release/*` 分支的祖先（显式拒绝 `main` 及非发布分支）。
- **精确 SHA 双 workflow 证据（AND）**：按文件路径与 API workflow ID 确认身份，
  要求同仓库、同完整 SHA 的最新 `ci.yaml`（必须为 `release/*` 分支 `push` 事件）
  与 `release-validation.yaml`（必须在 `release/*` 分支执行）均为
  `completed/success`，并在 registry 检查前后执行 TOCTOU 复核，拒绝验证期间新增
  run/rerun/重建及 API/分页失败；旧成功后的新 run/rerun 失败直接阻断，不搜索历史
  成功替代。
- **OIDC 与 fail-closed 资格校验**：要求 `id-token: write` OIDC 环境变量并拒绝
  任何 `NPM_TOKEN` / `NODE_AUTH_TOKEN`；核对干净工作区、非 private 公开包身份、
  唯一 `deliverable.yaml`（`type: npm`）、`latest`/`rc` 通道、官方 npm registry
  与无 scope 重定向、npm 目标版本缺失（严格区分 404 与 HTTP 错误，fail-closed）
  以及全部 runtime / optional / peer 依赖（含解析后的 `workspace:*` 与
  `catalog:`）
  已在 npm 上可用。

单元测试位于 `scripts/test/publish-gate.test.mjs`，可通过
`node --test scripts/test/publish-gate.test.mjs` 验证全部正反向门禁路径。IPAB
发布仍须另行明确授权，不因门禁检查成功自动发布。

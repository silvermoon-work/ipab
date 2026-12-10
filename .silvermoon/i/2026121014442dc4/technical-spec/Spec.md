# 技术规格（核心设计）：退役 `variables-worker` 与清理 CLI 旧 P2P / Kubo / Scope Variable 路径

本文档针对 `research-scope/Spec.md`
中勾选的用户关注问题（问题 1–5）给出经代码实证的清理方案与技术边界。其余 3 个补充调研问题见同目录
[Supplemental.md](./Supplemental.md)。

## 1. 退役 `bundles/variables-worker` 与 `bundles/cf-tools` 及根级配置清理

### 1.1 工作区移除

- 整目录删除 `bundles/variables-worker/`（`@ipab/variables-worker`）与
  `bundles/cf-tools/`（`@ipab/cf-tools`）。
- 同步移除 `packages/bundle/turbo.json` 中对
  `$TURBO_ROOT$/bundles/variables-worker/src/**` 与 `test/**` 的任务输入声明。
- 移除 `vitest.config.ts` 中指向
  `bundles/variables-worker/test/cloudflare-workers.ts` 的测试 alias。
- 清理 `pnpm-workspace.yaml` 中仅被 `variables-worker` / `cf-tools`
  使用的 catalog 条目（如 `@cloudflare/workers-types`、`wrangler` 及
  `allowBuilds.workerd`）后执行 `pnpm install` 刷新 `pnpm-lock.yaml`。

### 1.2 CI 与 Release Workflow 清理

- 在 `.github/workflows/release-validation.yaml` 中移除
  `Prepare the pinned official Kubo archive` 步骤（该步骤依赖
  `apps/cli/dist/kubo-release.js` 并下载 Kubo 二进制）。
- 保留
  `pnpm exec turbo run build --filter=@ipab/testlab`、`node packages/testlab/dist/bin.js prepare`
  与 `pnpm check-release`，使其基于无 Kubo / 无 `variables-worker` 的 `testlab`
  镜像运行。

## 2. `packages/bundle` 的 `./pointer/*` 导出与内部模块边界

### 2.1 保留的公开导出（避免破坏已发布 rc 包契约）

- `@ipab/bundle/pointer/crypto`：仍被
  `hub-protocol.ts`、`hub-server.ts`、`hub-ui.ts`、`identity.ts`、`cli.ts`（`keyId`）复用，完整保留。
- `@ipab/bundle/pointer/protected-files`：仍被
  `identity.ts`、`doctor.ts`、`packages/testlab/src/run-case.ts`
  复用，完整保留。
- `@ipab/bundle/pointer/node-runtime`：`protected-files.ts` 内部依赖，完整保留。
- `@ipab/bundle/pointer/protocol`：仍被
  `explorer-host.ts`、`bundles/swarm-explorer`、`swarm-state-contract.ts`
  使用，完整保留。

### 2.2 `./pointer/scope` 与 `packages/bundle` 内部清理

- 由于 `@ipab/bundle` 已发布 `0.1.0-rc.13`，本轮不破坏性移除 `./pointer/scope`
  子路径导出；但 `apps/cli` 运行时与 `bundles/swarm-explorer` 彻底停止调用
  `ScopeClient` 及旧 Scope/Variable HTTP 协议。
- 清理 `packages/bundle/test/protected-files.test.ts` 与
  `packages/bundle/test/pointer.test.ts` 中对 `bundles/variables-worker`
  的任何引用或依赖。

## 3. `apps/cli` 与 `bundles/swarm-explorer` 的模块清理与剥离边界

### 3.1 整文件删除的 9 个纯旧 Kubo / Pivot 模块

在移除 CLI 旧 Scope/Variable/Pivot/managed Kubo 路径后，以下 9 个文件在 `local`
Swarm 与自托管 Hub 路径下零依赖，整文件删除：

1. `apps/cli/src/kubo.ts`
2. `apps/cli/src/kubo-install.ts`
3. `apps/cli/src/kubo-peering.ts`
4. `apps/cli/src/kubo-peers.ts`
5. `apps/cli/src/kubo-release.ts`
6. `apps/cli/src/kubo-topology.ts`
7. `apps/cli/src/pivot-rpc.ts`
8. `apps/cli/src/pivot-service.ts`
9. `apps/cli/src/search-service.ts`（仅用于远端 Pivot libp2p 搜索；`local`
   Swarm 搜索仅使用 `search-index.ts`）

### 3.2 混合模块的精确剥离策略

- **`apps/cli/src/config.ts`**：移除 `pointers.service` 与 `pointers.apiKey`
  的配置键、默认值、环境变量映射、校验与脱敏逻辑；完整保留 `swarm.*`
  及其他 CLI 配置键。
- **`apps/cli/src/doctor.ts`**：移除托管 Kubo 的版本检查、安装/升级/修复、节点状态探测以及旧 Scope/Pivot 公共查询与修复逻辑；保留身份密钥、状态存储权限、`local`
  Swarm 与 Hub 配置健康检查、Skill/MCP/环境诊断，确保 `ipab doctor`
  完全零 Kubo。
- **`apps/cli/src/swarm.ts`**：剥离所有基于
  `ScopeClient`、Config/HEAD/Profile/Approval Variable、Pivot Receipt、Kubo
  peering/replication/topology、libp2p 远端搜索的旧实现；完整保留 `local`
  Swarm 与自托管 Hub
  Swarm 的创建/接入/连接/默认切换/列表/移除、UnixFS 读写/发布/搜索（本地
  `search-index.ts` 与 Hub API）、Daemon 同步与观察接口。
- **`apps/cli/src/swarm-observations.ts`**：剥离 Kubo `nodeRecord` /
  `PeerConnection` 与 `PivotCandidate` / `PivotStatus` 依赖，保留 `local`
  与 Hub 所需的轻量观察结构。
- **`apps/cli/src/swarm-fs-core.ts` & `apps/cli/src/content-provider.ts`**：剥离
  `ScopeApiError` / `ScopeWriteReceipt` / Pivot pin 语义，保留 `local`
  Swarm 与 Hub 块读写和 UnixFS 变更核心逻辑。
- **`apps/cli/src/swarm-envelope.ts`**：保留 `daemon-api.ts` /
  Hub 仍在引用的类型（如
  `MemberRole`），剥离仅供旧 Scope/Variable 审批信封使用的死代码。
- **`apps/cli/src/daemon-api.ts`、`daemon.ts`、`daemon-ui.ts`、`daemon-client.ts`、`skills.ts`**：剥离
  `ScopeApiError`
  与旧 Pivot/Profile/Approval/Kubo 同步路由与字段，完整保留 Daemon IPC、MCP
  Server、App 宿主、System Console、`local` 与 Hub API。
- **`bundles/swarm-explorer/src/server/explorer.ts` &
  `test/explorer.test.ts`**：移除 `ScopeClient` 旧 Scope
  Variable 回退分支与相关测试，仅保留内置 `local` Swarm 与自托管 Hub
  Swarm 浏览路径。

## 4. 旧子命令、参数与历史配置字段的处理策略

- **旧配置字段（`pointers.service`、`pointers.apiKey`）**：从
  `config get/set/list` 与配置 Schema 中移除；既有 `~/.ipab/config.json`
  中残留旧字段在读取时安全忽略，不导致 `local` / Hub 正常命令崩溃。
- **仅供旧 Scope/Variable/Pivot/Kubo 使用的 CLI 子命令与参数**（如
  `swarm create`、`swarm request`、`swarm approve`、`swarm exclude`、`swarm pivot`、`swarm profile`、`swarm replicate`、`--service`、`--pivot`、`doctor --fix`
  中的 Kubo 安装项）：
  - 从帮助文本与正常路由中移除；
  - 对常见的已退役旧入口（如
    `swarm create`、`swarm request`、`swarm approve`、`swarm exclude`、`swarm pivot`、`swarm profile`、`swarm replicate`），直接调用时返回清晰的非零迁移错误（指引使用
    `ipab hub` / `ipab swarm join` / `ipab swarm connect`）。
- **保留命令**：`swarm list`、`swarm default`、`swarm join`、`swarm connect`、`swarm remove`、`swarm status`、`swarm meta`、`swarm fs`、`hub ...`、`doctor`、`daemon`、`exec`、`open`、`search`、`get`
  等全部保持原有行为不变。

## 5. `packages/testlab` 解耦与 `test/` 清理

- 整目录移除 `test/` 下 7 个旧 Kubo/Pivot
  Docker 用例：`swarm-onboarding-publish`、`pivot-bridge-overlap`、`pivot-search-incremental`、`member-role-and-exclude`、`publish-cas-conflict`、`daemon-sync-assets`、`bundle-app-roundtrip`。
- 保留 `test/shell-smoke/` 与 `packages/testlab/`：
  - 从 `packages/testlab/package.json` 移除 `@ipab/variables-worker`
    devDependency；
  - 更新
    `packages/testlab/docker/prepare.mjs`、`docker/Dockerfile`、`docker/entry.mjs`、`docker/health.mjs`：移除 Kubo 下载/复制/PATH 注入与
    `variables-worker` / Wrangler 启动逻辑，使镜像成为纯净的离线 Node +
    `@ipab/cli` 测试容器镜像；
  - 更新 `packages/testlab/test/*`、`packages/testlab/README.md` 与
    `test/TEST_PLAN.md`，保持 `packages/testlab` 全部单测与 `test/shell-smoke`
    通过。

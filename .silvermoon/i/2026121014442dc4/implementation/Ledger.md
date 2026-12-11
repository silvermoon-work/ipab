# 实现记录（Ledger）：退役 `variables-worker` 与清理 CLI 旧 P2P / Kubo / Scope Variable 路径

## 实现内容（做了哪些东西）

1. **批次 A（commit `80defcf`）— 退役旧工作区、旧 Docker 用例并解耦 `testlab` 与
   `swarm-explorer`**：
   - 整目录移除 `bundles/variables-worker/`、`bundles/cf-tools/` 及 `test/`
     下 7 个旧 Kubo/Pivot
     Docker 用例（`swarm-onboarding-publish`、`pivot-bridge-overlap`、`pivot-search-incremental`、`member-role-and-exclude`、`publish-cas-conflict`、`daemon-sync-assets`、`bundle-app-roundtrip`）。
   - 清理 `vitest.config.ts`（移除 `cloudflare:workers`
     alias）、`pnpm-workspace.yaml`（移除无引用的
     `allowBuilds.workerd`、`@cloudflare/workers-types`、`wrangler`）、`packages/bundle/turbo.json`、`.github/workflows/release-validation.yaml`（移除
     `Prepare the pinned official Kubo archive` 步骤）并刷新 `pnpm-lock.yaml`。
   - 保留 `@ipab/bundle` 公开导出，将
     `packages/bundle/test/{protected-files,pointer}.test.ts`
     改为完全自包含测试。
   - 解耦 `packages/testlab/`（移除 `@ipab/variables-worker`
     依赖、Kubo/Wrangler 容器准备与启动逻辑，保留纯净离线 Node + `@ipab/cli`
     容器环境与 `test/shell-smoke`）。
   - 清理 `bundles/swarm-explorer/src/server/explorer.ts`，移除 `ScopeClient`
     旧 Scope Variable 回退分支，保留内置 `local` Swarm 与自托管 Hub
     Swarm 浏览。
2. **批次 B（commit `c2863d6`）— 彻底清理 `apps/cli` 旧 Kubo / Pivot / Scope
   Variable 路径**：
   - 整文件移除 9 个纯旧源文件：`kubo.ts`、`kubo-install.ts`、`kubo-peering.ts`、`kubo-peers.ts`、`kubo-release.ts`、`kubo-topology.ts`、`pivot-rpc.ts`、`pivot-service.ts`、`search-service.ts`。
   - 清理混合模块：`config.ts`（移除 `pointers.service`/`pointers.apiKey`
     并在读取既有配置时安全忽略残留
     `pointers.*`）、`doctor.ts`（完全零 Kubo）、`swarm.ts`、`swarm-observations.ts`、`swarm-fs-core.ts`、`content-provider.ts`、`swarm-envelope.ts`、`daemon-api.ts`、`daemon-client.ts`、`daemon-ui.ts`、`skills.ts`、`state.ts`、`cli.ts`（移除旧帮文/参数，对直接调用已退役旧命令返回清晰非零 Hub 迁移提示）。
   - 完整保留 `local` Swarm、自托管 Hub v1、Daemon MCP Server、App 宿主与 System
     Console。
3. **批次 C（commit `df26950`）— 同步退役与更新文档、Wiki 与 Skill**：
   - 移除 `docs/pointers-service.md` 及
     `wiki/{config,head,profile,approval}-variable.md`、`wiki/approval.md`、`wiki/request.md`。
   - 更新
     `README.md`、`CONTRIBUTING.md`、`docs/release-roadmap.md`、`wiki/{README,swarm,member}.md`、`skills/ipab/references/USAGE.md`。

## 测试用例变更记录

- **新增**：
  - `apps/cli/test/doctor.test.ts`：新增“安全忽略既有 `state.sqlite` 中残留
    `pointers.*` 配置”与零 Kubo 诊断断言。
  - `apps/cli/test/management.test.ts`：新增设置 `pointers.service`
    报错及直接调用已退役旧命令（`swarm create`/`approve`/`exclude`/`pivot`/`replicate`/`request`
    等）返回清晰 Hub 迁移错误的断言。
- **修改**：
  - `packages/bundle/test/{protected-files,pointer}.test.ts`（自包含化，解除对
    `bundles/variables-worker` 的引用）。
  - `packages/testlab/test/{lab,cli,docker,runtime}.test.ts`（移除 Kubo/Worker/Pivot 断言）。
  - `bundles/swarm-explorer/test/explorer.test.ts`（移除 `ScopeClient`
    旧分支断言）。
  - `apps/cli/test/`
    混合测试（`cli-guards-unit`、`commands-on-unixfs`、`content-provider`、`daemon-api*`、`doctor*`、`exec-output-access`、`local-swarm`、`management`、`mvp-contract`、`sources-unit`、`state-storage`、`swarm*`、`unixfs-tree`）：裁剪旧 Kubo/Pivot/Scope
    Variable 用例，保留全部 `local` Swarm 与 Hub 测试。
- **删除**：
  - `bundles/variables-worker/test/**`、`bundles/cf-tools/test/**`
    与 7 个旧 Docker 测试目录
    `test/{swarm-onboarding-publish,pivot-bridge-overlap,pivot-search-incremental,member-role-and-exclude,publish-cas-conflict,daemon-sync-assets,bundle-app-roundtrip}/**`。
  - `apps/cli/test/`
    下 10 个纯旧测试/mock 文件：`kubo.test.ts`、`kubo-release.test.ts`、`kubo-topology.test.ts`、`kubo-interruption.test.ts`、`kubo-pivot-e2e.test.ts`、`pivot-search.test.ts`、`pivot-service-e2e.test.ts`、`pointer-config.test.ts`、`swarm-envelope.test.ts`、`swarm-workflow-mocks.ts`。
- **提交 commit**：`80defcf`、`c2863d6`、`df26950`。

## 验证记录（验了哪些东西）

- **全仓门禁 `pnpm check`**（覆盖提交 `df26950`，含
  `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）：**全部通过，退出码
  `0`**（其中 `@ipab/cli:test-ci` 618 passed、`@ipab/bundle` 195
  passed、`@ipab/testlab` 118 passed、`@ipab/test-shell-smoke` 1
  passed、`@ipab/swarm-explorer` 57 passed）。
- **四项覆盖率门槛验证（`test-coverage`）**：
  - `@ipab/bundle`：195 passed，Stmts 96.31% / Branch 93.09% / Funcs 96.75% /
    Lines 96.63%（全部 ≥ 90%）。
  - `@ipab/swarm-explorer`：59 passed，Stmts 97.05% / Branch 91.06% / Funcs
    98.06% / Lines 98.99%（全部 ≥ 90%）。
  - `@ipab/test-shell-smoke`：2 passed，100% / 100% / 100% / 100%。
  - `@ipab/testlab`：全部 120 项非 Docker 单测通过（本机未启动 Docker
    Desktop，3 项 Docker Daemon `release-e2e`
    用例需在具备 Docker 引擎环境运行）。
  - `@ipab/cli`：全量 `test-coverage` 977/979 通过（2 处未改动 `release-e2e`
    文件 `app-authoring.test.ts` / `runtime.test.ts` 在 Windows V8
    coverage 注入下触发既有 5s/EBUSY 抖动，完整 `test-ci` 已通过）。
- **构建产物真机冒烟（`TC-08`）**：
  - `node apps\cli\dist\main.js --state-dir <clean-dir> --json doctor`：零 Kubo 检查项（仅
    `state`、`identity`、`swarm-registry`、`ipab-skill`）。
  - `node apps\cli\dist\main.js --state-dir <clean-dir> --json swarm list`：退出码
    `0`，返回默认 `local` Swarm 并零 Kubo 启动后台 daemon。
  - `node apps\cli\dist\main.js hub --help`：退出码
    `0`，完整输出自托管 Hub 子命令。
  - `node apps\cli\dist\main.js swarm create`：退出码
    `1`，返回清晰迁移提示（指引使用 `ipab hub` / `ipab swarm join` /
    `ipab swarm connect`）。

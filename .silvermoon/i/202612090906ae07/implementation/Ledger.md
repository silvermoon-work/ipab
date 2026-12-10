# 实现记录（Ledger）：Layer 0 最小内核 ABI 与通用 IPC 子通道（Phase 1）

> 对应 Idea：`202612090906ae07`。

## 实现内容（做了哪些东西）

- **交付 commit**：`af4d426`（`af4d426ae7c7ef50591f42fa2ec01851c96b8318`），`feat(app-sdk): implement Layer 0 minimal kernel ABI and generic IPC subchannels`。
- **新增包 `packages/app-sdk`（`@ipab/app-sdk`）**：
  - 零运行时依赖，提供 6 个正交 Layer
    0 原语：`abiVersion`、`appCid`、`capabilities`、`get`、`put`、`openChannel`（`src/index.ts`、`src/types.ts`）；
  - 独立 pre-v1 运行时适配器（`src/legacy-adapter.ts`）；
  - 共享协议辅助模块 `./protocol`（`src/protocol.ts`）；
  - 标准化错误类型
    `IpabAbiError`、扩展能力守卫（`IpabOpenSessionExtension`、`IpabRawBlockExtension`）与有界流读取工具
    `readBoundedStream`；
  - 配套包清单、构建配置与说明文档（`package.json`、`deliverable.yaml`、`tsconfig.json`、`tsconfig.build.json`、`README.md`）。
- **`apps/cli`
  全新干净运行时实现**（`apps/cli/package.json`、`apps/cli/src/{child,context,ipc,runtime,daemon-api,cli-daemon,daemon-session-registry}.ts`）：
  - 零 legacy 降级分支；
  - 将 `ContextHandler` 与 `ContextServer` 重构为命名选项对象；
  - 实现 `handshake`、`get`、单文件 CID `read`、规范 CIDv1 `link` 以及
    `ContextServer` JSON-RPC 2.0 通用子通道路由器；
  - 在 `cli-daemon.ts` 与 `daemon-api.ts` 中强制 `enableChannels: false` 边界；
  - 保持 Plan A 顶层旧版运行时兼容接口不变。
- **`bundles/cf-tools/src/main.ts`**：清理重复的全局 `ipab` 声明。
- **`pnpm-lock.yaml`**：同步新增 workspace 包 `@ipab/app-sdk` 依赖锁文件。

## 测试用例变更记录

- 新增（覆盖 `TC-01` ~ `TC-17`）：
  - `packages/app-sdk/test/exports.test.ts`
  - `packages/app-sdk/test/context.test.ts`
  - `packages/app-sdk/test/legacy-adapter.test.ts`
  - `packages/app-sdk/test/stream-and-protocol.test.ts`
  - `apps/cli/test/app-sdk-abi.test.ts`
  - `apps/cli/test/app-sdk-channel-e2e.test.ts`
- 修改（同步适配 `ContextHandler`/`ContextServer`
  命名选项与运行时签名的既有 CLI 测试 mock）：
  - `apps/cli/test/bundle-result-unit.test.ts`
  - `apps/cli/test/cli-daemon-branches.test.ts`
  - `apps/cli/test/cli-guards-unit.test.ts`
  - `apps/cli/test/context.test.ts`
  - `apps/cli/test/daemon-session-registry-branches.test.ts`
  - `apps/cli/test/entry.test.ts`
  - `apps/cli/test/system-console.test.ts`
- 删除：无。
- 提交 commit：`af4d426`（`af4d426ae7c7ef50591f42fa2ec01851c96b8318`）。

## 验证记录（验了哪些东西）

- `pnpm --filter @ipab/app-sdk test-coverage`：通过（22/22 用例通过；覆盖率 Statements
  `100%` / Branches `99.4%` / Functions `100%` / Lines `100%`）。
- `pnpm --filter @ipab/app-sdk lint-package`（`publint --strict`）：通过（`All good!`）。
- `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/app-sdk-abi.test.ts test/app-sdk-channel-e2e.test.ts`：通过（15/15 用例通过）。
- 仓库根 `pnpm check`（涵盖
  `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）：通过（52/52 任务全部成功，exit
  code `0`）。

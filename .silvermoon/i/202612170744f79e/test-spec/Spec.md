# 测试规格（索引）：普通 App 默认支持受限子会话嵌入

> Idea：`202612170744f79e`（`default-session-embed`）；阶段：`test-spec`。

## 公共测试环境与前置条件

- Node.js 版本符合仓库根目录 `.node-version`，使用 `package.json` 指定的 `pnpm`
  与既有 Vitest 配置运行测试；
- 除非用例显式说明，测试环境均**不设置** `IPAB_SESSION_EMBED_ALLOWLIST`
  环境变量；
- 自动化测试通过 `pnpm --filter @ipab/cli exec vitest run <test-file>`
  或仓库根级 `node scripts/check.mjs` 执行。

## 实现测试（自动化）

| 用例编号 | 用例名称                                                            | 详细规格                           | 目标测试文件 / 验证方式                                                                                                  |
| -------- | ------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `TC-01`  | 普通 App 零声明零白名单默认可用 `ipab.embed/v1`                     | [cases/TC-01.md](./cases/TC-01.md) | `apps/cli/test/daemon-api.test.ts`、`apps/cli/test/bundle-startup-perf.test.ts`                                          |
| `TC-02`  | 普通 App 升级产生新 CID 后嵌入能力持续可用                          | [cases/TC-02.md](./cases/TC-02.md) | `apps/cli/test/daemon-api.test.ts`                                                                                       |
| `TC-03`  | `builtin://console` 特权路径隔离与普通 App 禁止提权                 | [cases/TC-03.md](./cases/TC-03.md) | `apps/cli/test/daemon-api.test.ts`、`apps/cli/test/system-console.test.ts`、`apps/cli/test/qa-track3-boundaries.test.ts` |
| `TC-04`  | `scoped-app` 目标限制与运行时安全边界                               | [cases/TC-04.md](./cases/TC-04.md) | `apps/cli/test/qa-track3-boundaries.test.ts`、`apps/cli/test/daemon-embed-session.test.ts`                               |
| `TC-05`  | 裸 `/ui/r/` 强缓存与 `frame-src 'none'` 及非法 `?viewGrant=` 拒绝   | [cases/TC-05.md](./cases/TC-05.md) | `apps/cli/test/daemon-static-assets.test.ts`、`apps/cli/test/daemon-embed-http.test.ts`                                  |
| `TC-06`  | 启动期默认 `allowEmbedFrames` 与 `ipab.static` 联动吊销             | [cases/TC-06.md](./cases/TC-06.md) | `apps/cli/test/daemon-static-content.test.ts`、`apps/cli/test/daemon-static-assets.test.ts`                              |
| `TC-07`  | `ipab.yaml` 拒绝顶层 `capabilities` 并保留 `discovery.capabilities` | [cases/TC-07.md](./cases/TC-07.md) | `apps/cli/test/app-authoring-prebuild.test.ts`                                                                           |
| `TC-08`  | `app inspect` 移除 `embedCapability` 且兼容加载旧 Bundle            | [cases/TC-08.md](./cases/TC-08.md) | `apps/cli/test/swarm-directory.test.ts`、`apps/cli/test/bundle-startup-perf.test.ts`                                     |
| `TC-09`  | 子进程不再剥离 `IPAB_SESSION_EMBED_ALLOWLIST` 且清理旧策略依赖      | [cases/TC-09.md](./cases/TC-09.md) | `apps/cli/test/cli-daemon-branches.test.ts`                                                                              |

## 部署测试（端到端／手工）

| 用例编号 | 用例名称                                              | 详细规格                         | 目标验证方式                                                             |
| -------- | ----------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------ |
| `D-01`   | 仓库根级 `check` 全量质量门禁验证                     | [cases/D-01.md](./cases/D-01.md) | 仓库根级检查脚本（`typecheck`、`lint`、`format-check`、`test`、`build`） |
| `D-02`   | 构建后 CLI 默认嵌入与 `app inspect --json` 端到端冒烟 | [cases/D-02.md](./cases/D-02.md) | 构建后 `apps/cli` 产物 CLI 端到端实测                                    |

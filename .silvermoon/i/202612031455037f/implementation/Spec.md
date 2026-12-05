# 实现交付物台账

## 1. 实现提交

- **核心实现提交**：`24fc5e1c1f398f338d803ba45577175fffe278c1`
  (`feat(cli,ipfs-store): move CLI to thin 5-domain Daemon wrapper with lock-free retention and telemetry`)

## 2. 主要代码与文档改动

1. **`@ipab/ipfs-store`**（`packages/ipfs-store/src/{retention,store,configuration,index}.ts`）：
   - 将
     `retain`/`retainDirect`/`reconcile`/`reconcileDirect`/`stage`/`stageBatch`/`finish`/`importBatch`
     拆分为两阶段短临界区 + 锁外并发 `prepare`/写块；`reconcile`
     跳过其他 owner 已 `pinned` 根的重检。
   - `IpfsStore.withLocalSource` 共享父级 `Retention`
     协调器同时保留派生读源；新增 `singleProcessCoordination` 单所有者快速路径与
     `onCoordinationEvent`/`onSqlEvent`
     观测回调；修复等待者 abort 清理活跃队列竞态。
2. **`@ipab/cli`**（`apps/cli/src/{daemon,daemon-api,daemon-client,daemon-protocol,daemon-telemetry,daemon-ui,cli,cli-daemon,swarm,ipc,state,state-storage,pins,identity,swarm-files}.ts`）：
   - 实现 5 大顶级业务领域回环 HTTP
     API（`/v1/store/*`、`/v1/swarms/*`、`/v1/runs/*`、`/v1/host/*`、`/v1/daemon/*`），强制
     `Authorization: Bearer <token>`（存于受保护
     `swarm-daemon/endpoint.json`）与回环 Host/Origin 校验；`/health` 返回
     `api: "v1"`，检测到旧版 Daemon 时报 `DAEMON_VERSION_MISMATCH`。
   - 保持 Daemon 无隐式“当前 Swarm”状态，所有 Swarm API 强制显式传目标
     `swarm`（缺失返 400），`swarm use` 归并至
     `PUT /v1/host/config/swarm.default`。
   - 将 `cli.ts` 切换为薄包装层（仅 `--help`/`--version`/`doctor`/`daemon`
     及无状态本地 `build --no-import`/本地 `.car`
     `bundle inspect`/`config reset store.rpc` 豁免），所有业务命令（含 `local`
     Swarm 与 `daemon ui`）统一按需拉起本机 Daemon；`open`/`exec`
     由 CLI 本地宿主 `child.js` 并经 `/v1/runs/:runId/ipc` 桥接至 Daemon。
   - 新增 `DaemonTelemetry`（`AsyncLocalStorage`
     三层关联、SQLite 代理与字面量脱敏指纹、慢阈值环形缓冲及脱敏轮转
     `swarm-daemon/telemetry.log`）并整合至 Daemon 自带只读 WebUI（`/api/status`
     与 `/`）。
3. **文档同步**：更新
   `docs/agent-project.md`、`README.md`、`docs/local-swarm.md`。

## 3. 新增与修改的测试用例清单（提交 `24fc5e1c1f398f338d803ba45577175fffe278c1`）

- **新增**：
  - `packages/ipfs-store/test/retention-nonblocking.test.ts`：覆盖
    `TC-RET-01`、`TC-RET-02`、`TC-RET-03` 及等待者 abort 队列清理竞态回归（10
    tests）。
  - `apps/cli/test/daemon-telemetry.test.ts`：覆盖
    `TC-OBS-01`（SQL 指纹脱敏、三层关联、慢阈值、`telemetry.log`
    轮转、零业务库写入）。
  - `apps/cli/test/daemon-api.test.ts`：覆盖 `TC-API-01`–`04`、旧版 Daemon
    `DAEMON_VERSION_MISMATCH`、`POST /v1/daemon/shutdown` 与
    `IPAB_DAEMON_IDLE_TIMEOUT_MS`。
  - `apps/cli/test/daemon-autostart.test.ts`：覆盖
    `TC-API-05`（豁免命令不拉起、真实 `dist/main.js` 按需拉起 `config get` /
    `daemon ui` 与优雅停机）。
- **修改**：
  - `packages/ipfs-store/test/store.test.ts`：适配两阶段无锁 `prepare`
    后的锁排队测试断言。
  - `apps/cli/test/daemon-ui.test.ts`：补齐 `TC-OBS-02` 观测面板与安全头断言。
  - `apps/cli/test/open.test.ts`、`apps/cli/test/runtime.test.ts`、`apps/cli/test/swarm-workflow-daemon.test.ts`：适配薄 CLI +
    5 域 Daemon 架构。
  - `silvermoon/check-{commit,idea,project}/test/bundle.test.ts`：为测试内
    `runCli` 传入独立临时 `--state-dir`。

## 4. 本地验证事实（基于提交 `24fc5e1c1f398f338d803ba45577175fffe278c1` 代码）

- `pnpm --filter @ipab/ipfs-store test-coverage`：**PASS**（8/8 文件，62/62 用例；Statements
  `96.26%` / Branches `90.97%` / Functions `96.09%` / Lines `96.73%`）。
- `pnpm --filter @ipab/cli test-coverage`：**PASS**（64/64 文件，1025 passed / 1
  skipped / 0 failed；Statements `93.88%` / Branches `90.13%` / Functions
  `92.37%` / Lines `94.40%`）。
- `pnpm check`（含 `format-check`、`build`、`check-static`、`lint`、80/80
  `test-ci`）：**PASS**（将在 `git push origin main` 的 `pre-push`
  再次完整复核）。

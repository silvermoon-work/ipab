# 实现记录（Ledger）：Windows ACL 预检提速、多目录 Bundle 启动优化与嵌入超时契约修复

> Idea：`2026121610212a4e`（alias：`windows-acl-startup-embed-timeout`）。
> 上游：`test-spec`（`0a1d27c0241294c33074302b2667bb706d3adc5f`）。
> 实现提交：`85ba301de9f64120b41703589c9e9855a26b9b94`（`fix(bundle,cli): eliminate Windows ACL/startup bottlenecks and separate embed init timeout`）。

## 实现内容（做了哪些东西）

1. **无模块持久化 Windows PowerShell ACL
   Worker 与退出/EBUSY 护栏**（`packages/bundle/src/pointer/protected-files.ts`）：
   - 将 Windows 下
     `requireAccountOnly`、`requireAccountOnlyDirectory`、`requireAccountOnlyMany`、`protectAccountOnly`、`saveProtected`
     的每次 `execFile("powershell.exe")`
     改造为进程内懒启动、串行排队的单一持久化 `powershell.exe` Worker；
   - 固定系统级
     `cwd`（`SystemRoot || tmpdir()`）避免持有工作目录或测试临时目录引发 Windows
     `EBUSY`，剥离 `PSModulePath`，保持 `windowsHide: true`；
   - 采用零模块加载的制表符 + UTF-8
     Base64 路径帧协议（免疫特殊字符与命令注入），100% 保留原有
     `.NET System.Security.AccessControl` + `WindowsIdentity` 语义；
   - 队列清空后对子进程与 stdio 管道 `.unref()` 并启 15s 空闲自退；注册
     `process.once("exit")` 同步 `child.kill()`
     防止短命 CLI 退出遗留孤儿进程；异常退出、非法帧或超时严格 fail-closed 拒绝并自动清空实例按需重建。
2. **状态目录单趟预热受管私有子目录缓存与 ReparsePoint 护栏**（`apps/cli/src/state-storage-windows.ts`、`apps/cli/src/state-storage.ts`、`apps/cli/src/daemon.ts`）：
   - `windowsStateAccess` 保持前 4 参与 `boolean`
     返回值 100% 兼容，新增可选第 5 回调 `onVerifiedPrivateDirs`；
   - PowerShell 单趟校验对受管子目录（`swarm-daemon`、`runtime`、`logs`）显式核验非 ReparsePoint、目录类型、Owner
     === 当前用户 SID、所有有效规则均为当前用户 `FullControl` +
     `ContainerInherit,ObjectInherit`（`InheritanceFlags === 3`,
     `PropagationFlags === 0`），仅将全部通过者经 `verified-dir:<base64>`
     回传并写入 `private-parent-cache`；
   - `ensureDaemon` 创建 `daemon.log` 改为
     `secureNew(logfile, false, { inherit: true })`，消除多余一次
     `protectAccountOnly` 调用。
3. **根治 `validatedBundle` 逐块 `owner.retain` 放大并引入不可变
   `ValidatedAppCache`**（`apps/cli/src/space.ts`、`apps/cli/src/daemon-api.ts`）：
   - `validatedBundle()` 在完成 `await owner.retain([root], signal)` 后移除
     `openBundle` `resolveCid` 回调中对每个子块重复的
     `owner.retain([key])`（消除 O(N²) 子 DAG 重复遍历与数百次 SQLite
     `synchronous=FULL` fsync）；
   - 新增有界 LRU `ValidatedAppCache`（默认上限 16 项 / 32
     MiB），命中时必须先执行新 run 的 `await owner.retain([canonical], signal)`
     并返回防御性副本（新 `Set`、`Uint8Array.from(source)`、独立
     `capabilityDeclaration`），接入 `DaemonService.resolveScopedTarget()` 与
     `handleRunPrepare()` 消除同一 `appCid` 重复整包扫描；
   - `DaemonService.resolveOpenTargetForReuse` 与 `prepareRun` 支持透传外部
     `AbortSignal`。
4. **`ContextHandler`（`apps/cli/src/ipc.ts`）普通 Bundle 根缓存与目录受控并发读**：
   - 增加 `retainedRoots`、`retainedCids`、`verifiedDirectoryRoots`
     三组会话级缓存，消除普通 Content Bundle 每次 `get` / `read` 重复
     `openBundle(shallow)`、`owner.retain` 与根目录校验（失败绝不写入缓存）；
   - `operation === "get"`
     目录分支引入受控并发池（`DIRECTORY_ENTRY_READ_CONCURRENCY = 8`）并发读取子条目并严格保序、遵守 1
     MiB 响应上限与 `AbortSignal` 取消。
5. **`openEmbed` 分层超时预算、独立错误码 `EMBED_INIT_TIMEOUT`
   与确定性清理**（`apps/cli/src/daemon-embed-session.ts`、`apps/cli/src/daemon-session-registry.ts`、`docs/open-app.md`）：
   - 保持 `DEFAULT_EMBED_LIMITS_CONFIG` 全部 8 个字段与默认值不变（兼容 `TC-E01`
     与 `@ipab/mcp-apps-sdk`）；
   - `EmbedRegistryHost` 新增可选
     `getStartupTimeoutMs?(): number`（`SessionRegistry` 返回
     `this.startupTimeoutMs`）；`EmbedSessionManager` 支持可选第 3 参
     `{ spawnOpenTimeoutMs?: number }`：`kind: "session"` 使用
     `initHandshakeTimeoutMs`（默认 `8_000 ms`），`kind: "target"` 使用
     `spawnOpenTimeoutMs ?? Math.max(initHandshakeTimeoutMs, startupTimeoutMs + initHandshakeTimeoutMs)`（默认
     `23_000 ms`）；
   - 新增错误码 `EMBED_INIT_TIMEOUT`（JSON-RPC `-32000` 映射，附
     `timeoutMs`/`kind`），严格与 `EMBED_REVOKED` 解耦且吊销优先；
   - 全链路透传 `AbortSignal` 至
     `resolveOpenTargetForEmbed`、`spawnOpenTargetForEmbed`、`prepareRun` 与
     `launchDaemonSession`，并在 `inFlightOpenByKey`
     维护等待者引用计数，确保单父超时即时终止子进程并释放配额槽位、多父合并等待不误杀健康同伴、延迟落定孤儿临时子会话确定性
     `embed_parent_cleanup`；
   - 同步更新 `docs/open-app.md` 错误码与超时契约说明。

## 测试用例变更记录

- 新增：
  - `apps/cli/test/bundle-startup-perf.test.ts`：覆盖 `TC-05`（`validatedBundle`
    仅根保留与 GC 完整性）、`TC-06`（`ValidatedAppCache`
    独立所有权/防御性副本/LRU）、`TC-07`（`ContextHandler`
    普通 Bundle 根缓存与 fail-closed）、`TC-08`（目录 8 并发读取保序与取消）、`TC-12`（12
    MB / 46 目录 /
    140 文件单根自闭环 Bundle 真实 Daemon 启动回归）、`TC-13`（第三方
    `IPAB_SESSION_EMBED_ALLOWLIST` 冷启动 `embed_open` → `embed_rpc` → `save`
    `retainedBundleCid` 回流 + 真实超时 `EMBED_INIT_TIMEOUT` vs 真实吊销
    `EMBED_REVOKED`）；
  - `packages/bundle/test/protected-batch.test.ts`：新增
    `TC-01`（单持久化 Worker 复用、固定系统级 `cwd`、剥离
    `PSModulePath`、特殊字符/Unicode Base64 帧、空闲 `.unref()`）与
    `TC-02`（Worker `ERR` / 崩溃 fail-closed 与自动重建）；
  - `apps/cli/test/state-storage-platform.test.ts` &
    `apps/cli/test/state-storage.test.ts`：新增 `TC-03`（`onVerifiedPrivateDirs`
    仅缓存已知通过核验的受管子目录，真实 Windows 预热 `swarm-daemon` 缓存）；
  - `apps/cli/test/daemon-embed-session-boundaries.test.ts`：新增
    `TC-09`（分层超时预算与
    `spawnOpenTimeoutMs`）、`TC-10`（`EMBED_INIT_TIMEOUT` vs `EMBED_REVOKED`
    与 JSON-RPC `-32000`
    通道编码）、`TC-11`（超时释放配额、延迟落定孤儿回收、多父合并等待不误杀同伴）。
- 修改：
  - `packages/bundle/test/protected-files.test.ts`：适配持久化 `spawn`
    Worker 契约并验证 4 次操作复用 1 个 Worker；
  - `apps/cli/test/daemon-embed-session.test.ts`：`Issue #5` Case
    A 断言兼容启动期即时中止删除未就绪孤儿会话（`snap === null || snap.status === "finished"`）。
- 删除：无。
- 提交 commit：`85ba301de9f64120b41703589c9e9855a26b9b94`。

## 验证记录（验了哪些东西）

1. **仓库根级全量门禁 `pnpm check`**（包含 commit `85ba301d` 最终代码）：
   - `prettier --check .`：通过；
   - `turbo run build`（7/7 包）：全部通过；
   - `turbo run lint-package`（`publint --strict`，7/7 包）：全部通过；
   - `tsc --noEmit` + `turbo run typecheck`（7/7 包）：全部通过；
   - `eslint . --max-warnings=0`：0 errors，0 warnings；
   - `turbo run test-ci`（全量 unit/mock 套件，`@ipab/cli` 85 passed files / 965
     passed tests，0 failed）：全部通过（14/14 Turbo tasks successful）。
2. **Windows 真实环境专项与端到端性能回归**：
   - `pnpm --filter @ipab/bundle exec vitest run --root . --config ../../vitest.config.ts test/protected-files.test.ts test/protected-batch.test.ts`：2
     files / 9 tests passed；
   - `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/state-storage.test.ts test/bundle-startup-perf.test.ts`：2
     files / 20 tests passed（含 14 个真实 Windows NTFS ACL 端到端安全测试与
     `TC-05`–`TC-08`、`TC-12`、`TC-13`）。
3. **本机 Windows（Node `v26.13.1`）优化前后实测对比**：
   | 指标                                                      |                                     优化前实测 |                                优化后实测 |             提升 |
   | --------------------------------------------------------- | ---------------------------------------------: | ----------------------------------------: | ---------------: |
   | 受保护文件热校验（`requireAccountOnly*`）                 |                              `400–597 ms` / 次 | **`0.70–0.98 ms`** / 次（单 Worker 复用） |        **~500×** |
   | `writePrivate(swarm-daemon/sessions.json)`（预热后）      |                                      `~425 ms` |     **`10.62 ms`**（零 `powershell.exe`） |         **~40×** |
   | 12.7 MB / 46 目录 / 140 文件 `validatedBundle`            |                     `4,883 ms`（218 条 roots） |                 **`821 ms`**（1 条 root） |         **5.9×** |
   | 12.7 MB / 46 目录 / 140 文件真实 Daemon `openSession`     |                     **>15,000 ms（超时失败）** |              **`1,936 ms`**（远低于 15s） | **彻底消除超时** |
   | 第三方 `IPAB_SESSION_EMBED_ALLOWLIST` 冷启动 `embed_open` | **9,400–11,000 ms（8s 触发 `EMBED_REVOKED`）** | **`228 ms`**（二次命中缓存 **`182 ms`**） | **>40×，零超时** |

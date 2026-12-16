# 需求规格：修复 Windows 下状态存储 ACL 预检、多目录 Bundle 启动性能与嵌入握手超时误报

> Idea：`2026121610212a4e`；alias：`windows-acl-startup-embed-timeout`。
> 前置基础：Idea `20261214012076fc`（`embedded-app-session`）与 Idea
> `20261215092125f4`（`open-app-session-embed`）。
> 触发来源：`silvermoon-work/ipab-incubator` 中 `@ipab/tower-app` v2 在 Windows
> 开发机（i9-10900X，CPU 空闲，Node 26，`@ipab/cli@0.1.0-rc.25`）上的部署验收。

## 问题背景

在 Windows 开发机上对 `@ipab/cli@0.1.0-rc.25` 的第三方 `session.embed`
嵌入能力与单根自闭环 Content Bundle（如 `tower-hetero-demo.car` /
`tower-hetero-reeval.car`）进行实测验收时，稳定复现两处阻断性超时，导致多目录自闭环
Bundle 打开失败且第三方嵌入式 App 会话在 Windows 上完全不可用：

1. **阻塞 1 · 15s Open App 启动超时（`DEFAULT_STARTUP_TIMEOUT_MS = 15_000`）**：
   - 打开 12.5 MB / 140 文件 / 46 目录（即使裁剪掉 `source/` 至 42 文件 / 24
     目录）的单根自闭环 Content Bundle 时，尽管目标 `app.cjs` 单独执行仅耗时
     `1.39s`，但在 Daemon 下稳定触发
     `Error: Starting open app for session <uuid> timed out after 15000ms.`；
   - 即便仅启动单个轻量内置/第三方 Open App（如 `@ipab/open-note`），在 Windows
     上单次冷启动也需耗时 `9.4s–11.0s`。
2. **阻塞 2 · 8s 嵌入握手超时并被误报为
   `EMBED_REVOKED`（`initHandshakeTimeoutMs = 8_000`）**：
   - 在隔离 `--state-dir` Daemon 配置
     `IPAB_SESSION_EMBED_ALLOWLIST=<towerAppCid>` 后，父会话已确认取得
     `session.embed` 权限（双锁授权通路正常）；
   - 但父会话调用 `embed_open` 拉起任意子 Open App（`@ipab/open-note`、
     `@ipab/uml-editor`、`@ipab/weekly-draft-editor`，含暖机重试）时，因 Windows
     子 App 冷启动需 `9.4s–11.0s`，在约 `8.5s` 时即被硬编码的 8s
     定时器中止，并返回
     `{ code: "EMBED_REVOKED", message: "Embedding scope was revoked." }`。

### 结合当前 `silvermoon-work/ipab` 源码核实后的四处真实根因

经逐文件核查当前主干源码，上述两处阻断由以下四项叠加根因共同引发：

1. **Windows ACL 校验与保护路径高频拉起
   `powershell.exe`（且存在动态编译与缓存盲区）**：
   - `apps/cli/src/state-storage-windows.ts` 中的 `windowsStateAccess()`
     通过 `execFileSync("powershell.exe", ...)` 同步拉起 Windows PowerShell
     执行 ACL 校验与修复；当 `prepare` 需要修复根目录 ACL 时，脚本还通过
     `Add-Type -TypeDefinition` 现场编译内联 C#（拉起 `csc.exe`），随后
     `apps/cli/src/state-storage.ts` 又递归调用 `access(..., true)`
     第二次同步拉起
     `powershell.exe`；`verifyStateStorage`（同时被 `config-secret.ts` 导出并被
     `doctor.ts` 调用）亦同步阻塞于此。
   - `packages/bundle/src/pointer/protected-files.ts` 中的
     `requireAccountOnly`、`requireAccountOnlyDirectory`、`requireAccountOnlyMany`、
     `protectAccountOnly`、`saveProtected` 在 Windows 下同样各自拉起
     `powershell.exe` 进程。
   - `apps/cli/src/daemon.ts`（`ensureDaemon` 依次准备
     `stateDir`、`swarm-daemon`、
     `launch`、`operation.sqlite`、`daemon.log`）以及
     `apps/cli/src/daemon-session-registry.ts`（`persist()` 通过 `writePrivate`
     写入 `<stateDir>/swarm-daemon/sessions.json`）会连续触发上述路径；其中
     `state-storage.ts` 仅将根 `stateDir` 写入 `private-parent-cache.ts`，未覆盖
     `swarm-daemon`
     等受管子目录，导致进程内缓存命中率不足、冷启动阶段反复触发数秒级
     PowerShell 进程开销。
2. **`validatedBundle` / `loadApp` 在已保留根 DAG 后仍对每个子块串行重复
   `owner.retain`**：
   - `apps/cli/src/space.ts` 中 `validatedBundle()` 先以 `shallow: true`
     打开一次
     Bundle，再调用 `await owner.retain([root], signal)`
     递归保留整棵 DAG，随后在完整
     `openBundle(cid, { resolveCid })` 回调中又对 `prepareContent()` 和
     `index()`
     遍历到的**每一个子块**再次串行调用 `await owner.retain([key], signal)`。
   - `apps/cli/src/history.ts` 的 `Ownership.retain()`
     对每个新 CID 均执行 SQLite
     读写（`state.sqlite` 启用了 `PRAGMA synchronous=FULL`）与 retention
     协调落盘。对含 24–46 目录、42–140 文件的自闭环 Bundle（及含静态资源的多块 App
     Bundle），该逻辑触发数十至数百次串行同步 fsync 与子 DAG 保留操作，在 Windows
     NTFS 上耗时放大数秒至十余秒；且嵌入打开链路中 `resolveScopedTarget` 与
     `handleRunPrepare` 还会对同一目标/App 重复触发 `validatedBundle` /
     `loadApp`。
3. **IPC 侧 VFS `get` / `read` 路径在多目录 Bundle 遍历中重复解析与串行读取**：
   - `apps/cli/src/ipc.ts` 中 `ContextHandler.retainIfNotShallowRoot()` 仅将 v7
     Swarm 根缓存至 `shallowRoots`，对普通 Content
     Bundle 根未缓存已判定/已保留结果，
     导致 App（如 `@ipab/open-sdk` 的 `listBundleFiles()` 逐目录调用 `get`
     及逐文件调用
     `read`）发起的**每一次** `get`（24–46 次）与 `read`（42–140 次）IPC
     请求都重复执行 `openBundle(root, { shallow: true })` 与
     `owner.retain([root])`
     查询。
   - `ContextHandler` 处理目录 `get` 时，对目录下每个子条目串行执行
     `await this.store.read(entry.cid)`（含文件打开与 SHA-256 校验），进一步放大多目录
     Bundle 初始化阶段的总时延。
   - 注：`@ipab/open-sdk` 源码位于独立仓库
     `silvermoon-work/ipab-sdk`（本仓仅作为
     `devDependency` 消费），因此本仓需优先彻底消除 Host/IPC/Bundle
     校验侧的放大开销，并评估协议或接口层面是否需要与 SDK 侧配合。
4. **`embed_open` 超时预算与子 App 冷启动预算倒挂，且超时被误报为
   `EMBED_REVOKED`**：
   - `apps/cli/src/daemon-session-registry.ts` 定义单次 Open App 启动超时
     `DEFAULT_STARTUP_TIMEOUT_MS = 15_000`，但
     `apps/cli/src/daemon-embed-session.ts`
     中 `DEFAULT_EMBED_LIMITS_CONFIG.initHandshakeTimeoutMs = 8_000`
     却被直接套在
     `EmbedSessionManager.openEmbed()` 整个 `openReserved()`
     流程外层——该流程涵盖目标解析
     （含 `validatedBundle` +
     `loadApp`）、冷启动派生子进程（`spawnOpenTargetForEmbed`）、
     下游 MCP 连接与工具/资源发现以及 `fetchViewHtml`。只要冷启动子 App 耗时超过
     8s，即使仍在 15s 启动预算内，也必然被 `openEmbed` 提前截断。
   - 更关键的是，`openEmbed()` 中
     `setTimeout(cancel, this.limits.initHandshakeTimeoutMs)`
     直接复用父作用域撤销的 `cancel()` 回调，超时后无差别拒绝为
     `EmbedSessionError("EMBED_REVOKED", "Embedding scope was revoked.")`。这将「启动/握手超时」
     与「权限/作用域吊销」混为一谈，误导调用方与 SDK 将超时当作终态权限吊销而放弃恢复或难以排障。

## 目标与预期结果

1. **消除 Windows 状态目录与受保护文件 ACL 校验的 `powershell.exe`
   性能瓶颈，且不降级安全基线**：
   - 在完全保留既有安全不变量（专属账户唯一控制、禁止符号链接/重解析点、禁止共享目录误改权限、
     fail-closed）的前提下，根治 `state-storage-windows` 与
     `@ipab/bundle/pointer/protected-files` 在 Windows 上高频拉起
     `powershell.exe`
     （以及现场 C# 编译）造成的数秒级延迟；
   - 完善 Daemon 与 CLI 进程内对已验证私有目录（含 `swarm-daemon`
     等受管子目录）的复用策略，
     消除常规会话启动与 `sessions.json` 持久化中的冗余外部 ACL 检查。
2. **大幅降低单次 Open App 启动与多目录自闭环 Bundle 初始化耗时**：
   - 消除 `validatedBundle` / `loadApp` 在已保留根 DAG 后逐块重复 `owner.retain`
     引发的大量 SQLite
     fsync 与重复保留，并避免同一打开/嵌入流程中对同一不可变 CID
     做无谓的重复整包校验；
   - 消除 `ContextHandler`（`ipc.ts`）对普通 Content Bundle 每次 `get` / `read`
     重复执行 `openBundle(..., { shallow: true })` 与重复 `owner.retain`
     的冗余开销，
     并优化目录遍历路径吞吐，使 24–50 目录、40–150+ 文件的自闭环 Content Bundle
     与单次 Open App 冷启动在 Windows 上均能快速就绪并保有充足超时余量。
3. **理顺启动与嵌入打开超时契约，并严格区分「超时」与「吊销（`EMBED_REVOKED`）」语义**：
   - 使 `embed_open`（含冷启动 `ephemeral_spawn` 子会话）与
     `DEFAULT_STARTUP_TIMEOUT_MS` 之间的超时分层和预算逻辑自洽，不再出现 8s
     一刀切截断 15s 冷启动的倒挂；
   - 当嵌入打开或握手阶段发生超时时，返回独立、明确、可诊断的超时错误码与错误信息，不再误报
     `EMBED_REVOKED`；同时确保超时中止后，已预留的配额槽位、待决状态与临时子会话均确定性清理无泄漏；
   - 真实吊销场景（父会话关闭、嵌入通道断开、权限失效、附件解绑或 token 过期后重放）仍严格保持
     `EMBED_REVOKED`。
4. **建立 Windows 及跨平台端到端性能与第三方 `session.embed` 回归验证**：
   - 验证在 Windows 隔离 `--state-dir` Daemon 配置
     `IPAB_SESSION_EMBED_ALLOWLIST`
     后，第三方容器 Open App 能稳定、快速地完成多目录自闭环 Bundle 打开，以及
     `embed_open`（冷启动与复用）→ `embed_rpc` → 子 Editor `save`
     新版本回流父会话的完整闭环。

## 范围与非目标

### 本次范围

- **Windows ACL 与私有目录预检优化**：`apps/cli/src/state-storage-windows.ts`、
  `apps/cli/src/state-storage.ts`、`apps/cli/src/private-parent-cache.ts`、
  `apps/cli/src/identity.ts`、`apps/cli/src/swarm-files.ts`、`apps/cli/src/daemon.ts`，
  以及 `packages/bundle/src/pointer/protected-files.ts`；
- **Bundle 校验、块保留与 IPC VFS 遍历性能修复**：`apps/cli/src/space.ts`、
  `apps/cli/src/ipc.ts`、`apps/cli/src/daemon-api.ts`、`apps/cli/src/history.ts`
  及必要时 `packages/bundle` 内与目录遍历相关的配合改动；
- **启动与嵌入超时契约及错误码语义修复**：`apps/cli/src/daemon-session-registry.ts`、
  `apps/cli/src/daemon-embed-session.ts`、`apps/cli/src/daemon-api.ts`、
  `apps/cli/src/daemon-browser-host.ts` 及相关协议/文档（如
  `docs/open-app.md`）；
- **自动化与端到端回归测试**：覆盖 Windows ACL 正/负向安全回归、多目录自闭环
  Bundle 打开与目录遍历性能、嵌入超时 vs `EMBED_REVOKED`
  错误码区分与资源回收、以及
  `IPAB_SESSION_EMBED_ALLOWLIST` 下第三方父 Open App 嵌入子 Open
  App 端到端闭环。

### 明确非目标

- **绝不弱化或绕过 Windows ACL 安全语义**：不得通过跳过权限验证、放宽为非
  account-only 权限、忽略符号链接/重解析点或静默更改共享目录权限来换取性能；
- **不直接修改外部仓库代码**：`@ipab/open-sdk` 归属 `silvermoon-work/ipab-sdk`，
  `@ipab/tower-app` 归属 `silvermoon-work/ipab-incubator`，System
  Console 等应用归属
  `silvermoon-work/ipab-apps`。本 Idea 仅修改 `silvermoon-work/ipab`
  内核仓；若调研发现需 SDK 侧配套优化（如并发/批量列目录），仅形成接口说明或后续协作事项，不跨仓改动代码；
- **不改变既有 `session.embed` 授权与隔离底线**：不放松
  `IPAB_SESSION_EMBED_ALLOWLIST` 双锁门禁、`scoped-app` 与 `privileged-console`
  边界、防环/防自嵌入、`readOnly` 写拦截与 `frame-src` CSP 隔离；
- **不做无关架构重写**：不更换底层存储引擎、SQLite 架构或重构无关 CLI 子命令。

## 验收标准

1. **Windows ACL 性能与安全不变量双达标**：
   - Windows 上状态目录初始化/校验及受保护文件读写（含隔离 `--state-dir`
     启动 Daemon
     与 `SessionRegistry.persist()`）不再在常规会话启动与持久化路径上反复拉起
     `powershell.exe` 导致数秒阻塞；
   - 既有与新增的全部安全负向测试（非当前账户所有、存在多余 Allow
     ACE、根目录未保护继承、
     符号链接/重解析点、意外条目、共享目录拒绝改权）100% 维持 fail-closed 拦截。
2. **多目录自闭环 Content Bundle 与单次 Open App 在 Windows 上稳定快速启动**：
   - 在 Windows 上冷启动轻量 Open App（如 `@ipab/open-note`
     等价夹具）以及打开包含
     24–50 个嵌套目录、40–150+ 个文件的自闭环 Content Bundle 时，消除
     `validatedBundle` 逐块 `owner.retain` 放大与 `ContextHandler` 重复
     `openBundle(shallow)` 开销，启动就绪耗时大幅降低且稳定远低于
     `DEFAULT_STARTUP_TIMEOUT_MS`，不再复现 `15000ms` 启动超时；
   - Bundle 完整性校验、DAG 块保留（retention）正确性与 `AbortSignal`
     取消语义保持不变。
3. **嵌入打开（`embed_open`）超时预算自洽且错误码语义准确**：
   - `embed_open` 拉起需冷启动的子 Open App 时，超时预算与单次 Open App
     启动预算自洽衔接，不再因 8s 倒挂截断合法冷启动；
   - 嵌入初始化/打开超时明确返回独立超时错误码与可读诊断信息，不再误报
     `EMBED_REVOKED`；真实吊销/解绑/父关闭场景继续严格返回 `EMBED_REVOKED`；
   - 无论因超时还是因吊销中止
     `embed_open`，均能确定性释放待决配额、取消进行中操作并清理孤儿临时子会话。
4. **第三方 `session.embed` Windows 端到端闭环与仓库门禁全部通过**：
   - 在 Windows 隔离 `--state-dir` Daemon + `IPAB_SESSION_EMBED_ALLOWLIST`
     环境下，第三方容器 Open App 端到端完成 `embed_open`（含冷启动）→
     `embed_rpc` →
     子 Editor `save` 回流父会话验证，全部稳定通过；
   - 相关文档与测试同步更新，仓库根级门禁 `pnpm check` 绿色通过。

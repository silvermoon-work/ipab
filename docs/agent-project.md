# Project Guidelines

本文件补充 [AGENTS.md](../AGENTS.md) 的 IPAB 核心仓项目约定（`AGENTS.md`
仅接受获批的整版标准文件或获明确授权的标准例外，其余项目特定差异仅在本文件中
维护）。早期已退役架构（Scope / Variable / Pivot / 托管 Kubo P2P
/ 旧 5–10 包与历史 RC 流水账）已归档于
[`docs/archive/`](archive/README.md)。

## 2026-12-20 更新：0.3.0 演进线（L0 `ipab-kernel` + L1 宿主壳）

- **L0 / L1 双层宿主定位**：
  - **L0（`ipab-kernel`）**：接入 `@ipab/kernel@0.3.0` 与
    `@ipab/kernel-client@0.3.0`，由 `apps/cli` 按 `--state-dir` 托管拉起并负责
    单机单树内容面（`KernelClient.content.*` 与 `/v1/content/{file,car}`）、
    Trust 权威评估（含强类型 `trust.changed` SSE 事件推送）与子进程会话运行期
    （统一单一 5 秒 `session.stop` 退出窗口）。
    `@ipab/bundle-builder` 的 `encodeBundleCar` 已对齐 `ipab-kernel` ABI §4.1
    （`reduceSingleLeafToSelf: false`、`shardSplitThresholdBytes: 262_144`），
    并由 Golden Vectors 测试守护字节级一致性。
  - **L1 宿主壳（`apps/cli`）**：通过本地 UDS / Windows Named Pipe（零 TCP、
    零 Web 宿主、零 Bearer Token）对外提供统一语义化 `HostApi`（`host-api.ts` /
    `l1-host-api.ts`）与受管本地 IPC 控制面（`l1-ipc-routes.ts` /
    `l1-ipc-stream.ts` / `l1-ipc.ts`），CLI 各命令与 18 工具 stdio MCP 控制壳
    统一经单一 `WorkbenchClient`（`workbench-client.ts`，支持 `--remote NAME`
    显式选路且与 `--state-dir` 互斥）访问本地受管内容面（snapshot / inspect /
    list / probe / commit / File & CAR 流式上传下载）、独立 SSE 事件透传
    （`kernel-event-source.ts` `/v1/events`）、独立 7 表 SQLite 存储
    （`l1-store.ts`）、Kernel Watchdog（`l1-watchdog.ts`）、Trust 止损
    监控（`l1-trust-monitor.ts`）、Snapshot/Cursor 对账器（`l1-reconciler.ts`）、
    仿 `systemd` 常驻服务编排（`l1-service-manager.ts`）、仿 `ActivityManager`
    无 UI 会话治理（`l1-activity-manager.ts`）、版本 CAS `Handoff Note`
    （`l1-handoff-note.ts`）、扁平配置与只读诊断（`config.ts`，`gateway.enabled`
    默认 `false`）、可选隔离 `GatewayController`
    生命周期槽（`gateway-controller.ts`，
    默认零网络监听）与三平台只读 OS 托管配置生成器（`l1-os-service.ts` /
    `ipab host service-spec`，覆盖 macOS `launchd`、Linux `systemd --user`
    与 Windows SCM）。
- **依赖剥离与边界收口**：
  - 已从 `apps/cli` 彻底剥离 `skill`（`skills@1.9.1`）、`template`
    （`liquidjs`）与 `app-authoring`/`prebuild`（`esbuild`），并清理
    `packages/bundle` 的 `swarmRootType` / `SWARM_ROOT_SCHEMA_CID` 四路径
    硬编码（移除 `@ipab/bundle/swarm-state` 导出）。
  - `@ipab/bundle` 与 `scripts/package-smoke.mjs` 已解除对 `@ipab/ipfs-store`
    与 `@ipab/hub-protocol` 的依赖；旧自托管 Hub 与 TypeScript Store
    （`@ipab/hub`、`@ipab/hub-protocol`、`@ipab/ipfs-store`）已退出主仓源码与
    npm 交付。保留 Rust `ipab-store`（L0 `ipab-kernel`）、Kernel ABI、
    `@ipab/bundle` 与 `@ipab/bundle-builder`；下游生态脱离与既有存量 Hub
    服务下线均未因主仓退出自动完成，且可选 Host Gateway 与独立 Sync App 均未在
    此次退役中实现。
  - 已移除旧 TS 回环 HTTP Daemon、草稿/Checkpoint 协商代管及 Web/Console
    特权宿主模块。
- **授信止损与发版说明**：
  - `l1-trust-monitor` 正式基于 `@ipab/kernel@0.3.0` 的强类型 `trust.changed`
    SSE 事件实现实时失信止损（含游标续传与 `409 events.invalidCursor` 缺口
    重扫），并保留 30 秒全量复核。
  - **0.3.0 演进线暂不提前修改包版本号发版**，待全量端到端验收闭环后再按
    `release/*` 流程统一对齐版本号发版。

## 1. 仓库边界与 6 包交付清单

本仓（`silvermoon-work/ipab`）严格定位为 **L1 Host
Daemon（`@ipab/host`）及其访问层（`@ipab/host-client`、`@ipab/cli`
及未来可选 Gateway）**，workspace 为 `apps/*` 与 `packages/*`，0.3.0 阶段交付
**6 个公开 npm 包**（根包保持 `private: true`）：

**长期协议与仓库分工原则（协议跟随能力提供方）**：

- **子进程传输 ABI 归
  `ipab-kernel`**：L0 内核（`ipab-kernel@0.3.0`）仅提供透明 NDJSON 子进程传输通道，其传输 ABI 由
  `ipab-kernel` 定义并演进；
- **上层宿主与 App 协议归本仓（Host）**：当前 Host
  API（`packages/host-client/src/host-api.ts`）以及未来若 Host 提供 Open /
  MCP 等上层 App 协议能力，相关协议定义均归属本仓；
- **`ipab-sdk` 只消费契约，不拥有协议定义**：`silvermoon-work/ipab-sdk`
  负责承接开发者脚手架模板（`extract/templates/*`）与面向契约的 SDK 封装，不拥有任何底层或上层协议定义。

| 分类                      | 目录                      | 包名                   | 角色与 0.3.0 后去向                                                                                                                                                                                                                   |
| ------------------------- | ------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1 核心（长期留仓）**   | `packages/host`           | `@ipab/host`           | 本机 L1 宿主运行期、L0 `ipab-kernel` 托管、SQLite/IPC 服务端与可选内置 mTLS Gateway 槽                                                                                                                                                |
| **L1 核心（长期留仓）**   | `packages/host-client`    | `@ipab/host-client`    | 零运行期依赖 L1 本地 IPC 客户端、Host API 契约、端点派生与用户配置工具                                                                                                                                                                |
| **L1 私有内嵌（不发布）** | `packages/gateway`        | `@ipab/gateway`        | `private: true` 可选 TLS 1.3 mTLS Gateway 服务端、远端传输与 P-256 身份管理；编译期嵌入 `@ipab/host`（`#gateway`）与 `@ipab/cli`（`#gateway-client` / `#gateway-identity`），默认关闭零监听                                           |
| **L1 核心（长期留仓）**   | `apps/cli`                | `@ipab/cli`            | 客户端 CLI / MCP 控制桥（`ipab`，支持 `--remote NAME`、`gateway status/identity`、`remote add/list/remove/test`，零 `@ipab/kernel` 直接依赖）                                                                                         |
| **0.3.0 暂留待抽离**      | `packages/bundle`         | `@ipab/bundle`         | 离线 UnixFS Artifact Bundle 校验、DAG-CBOR 纯类型编码、卡片预览与 SVG；0.3.0 后计划抽离至 `silvermoon-work/ipab-bundle`                                                                                                               |
| **0.3.0 暂留待抽离**      | `packages/bundle-builder` | `@ipab/bundle-builder` | 确定性有界 UnixFS Bundle / Schema CAR 构建器；0.3.0 后计划抽离至 `silvermoon-work/ipab-bundle`                                                                                                                                        |
| **0.3.0 暂留待迁移**      | `packages/app-protocol`   | `@ipab/app-protocol`   | 零运行期依赖的 Kernel ABI 1.0.0 §5.1–§5.2 子进程 stdin/stdout 纯协议原语包（`Down`/`Up` 帧、128 KiB / 64 KiB 限长编解码、`IPAB_KERNEL_ENDPOINT`、`argv` 校验与最小回调契约）；0.3.0 后计划迁入 `ipab-kernel`（**不迁往 `ipab-sdk`**） |

- **非 npm 待抽离资产暂存区（`extract/`）**：原根级 `templates/*`（→
  `ipab-sdk`）、`examples/*`（→ `ipab-bundle`）与
  `experiments/mcp-apps-probe`（→ `ipab-testlab`）已统一迁入
  [`extract/`](../extract/README.md)；该目录**不是** pnpm
  workspace 成员，也不随主仓 npm 发布。

跨仓与离线构建边界：

- **Layer 0 ABI 与 L0/L1 边界隔离**：
  - `@ipab/host-client` **零运行期依赖**（零 `@ipab/kernel`、零
    `@ipab/kernel-client`、零 `@ipab/host`）。
  - `@ipab/host` 是仓内**唯一持有 `@ipab/kernel` 与 `@ipab/kernel-client`
    生产依赖**的包，并通过 `@ipab/host/gateway` 暴露可选内置 `GatewayController`
    边界（默认关闭、零网络监听）。
  - `@ipab/cli` 生产仅通过 `workspace:*` 依赖
    `@ipab/app-protocol`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/host-client`、`@ipab/host`，**零
    `@ipab/kernel` / `@ipab/kernel-client` 直接生产依赖**，也**零
    `@ipab/ipfs-store` / `@ipab/hub-protocol` / `@ipab/hub`
    生产依赖**，也不生产依赖 App SDK、`skills`、`liquidjs` 或
    `esbuild`（`@ipab/bundle` 亦零 `@ipab/ipfs-store` 依赖）。
    `@ipab/app-sdk` 等上层 SDK 包由
    [`silvermoon-work/ipab-sdk`](https://github.com/silvermoon-work/ipab-sdk)
    维护。
- **独立生态仓**：离线 Docker Testlab 位于 `silvermoon-work/ipab-testlab`；
  领域生态位于 `silvermoon-work/silvermoon`、`ipab-slides`、`ipab-incubator`。
- **旧包退役边界**：`@ipab/hub`、`@ipab/hub-protocol`、`@ipab/ipfs-store` 已退出
  主仓源码与交付；不将旧 TypeScript Store 搬迁或改名复制，离线内容工具不启动
  Kernel；可选 mTLS Gateway 已作为私有包 `@ipab/gateway`
  实现并嵌入 Host/CLI（默认关闭、独立降级），Sync 仍规划为独立 App（未实现）。
  历史部署与存量迁移注意事项见
  [旧自托管 Hub 退役与迁移说明](self-hosted-hub.md)。

## 2. 核心架构与运行期约定

- **L0 `ipab-kernel` + L1 宿主壳（零 TCP / 零 Web 宿主）**：
  - `apps/cli` 按 `--state-dir` 托管拉起本地 `ipab-kernel`（L0），经其处理
    单机单树内容面（`fs` / `bundle` / `app` / `binding`）、Trust 评估与子进程
    运行期。
  - L1 宿主壳（`ipab host run`）仅监听本地 UDS（`<stateHash>-host.sock`）或
    Windows Named Pipe（`\\.\pipe\ipab-host-<sidHash>-<stateHash>`），零 TCP、
    零 Bearer Token、零 Web/Console 特权宿主，维护独立 7 表 SQLite、Kernel
    Watchdog、Trust 止损监控（`trust.changed` SSE 实时止损 + 30s 全量复核）、
    Snapshot/Cursor 对账、仿 `systemd` 常驻服务编排（`service`）、仿
    `ActivityManager` 无 UI 会话治理（`open`/`exec`/`session`）、版本 CAS
    `Handoff Note`（`session note`）与 stdio MCP 控制桥（`ipab mcp`）。
  - 挂起、后台 LRU 回收与停机统一复用 L0 `session.stop` 单一 5 秒退出窗口，
    显式强杀与失信止损走 `session.kill`；L1 不代管草稿/dirty/Checkpoint。
  - `ipab host service-spec` 提供只读、确定性的三平台 OS 托管配置生成
    （macOS `launchd`、Linux `systemd --user`、Windows SCM 显式禁止
    `LocalSystem`），仅托管单一 L1 宿主进程而不为单个 App 配第二套保活。
- **Bundle 契约与单树内容面**：
  - Artifact Bundle 由 `.bundle.yaml`（`title`、`description`、`entry`、`type`、
    可选 `preview`）与纯类型文件（`contentType` + 可选 Draft 2020-12 `schema`）
    组成；纯类型编码为 canonical DAG-CBOR（上限 1 MiB，CIDv1/SHA-256），
    Ajv2020 校验 meta-schema、TypeBox Check 解释执行数据校验；CAR 构建参数
    对齐 `ipab-kernel` ABI §4.1。详见
    [packages/bundle/README.md](../packages/bundle/README.md)。
  - `fs set` 执行统一直接路径绑定（支持 `--expect` / `--expected-head` CAS
    与 `--replace`），内核不实现或特判 Artifact 版本链包装。
  - IPAB 不是安全沙箱；子进程 App 拥有当前用户权限，仅运行受信任应用。

## 3. Windows ACL 继承与 PowerShell 约束

- 原子 JSON 写入、新锁文件与下载暂存文件在 Windows 上通过独占创建继承已验证父目录
  ACL，避免每次写入启动 PowerShell 重写单文件 ACL。接受继承前必须验证父目录属主与
  当前账号独占的可继承 FullControl；不合规的既有目录直接拒绝且不隐式修复，当前验证器
  不做进程内成功或失败缓存。POSIX 保留逐文件 mode/owner 保护。
- 保留以下必要边界（原 `packages/hub-protocol/src/node/protected-files.ts`
  已随 `@ipab/hub-protocol` 退役）：
  - `packages/host/src/l1-endpoint.ts` 与
    `packages/host-client/src/l1-endpoint.ts`：Windows 状态目录属主与可继承 DACL 校验及
    工作台独占锁（非每次 SQL 或宿主机维护 tick 钩子）。日常子命令按需读写，
    不把每条命令变成全目录诊断。
  - `packages/host/src/l1-os-service.ts`：仅生成确定性、无副作用的 OS 托管描述文本
    （含 Windows SCM `New-Service` / `sc.exe failure` 命令示例），不启动进程。
  - Windows ACL 测试夹具保持真实系统检查并隐藏控制台窗口，不用跨平台 mock 替代。

## 4. Node 版本与依赖策略

- **开发 Node**：根 `.node-version` 固定为 `26.15.1`（2026-12-18 04:04 UTC
  核对官方 [index.json](https://nodejs.org/dist/index.json) 与
  [schedule.json](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)，
  最高稳定 LTS Lithium，v26 支持至 2029-04-30）。升级 `.node-version` 前必须
  重新获取 1 小时内的新鲜官方证据。
- **消费者最低 Node**：根 `package.json` 与全部 6 个代码包的 `engines.node`
  统一为 `>=22.20.0`；不得未经授权自动提高消费者最低版本。
- **pnpm 与依赖管理**：使用根 `packageManager`（`pnpm@12.29.0`）；共享第三方
  依赖放入 `pnpm-workspace.yaml` 的 `catalog`，内部跨包依赖使用 `workspace:*`；
  `minimumReleaseAgeExclude` 仅保留精确版本例外。不在仓库写入个人 registry
  镜像或凭据。

## 5. 脚手架与 `AGENTS.md` 标准边界

为消除对脚本形态与测试分层的歧义，本仓与通用标准 [AGENTS.md](../AGENTS.md)
的以下两项**项目特定差异**在此显式登记（`AGENTS.md`
仅接受获批的整版标准文件或获明确授权的标准例外，其余项目特定差异均仅记于本文，
且不宣称下列差异等同于标准条款已满足）：

1. **直接工具命令而非全量同名包装脚本**：
   - 根编排使用固定 `npm-run-all2@8.0.4`（`run-s`/`run-p`，兼容 Node 22.20，
     首项失败即停）与 `turbo`；代码包直接调用 `tsc`、`vitest`、`publint`，不
     新增仅作命令转发的 `scripts/<same-name>.mjs` 包装脚本。
   - 根 `scripts/` 仅保留具实际项目逻辑的脚本：顶层入口 `install-hooks.mjs`、
     `link-cli.mjs`、`package-smoke.mjs`、`prepare.mjs`、`run-scenarios.mjs`，
     以及共享发布分支门禁 `scripts/lib/publish-gate.mjs`（单元测试均置于
     `scripts/test/`）。
   - `prepare.mjs` 在 `pnpm install` 期间采用**软安装模式**：在 `CI` 环境、非
     Git 目录、已配置自定义 `core.hooksPath` 或存在第三方 `pre-push` 时输出
     提示 warning 并退出 `0`，不阻断依赖安装；显式执行 `pnpm install-hooks`
     保持 fail-closed。
2. **日常门禁与发布前全量门禁分层**：
   - 日常 `pnpm check` / `pnpm check-ci` 执行格式检查、构建、`lint-package`、
     `typecheck`、全仓 `lint` 与成员
     `test-ci`（`--tags-filter "(unit or mock) and !release-e2e"`），
     不执行耗时 E2E 或生成部分覆盖率。
   - 完整覆盖率（四项 90% 门槛，含未测试源码）、全部 `release-e2e` 与 6 包隔离
     安装 smoke 由 `pnpm check-release` 及远端 `release-validation.yaml`
     强制执行。
   - `scripts/package-smoke.mjs` 仅通过公开包导出（`exports`）与已安装二进制
     入口验证全部 6 包（禁止绕过 `exports` 导入包内私有 `dist/*` 文件）。

## 6. 工程门禁与测试纪律

- TypeScript 严格模式与 type-aware ESLint 覆盖所有代码包源码与测试；根
  `turbo.json` 仅保留实际使用的任务（`//#lint-workspace`、`build`、`typecheck`、
  `test`、`test-ci`、`test-coverage`、`lint-package`），不含已退役 Kubo 变量或
  零包死任务；`.gitattributes` 统一文本文件 LF。
- **0.3.0 测试基线与演进范围**：
  - 0.3.0 测试体系演进与覆盖率基线覆盖
    **全部 6 个交付包**：L1 宿主与访问层核心包
    （`@ipab/host`、`@ipab/host-client`、`@ipab/cli`）以及 0.3.0 暂留非核心包
    （`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/app-protocol`）。
  - TS `@ipab/ipfs-store` 与 `@ipab/hub`、`@ipab/hub-protocol` 已退出主仓源码与
    0.3.0 发布（Hub 行为保护与维护留在 `release/0.2.0` 分支），不为这三包保留
    或补建测试基线。
- **三层测试架构**：
  - **Tier 1（白盒与静态契约）**：
    - **1A. Unit / Mock**：纯内存逻辑、参数解析、Schema 校验、错误码映射、状态机
      边界与外部端口 Mock（计入逐包四项 90% 覆盖率）；
    - **1B. 进程内静态文档/协议契约**：通过进程内真实 MCP Client `tools/list`
      （单一 `WorkbenchClient` 无条件暴露的全部 18 工具）与 `cli-spec.ts`
      权威规范校验 `skills/ipab/SKILL.md` 与 `references/USAGE.md`
      的命令、选项与
      MCP 工具名真实存在，禁止正则解析 TS 源码（计入包内覆盖率）；
    - **1C. 工程脚本测试**：`scripts/test/` 下的仓库工程脚本契约测试（使用
      `node:test`，通过根 `pnpm test-scripts` 接入 `test-ci`、`test` 与
      `check-release`，非交付包不计入包覆盖率）；
    - **1D. 包内组件集成测试**：包内源码与受控组件协作（允许临时磁盘、受控本地
      SQLite/适配器，不依赖用户环境，由包内 Vitest 计入逐包四项 90% 覆盖率；禁止
      为冲“纯 Mock 90%”堆砌脆弱 Mock）。
  - **Tier 2（黑盒 E2E 与交付 Smoke）**：
    - 自包含目录态 IPAB Scenario Bundles（`scenarios/`，含精选回归集
      `core-regression` 与完整产品旅程集
      `full-journey`，不计入包内源码覆盖率）；
    - 交付物隔离安装 Smoke（`scripts/package-smoke.mjs`，仅通过公开 `exports` 与
      `bin` 验证）。
  - **Tier 3（黑盒 Agent Evaluation）**：
    - 基于 Scenario Bundle 的新用户冷启动（`onboarding`）与日常工作流
      （`workflow`）Rubrics 对照评估；CLI/MCP 变更时局部运行以优化文档与
      `--help`，发版前全量运行并产出人工评审报告，**不以非确定性 LLM 分数自动
      阻断发布**（发现的确定性缺陷回流为 Tier 1/2 测试）。
- 每个包内 Vitest 测试（或纯同类 suite）必须显式标记 `unit`、`mock` 或
  `release-e2e`：
  - `unit`：隔离解析、校验、内存数据结构、静态契约与受控本地适配器；
  - `mock`：替换外部进程、网络或存储端口（spy 后继续真实执行不算 mock）；
  - `release-e2e`：真实构建、子进程执行、服务/守护进程与持久恢复。
    禁止删断言、放宽 90% 门槛、将 E2E 伪标为 `unit`/`mock`
    或排除源码来换取通过。
- CLI 集成测试夹具在清理前须先终止并等待自身进程树与在途操作完成，再关闭
  State/Store 并删除临时目录；同 worktree 禁止并行运行多个 `test-coverage`。

## 7. 发布分支、CI 与 npm Trusted Publishing

- **发布分支策略（`release/*` 专用发布）**：所有正式版与 RC npm 发布**仅从专用
  `release/*` 分支（如 `release/0.1.1`、`release/0.2.0`）执行，绝不直接从
  `main` 发布**。`release/*` 分支不合并回 `main`；发布分支上的缺陷修复按需选择性
  `cherry-pick` 回 `main`。
- **日常 CI（`ci.yaml`）**：对 `main` 与 `release/*` 的 `push` / `pull_request`
  均运行默认 Node（Linux + Windows）与 Node `22.20.0` / `24.11.1`
  矩阵，全部通过才产生 `CI verification (v2)`；本地 `pre-push` hook 仅检查包含
  远端 `refs/heads/main` 更新的推送。
- **发布分支完整验证（`release-validation.yaml`）**：发版从基线拉出独立
  `release/<x.y.z>` 分支完成版本准备与 gate failure 修复，仅允许从 `release/*`
  分支对准确提交 SHA 手动触发三环境（默认 Node、`22.20.0`、`24.11.1`）× 三分组
  （`static`、`cli`、`workspace`）完整验证（显式拒绝 `main` 及其他非发布分支），
  核对 `inputs.sha === GITHUB_SHA === HEAD` 及 `origin/${GITHUB_REF_NAME}` 祖先
  关系，覆盖四项 90% 覆盖率、全部 E2E 与 6 包安装 smoke，9 项全部成功才产生
  `Release verification (v2)`；日常 `CI verification (v2)` 与旧
  `Release verification (v1)` 不是完整发布证据。
- **单包 npm 发布（`publish-npm.yaml`）**：全部 6 个交付包均配置
  `deliverable.yaml`（`type: npm`）与
  `prepublishOnly: node ../../scripts/lib/publish-gate.mjs check --workflow ci.yaml --workflow release-validation.yaml`
  （共享门禁实现位于 `scripts/lib/publish-gate.mjs`，单元测试位于
  `scripts/test/publish-gate.test.mjs`）。`publish-npm.yaml` 在 checkout 后显式
  拉取 `+refs/heads/release/*:refs/remotes/origin/release/*`，通过
  `node scripts/lib/publish-gate.mjs target --json` 选择唯一包，构建／lint 后由
  native pnpm 目录发布执行真实 `prepublishOnly` 生命周期（不得发布 tarball 绕过
  钩子）。门禁强制校验干净工作区、准确 SHA、`origin/release/*` 祖先关系、同仓库
  同精确 SHA 最新 `ci.yaml`（`release/*` `push`）与
  `release-validation.yaml`（`release/*`）整体 `completed/success`（含 TOCTOU
  复核；旧成功后的新 run/rerun 失败直接阻断，不搜索历史成功替代）、npm Trusted
  Publishing OIDC（拒绝保存的 `NPM_TOKEN` / `NODE_AUTH_TOKEN`）、fail-closed
  registry 目标版本缺失与全部 runtime/optional/peer 依赖（含解析后的
  `workspace:*`
  与
  `catalog:`）可用性。仅在明确授权准确版本与发布分支 SHA 后，按依赖顺序逐包推送
  准确 tag（`@ipab/<pkg>@<version>`），经 GitHub `npm` environment OIDC 直接发布
  （`x.y.z` 用 `latest`，`x.y.z-rc.n` 从 `rc.0` 连续增长用 `rc`）；手动
  `workflow_dispatch` 仅接受 `release/*` 分支且始终 `--dry-run`（显式拒绝 `main`
  及其他非发布分支），不自动发版、推 tag 或修改已有 dist-tag。

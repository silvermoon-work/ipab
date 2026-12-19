# Project Guidelines

本文件补充 [AGENTS.md](../AGENTS.md) 的 IPAB 核心仓项目约定（`AGENTS.md`
仅接受获批的整版标准文件或获明确授权的标准例外，其余项目特定差异仅在本文件中
维护）。早期已退役架构（Scope / Variable / Pivot / 托管 Kubo P2P
/ 旧 5–10 包与历史 RC 流水账）已归档于
[`docs/archive/`](archive/README.md)。

## 2026-12-17 更新：System Console 回归普通 App 与统一裸 `<name>` 解析

- **`builtin://` 严格收敛为内核 Schema**：`builtin://` URI
  仅允许随包分发的内核 Schema（`builtin://schema/node-app.v1`、
  `builtin://schema/project-template.v1`）。彻底移除 `builtin://console`、
  `builtin://<app>`、`builtin-apps.ts`、`BUILTIN_CONSOLE_URI`、
  `CONSOLE_NOT_CONFIGURED` 与 `builtinDefault`（不保留兼容垫片）；任何
  `builtin://<app>` 引用均明确拒绝并返回 `INVALID_BUILTIN_URI`。
- **Console 回归 `ipab/apps/console` 普通 App，保留精确 CID 特权信任锚**：
  System Console 通过标准流程安装至 `local` Swarm（
  `ipab app set console ./app.console.car --swarm local`），通过
  `ipab exec console` 或 MCP
  `session_exec({ app: "console", openBrowser: false })` 启动。本地宿主配置
  `console.cid`（或 `IPAB_CONSOLE_CID`）**仅**作为精确规范 CID
  级控制面特权信任锚（授予 `daemon.observe`、`session.close`、
  `session.note.edit` 与 `privileged-console` `session.embed`），绝不依据
  `ipab/apps/console` 名称或路径授予特权；嵌入图防护基于规范 CID 与私有
  Symbol 身份阻断普通 App 嵌入 Console 及自嵌入/成环。
- **全入口统一裸 `<name>` App 短名解析**：覆盖 `ipab exec`、`session_exec`、
  `ipab open --app`、`session_open(app)`、`ipab app inspect`、`app_inspect`、
  `ipab binding set`、`binding_set`——先识别无歧义显式形态（`ipab://`、
  `ipfs://<CID>`、CID、显式本地路径 `./`/`../`/绝对路径/`*.car`），合法裸
  `<name>` 优先解析 `ipab/apps/<name>`（CLI 绝不因 cwd 同名目录提前 `lstat`
  劫持）；启动类入口在未显式传 `--swarm` / `swarm` 且默认 Swarm 非 `local`
  未命中时回退 `local` Swarm 的 `ipab/apps/<name>`，再回退 CLI cwd
  本地目录（若存在）。

## 1. 仓库边界与 7 包交付清单

本仓（`silvermoon-work/ipab`）为 IPAB 核心内核与宿主仓，workspace 为
`apps/*` 与 `packages/*`，交付 **7 个公开 npm 包**（根包保持 `private: true`）：

| 目录                      | 包名                   | 角色                                                               |
| ------------------------- | ---------------------- | ------------------------------------------------------------------ |
| `packages/app-protocol`   | `@ipab/app-protocol`   | Layer 0 权威 App ABI/IPC 契约与唯一 `IpabAbiError`（零运行期依赖） |
| `packages/ipfs-store`     | `@ipab/ipfs-store`     | 本地验证内容寻址块存储、无锁两阶段 Retention 与可选只读 Gateway    |
| `packages/bundle`         | `@ipab/bundle`         | UnixFS Artifact Bundle 校验、DAG-CBOR 纯类型编码、卡片预览与 SVG   |
| `packages/bundle-builder` | `@ipab/bundle-builder` | 确定性有界 UnixFS Bundle / Schema CAR 构建器                       |
| `packages/hub-protocol`   | `@ipab/hub-protocol`   | 自托管 Hub 线协议、Ed25519 请求签名、CAR 与路径级 UnixFS 变更      |
| `apps/hub`                | `@ipab/hub`            | 独立无头自托管 Hub 服务端 CLI（`ipab-hub init` / `serve`）         |
| `apps/cli`                | `@ipab/cli`            | 客户端 CLI / Daemon / MCP Server（`ipab`）                         |

跨仓与离线构建边界：

- **Layer 0 ABI 隔离**：`@ipab/cli` 生产仅通过 `workspace:*` 依赖
  `@ipab/app-protocol`，不生产依赖 App SDK；`@ipab/app-sdk` 等 5 个上层 SDK
  包由 [`silvermoon-work/ipab-sdk`](https://github.com/silvermoon-work/ipab-sdk)
  维护（开发依赖仅用于真实 App 兼容测试）。
- **100% 离线构建与 System Console 解耦**：`@ipab/cli` 构建期零网络拉取。
  `templates/{node,web-app,mcp-app,open-app}` 与 `skills/ipab` 随 `@ipab/cli`
  离线构建进 `dist/builtins/`（仅作新 Swarm 初始化 seed 及 `doctor --fix`
  引导，运行期不读取源码目录）。System Console（`app.console.car`）由
  [`silvermoon-work/ipab-apps`](https://github.com/silvermoon-work/ipab-apps)
  独立交付，用户按需作为普通 App 安装至 `local` Swarm
  （`ipab app set console ./app.console.car --swarm local`），可选配置
  `console.cid`（或 `IPAB_CONSOLE_CID`）作为精确规范 CID
  级本地宿主控制面特权信任锚（`ipab/apps/console`
  名称或路径本身绝不授予特权）后通过
  `ipab exec console` 启动；`builtin://` 严格仅保留随包内核 Schema，`hub-ui`
  与早期 `builtin://<app>` 均已正式退役。
- **独立生态仓**：离线 Docker Testlab 位于 `silvermoon-work/ipab-testlab`；
  领域生态位于 `silvermoon-work/silvermoon`、`ipab-slides`、`ipab-incubator`。
- **Hub 最小依赖与密钥隔离**：`@ipab/hub` 与 `@ipab/hub-protocol` 不引入
  `@modelcontextprotocol/sdk`、`esbuild`、`react`、`vite` 等重依赖；`@ipab/cli`
  运行期仅依赖 `@ipab/hub-protocol`（仅 `devDependencies` 依赖 `@ipab/hub`
  用于跨包集成测试）；`ipab-hub serve` 运行期永不读取 Owner 私钥、不挂载 Web
  UI。

## 2. 核心架构与运行期约定

- **薄 CLI + 单实例回环 Daemon**：CLI 常规命令按需拉起并复用同 `state-dir`
  单实例 Daemon（仅绑 `127.0.0.1`，绝不绑
  `0.0.0.0`，不安装系统服务或登录自启），
  经 `/v1/{store,swarms,runs,host,daemon}` 与 `/mcp` 通信，校验受保护
  `endpoint.json` Bearer token 及 `Host`/`Origin`；`--help`/`--version`、
  `doctor`、前台 `daemon run`、`bundle assemble --no-import` 及纯本地 `.car`
  的 `bundle inspect` 免 Daemon 直跑。
- **零 Kubo 双形态 Swarm**：内置单机 `local` Swarm 开箱即用（SQLite CAS +
  本地 UnixFS 根树，绝不触发网络请求）；自托管 Hub Swarm 经稳定 HTTPS `/v1/*`
  直连，客户端支持离线已验证缓存只读回退与路径级并发合并。详见
  [local-swarm.md](local-swarm.md) 与 [self-hosted-hub.md](self-hosted-hub.md)。
- **会话生命周期、Open App 与静态资源代理**：
  - Session 使用 8 状态 SessionStatus v2 模型，新建会话复用所属 Run UUID
    （`sessionId === runId`），全生命周期支持本地 SQLite 乐观锁便签
    （`session note` / `/v1/sessions/:id/note*`）。
  - Open App 采用单轨零端口 `openChannel("ipab.mcp")` 承载；通过显式 `save`
    产生确认 Checkpoint，`ipab session close` 发起协商优雅退出（拒绝
    `--save`/`--discard`，支持可选 `--publish TARGET`），未确认草稿不泄漏为
    最终 `outputCid`。普通 App 默认开启 `session.embed`（无 allowlist），由
    `embed.maxPerParent` / `IPAB_EMBED_MAX_PER_PARENT` 在线调控并发上限（`0`
    或 `unlimited` 表示关闭上限）。详见 [open-app.md](open-app.md)。
  - **App 自声明 exec 单例（`session.singleton`）**：App 可在 `ipab.yaml` 中
    声明 `session: { singleton: true }`（构建生成规范
    `resources/ipab-session.v1.json`）；核心 Daemon `SessionRegistry` 按规范
    App CID 复用活跃／detached 实例并对并发启动去重，普通未声明 exec 保持独立，
    显式不同的非空 App 参数报冲突；`console.cid`
    仅作为精确规范 CID 级本地宿主控制面特权信任锚（`ipab/apps/console`
    本身绝不授予特权）。
  - **会话级静态资源登记与流式代理（`ipab.static` + `/ui/s/`）**：采用
    “登记制、非提权”设计，与 `session.embed` 解耦，支持 `assets`（纯静态媒体，
    保持 `frame-src 'none'`）与 `document`（沙箱 HTML 整站，无
    `allow-same-origin`、`ACAO: null`）两档挂载；经 `IpfsStore.read` 原生偏移
    流式输出并支持 HTTP `Range` 206/416、run `Ownership` 防 GC、扩展
    `?viewGrant` 视图 CSP 联动与通道/会话结束即时回收。详见
    [static-content-proxy.md](static-content-proxy.md)。
  - 常量与协议类型拆分（如 `apps/cli/src/daemon-static-content-constants.ts`）
    与按需懒加载须保护 CLI 冷启动边界，避免将重模块引入轻量命令路径。
- **Bundle、存储与 Skill 契约**：
  - Artifact Bundle 由 `.bundle.yaml`（`title`、`description`、`entry`、`type`、
    可选 `preview`）与纯类型文件（`contentType` + 可选 Draft 2020-12 `schema`）
    组成；纯类型编码为 canonical DAG-CBOR（上限 1 MiB，CIDv1/SHA-256），
    Ajv2020 校验 meta-schema、TypeBox Check 解释执行数据校验；可选卡片预览与
    Safe Static SVG 遵循显式引用与安全白名单边界。详见
    [packages/bundle/README.md](../packages/bundle/README.md)。
  - `fs set` 执行统一直接路径绑定（支持 `--source` 导入本地内容与 `--expect` CAS
    / `--replace`），内核不实现或特判 Artifact 版本链包装；内容保留由 UnixFS 树
    与 GC Roots 统一保障，显式 `ipab store gc` 仅回收未引用块，绝不自动 GC。
  - `skill sync` 仅扫描 `<skillPath>/global/*`，经显式授权调用固定官方
    `skills@1.9.1` 全局安装（禁用 telemetry/audits/lifecycle hooks），不覆盖
    非 IPAB 托管内容或本地编辑（除非显式 `--replace`）。
  - IPAB 不是安全沙箱；Node 子进程 App 拥有当前用户权限，仅运行受信任应用。

## 3. Windows ACL 继承与 PowerShell 约束

- 原子 JSON 写入、新锁文件与下载暂存文件在 Windows 上通过独占创建继承已验证父目录
  ACL，避免每次写入启动 PowerShell 重写单文件 ACL。接受继承前必须验证父目录属主与
  当前账号独占的可继承 FullControl；失败不缓存也不隐式修复，进程生命周期内缓存
  成功结果并在设备/inode/创建时间变化时重验。POSIX 保留逐文件 mode/owner 保护。
- 保留以下必要边界：
  - `packages/bundle/src/pointer/protected-files.ts`：新建私有根与无已验证继承
    路径文件仍显式设置保护，独立密钥访问保留只读校验。
  - `apps/cli/src/state-storage-windows.ts`：批量状态布局/属主/ACL 预检及显式
    初始化/`doctor --fix` 修复（非每次 SQL 或 daemon tick 钩子）。日常子命令
    按需读写，不把每条命令变成全目录诊断。
  - `apps/cli/src/template-presentation.ts`：仅格式化 PowerShell 示例文本，不
    启动进程。
  - Windows ACL 测试夹具保持真实系统检查并隐藏控制台窗口，不用跨平台 mock 替代。

## 4. Node 版本与依赖策略

- **开发 Node**：根 `.node-version` 固定为 `26.15.1`（2026-12-18 04:04 UTC
  核对官方 [index.json](https://nodejs.org/dist/index.json) 与
  [schedule.json](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)，
  最高稳定 LTS Lithium，v26 支持至 2029-04-30）。升级 `.node-version` 前必须
  重新获取 1 小时内的新鲜官方证据。
- **消费者最低 Node**：根 `package.json` 与全部 7 个代码包的 `engines.node`
  统一为 `>=22.20.0`（与 `skills@1.9.1` 运行期约束一致）；不得未经授权自动提高
  消费者最低版本。
- **pnpm 与依赖管理**：使用根 `packageManager`（`pnpm@12.29.0`）；共享第三方
  依赖放入 `pnpm-workspace.yaml` 的 `catalog`，内部跨包依赖使用 `workspace:*`；
  仅 `esbuild` 位于 `allowBuilds`；`minimumReleaseAgeExclude` 仅保留精确版本
  例外。不在仓库写入个人 registry 镜像或凭据。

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
     `link-cli.mjs`、`package-smoke.mjs`、`prepare.mjs`，以及共享发布分支门禁
     `scripts/lib/publish-gate.mjs`（单元测试均置于 `scripts/test/`）。
   - `prepare.mjs` 在 `pnpm install` 期间采用**软安装模式**：在 `CI` 环境、非
     Git 目录、已配置自定义 `core.hooksPath` 或存在第三方 `pre-push` 时输出
     提示 warning 并退出 `0`，不阻断依赖安装；显式执行 `pnpm install-hooks`
     保持 fail-closed。
2. **日常门禁与发布前全量门禁分层**：
   - 日常 `pnpm check` / `pnpm check-ci` 执行格式检查、构建、`lint-package`、
     `typecheck`、全仓 `lint` 与成员
     `test-ci`（`--tags-filter "(unit or mock) and !release-e2e"`），
     不执行耗时 E2E 或生成部分覆盖率。
   - 完整覆盖率（四项 90% 门槛，含未测试源码）、全部 `release-e2e` 与 7 包隔离
     安装 smoke 由 `pnpm check-release` 及远端 `release-validation.yaml`
     强制执行。
   - `scripts/package-smoke.mjs` 仅通过公开包导出（`exports`）与已安装二进制
     入口验证全部 7 包（禁止绕过 `exports` 导入包内私有 `dist/*` 文件）。

## 6. 工程门禁与测试纪律

- TypeScript 严格模式与 type-aware ESLint 覆盖所有代码包源码与测试；根
  `turbo.json` 仅保留实际使用的任务（`//#lint-workspace`、`build`、`typecheck`、
  `test`、`test-ci`、`test-coverage`、`lint-package`），不含已退役 Kubo 变量或
  零包死任务；`.gitattributes` 统一文本文件 LF。
- 每个测试（或纯同类 suite）必须显式标记 `unit`、`mock` 或 `release-e2e`：
  - `unit`：隔离解析、校验、内存数据结构与本地适配器；
  - `mock`：替换外部进程、网络或存储端口（spy 后继续真实执行不算 mock）；
  - `release-e2e`：真实 `tsc`/`esbuild`/`Vite` 构建、子进程执行、HTTP 服务、
    SQLite 持久保留与恢复。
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
  关系，覆盖四项 90% 覆盖率、全部 E2E 与 7 包安装 smoke，9 项全部成功才产生
  `Release verification (v2)`；日常 `CI verification (v2)` 与旧
  `Release verification (v1)` 不是完整发布证据。
- **单包 npm 发布（`publish-npm.yaml`）**：全部 7 个交付包均配置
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

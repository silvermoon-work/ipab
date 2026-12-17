# Contributing

本仓库为 IPAB 核心仓，包含 7 个 npm 交付包（内核、协议与宿主：
`@ipab/app-protocol`、`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、
`@ipab/hub-protocol`、`@ipab/hub`、`@ipab/cli`）。Layer 0 `@ipab/app-sdk`
与上层 SDK、开发者 UI 组件共 5 包由
[`silvermoon-work/ipab-sdk`](https://github.com/silvermoon-work/ipab-sdk)
维护；官方 App/Skill CAR 与 Testlab 分别由 `ipab-apps`、`ipab-testlab`
维护。Check/Silvermoon、Slides 与孵化期领域 Apps 也已迁出，详见
[正式版路线图与仓库拆分](docs/release-roadmap.md)。

使用 `.node-version` 指定的 Node 和根 `packageManager` 指定的 pnpm：

```sh
pnpm install
pnpm check
```

### Layer 0 ABI 跨仓边界与发布交接

`@ipab/app-protocol` 是唯一权威 ABI/IPC 契约，候选 `0.1.0-rc.0`，
零运行期依赖。CLI／Daemon 通过同仓 `workspace:*` 生产依赖协议，SDK 实现
只作为开发依赖测试旧 App 兼容。SDK 仓的新 `app-sdk` 候选依赖 registry
协议并从原根入口与 `/protocol` 兼容重导出，context 获取、legacy 适配、
extension helper 与有界流仍留在 SDK。两仓不使用持久 `file:`／`link:` 或
相对源码依赖。SDK 开发工具消费核心 CLI／Bundle 不构成协议运行期依赖环。

本仓逐包交付 7 包；`app-sdk` 仍在 SDK 仓的 5 包交付清单。核心 smoke 验证
7 个安装包、CLI 无 SDK 生产依赖、协议零依赖、两入口共享错误构造器及真实
校验错误。SDK 的临时安装联调另验证其两入口重导出和同进程 `instanceof`；
旧版 SDK 内置构造器或独立打包副本不保证与新协议构造器身份相同。

包名调研的 npmx.dev 请求受到 429 限流，不能据此判断可用性；本机配置的
官方 registry 首次返回明确 404，但随后已读到占位版本 `0.0.0-stage`
（2026-12-15T15:49:00.764Z）与 `0.0.0`（2026-12-15T15:52:08.207Z），
`latest` 指向 `0.0.0`。包已存在，目标候选 `0.1.0-rc.0` 仍不可用；
占位存在不能证明实现可用、Publisher 已配置或本次有发布权限，不覆盖或回退
使用这些占位。正式发布前仍须重新核实权限与版本资格。SDK 正常 registry
冻结安装／根检查须等待它存在；允许用真实协议 tarball 在临时环境联调，
但不能伪造 registry integrity、提交源码链接或把联调报告为正常冻结安装成功。

发布顺序为协议 → 新 App SDK → 按实际依赖需要的上层包／CLI；
现有其他核心包的新功能发版另行准备，不隐式混入本次契约提取。
每包都须在对应 `release/*` 发布分支取得准确 SHA 的 `ci.yaml`（`push`）与完整
`release-validation.yaml` 矩阵／聚合检查成功，registry 内部依赖可用，
再取得准确版本和提交的明确发布授权（不直接从 `main` 发布）。
新增协议 Trusted Publisher 需由 npm 管理员配置为 organization
`silvermoon-work`、repository `ipab`、workflow `publish-npm.yaml`、
environment `npm`。

`@ipab/app-sdk` 的 npm Trusted Publisher **仍需在 npm 后台由获授权者调整**：
GitHub organization `silvermoon-work`、repository `ipab-sdk`、
workflow 文件名 `publish-npm.yaml`、environment `npm`。应在迁移合入两仓后、
首次从 SDK 仓发布另行授权的新版本之前，从旧 `ipab` 绑定切换；协议提取不改变
这一 App SDK 归属。本次不修改
npm 账户配置、不发布 npm／CAR、不推发布标签。现有 `0.1.0-rc.1` 保持可用，
不因迁仓重新发布；未来发布须有 SDK 仓准确 main SHA 的 CI 与完整
Release validation 成功证据，不能复用旧仓证据。

下文带日期／版本的旧候选与历史验证记录不代表当前交付清单或发布授权。

### 核心 CLI rc.25 候选

候选已整合 main `e71dd81a1b6ca30ad78bfc829d1b66c33469c24f` 的协议提取，
在核心仓 7 包交付基线上准备以下 5 包，逐包顺序为：

1. `@ipab/app-protocol@0.1.0-rc.0`：权威 ABI/IPC 契约，须先于 CLI 发布。
2. `@ipab/ipfs-store@0.1.0-rc.10`：容量与缓存修复。
3. `@ipab/bundle@0.1.0-rc.15`：预览快照与 SVG 支持。
4. `@ipab/bundle-builder@0.1.0-rc.15`：CAR 与预览构建。
5. `@ipab/cli@0.1.0-rc.25`：Session 身份、便签、嵌入与预览，以及拆仓交付。

CLI 静态依赖 Bundle 新增的快照导出，不能只发 CLI 并复用 Bundle rc.14。
内部运行期依赖继续使用 `workspace:*`，打包时解析为上述准确候选版本；
catalog 与锁文件中的已发布 SDK 传递依赖保留原版本，不替换为尚未发布的候选。
四个内置 App 模板的 CLI 默认构建版本同步到 rc.25，SDK 版本不变。
Hub、Hub Protocol 继续沿用已发布 rc.1；迁仓后的 App SDK 仅作为开发依赖
复用已发布 rc.1，本批次不发布新 SDK。CLI 生产依赖同仓协议包，不再依赖 SDK。
协议占位版本不代表实现已发布；其 npm Trusted Publisher 必须由获授权者在
npm 后台核实／配置为 `silvermoon-work/ipab`、`publish-npm.yaml`、
environment `npm`，未确认前阻止协议发布。本次不修改 npm 账户配置。

这只是准备记录，不代表已发布或授权发布。候选必须通过原有四项 90%
覆盖率、完整 Release validation 与 7 包安装 smoke；合并后须重新取得准确 main
SHA 的 main-push CI 与完整三环境 Release validation（九个矩阵项和聚合检查）
成功证据。只有用户明确授权准确版本与冻结 main SHA 后，才可逐包推发布标签，
通过 Trusted Publishing 发布；每个上游候选须先在 registry 可用再发布下游。

### CLI rc.24 与 SDK RC 候选（迁仓前历史记录）

本轮候选在 `release/rc24` 分支整合 main 提交
`b90d5164`，准备以下七包；此处不是已发布记录，准确候选 SHA 尚待验证与授权：

- `@ipab/app-sdk`：`0.1.0-rc.1`。
- `@ipab/bundle`、`@ipab/bundle-builder`：`0.1.0-rc.14`。
- `@ipab/mcp-apps-sdk`：`0.1.0-rc.3`。
- `@ipab/open-sdk`：`0.1.0-rc.6`。
- `@ipab/web-app-sdk`：`0.1.0-rc.2`。
- `@ipab/cli`：`0.1.0-rc.24`。

本轮包含卡片预览、嵌入 App Session、模型上下文单气泡 Markdown，以及查询上下文的
权威 sessionId／revision。经确认，协商退出 Session 同时纳入本轮，
覆盖 App SDK 协议、MCP/Open/Web App SDK 的协商处理，以及 CLI/Console 的
关闭与显式强制终止入口；不再延期至下一版 CLI RC。
`ipab session close` 不再接受 `--save`／`--discard`；需要保存时先调用 App
自身的保存工具，再发起协商关闭。
同时纳入 main 中的 SQLite I39 测试清理修复：停止 Daemon 后等待实际子进程
`close`，再删除测试目录；不修改生产逻辑或增加删除重试。
Store、Hub Protocol 与 Hub 复用已发布版本。

候选后续经确认纳入 main `a2d49d96a68c28a0932b1a23fbbe474770986913`
中的 Console 顶栏、Sessions 与系统设置改版。发布前补齐新增功能的行为回归，
保持原有四项 90% 覆盖率门槛；完整 Release validation 通过前不将候选推至 main。

发布顺序为 App SDK、Bundle → Builder、MCP Apps SDK、Web App SDK → Open
SDK、CLI。
旧 CLI 无法完整承载上述新能力，旧 Bundle 解析器也会拒绝新增的 `preview` 字段；
消费者应配套升级。准确发布提交仍须通过日常 CI 和完整 Release validation，
逐包核对 registry 与依赖资格，并取得准确版本和提交的发布授权后，才可推送发布标签。

### 推送前检查

本地执行 `pnpm install` 时，根 `prepare` 生命周期自动安装 Git hook，
无需额外启用步骤。设置了非空 `CI` 环境变量时会明确跳过安装，
不修改 CI 的 Git hooks。使用 `--ignore-scripts` 安装依赖时不会自动启用。
已有 clone 可执行以下命令立即启用或修复安装：

```sh
pnpm install-hooks
```

`pre-push` 仅在推送包含远端 `refs/heads/main` 更新时执行根 `pnpm check`，
失败则阻止推送；只检查，不自动修改文件。它按远端目标判断，而非本地分支名：
例如 `git push origin HEAD:main` 也会检查；一次推送多个引用时，只要包含
远端 main 就检查一次。其他分支（包括 `release/*`）、标签或没有引用更新时
明确跳过，便于在远端保存中间进度。
它检查当前工作区，而非仅待推送的提交，因此推送前应先保存并提交预期改动。
Git for Windows 使用自带的 shell 执行 hook；Node 和 pnpm 必须在 Git 进程的
PATH 中可用。检查复用现有缓存，但首次运行仍需等待完整构建和测试。

安装命令可重复执行，不修改 `core.hooksPath` 或其他 hooks，保留已有 Silvermoon
`pre-commit`。若存在其他 `pre-push` 或自定义 `core.hooksPath`，安装会失败并提示
手工整合 `.githooks/pre-push`，不会覆盖。默认 hooks 目录由同一仓库的 worktrees
共享，安装一次即可；转发脚本始终读取推送所在 worktree 的 `.githooks/pre-push`，
切回尚未包含该文件的旧分支会明确失败。

这是本地提前反馈，不替代远端 CI 和 Node 兼容矩阵；Git 仍允许通过
`--no-verify` 绕过，不能将 hook 作为强制质量门禁。

远端日常 CI（`ci.yaml`）由 `main` 与 `release/*` 的推送或以 `main` / `release/*`
为目标的 PR 触发；普通开发分支推送不触发，但已有对应 PR 时推送该
PR 分支仍会触发 PR 检查。`release-validation.yaml` 与 `publish-npm.yaml`
仅面向 `release/*` 分支（显式拒绝 `main` 及其他非发布分支）。

根 check 依次执行格式、构建、类型、全仓库 lint、成员 unit/mock 测试
和交付包检查，是提交前的日常质量验证，与 CI 使用的 check-ci 范围一致。
真实构建／执行链路和服务／持久存储集成测试只在发布前完整验证中执行；
check-release 保留全部测试、四项 90% 覆盖率门槛和交付安装 smoke。
不能通过排除源码、删除测试、放宽门槛或吞掉错误来取得通过结果。
批量 CLI 输出和 Hub 管理测试复用该用例拥有的 Daemon／State，避免每条命令
重复冷启动；删除目录前关闭全部句柄。I39 仍独立验证真实子进程的完整生命周期。
诊断日志容量测试用一个真实 SQLite 事务准备已有记录，再经公开写入 API 验证
跨过 200 条上限后的淘汰和关闭重开后的持久分页，不修改生产端磁盘同步策略。
Open Note 的构建期模块与隔离 CLI 状态生成在已忽略的 `.cache/` 中，完成后清理
本次临时目录，避免并行格式检查读取生成代码。

远端 Release validation 在每个 Node 环境中将同一验证范围拆为四个独立 runner：
`static` 执行全仓库 lint，`cli` 执行 CLI 的完整覆盖率与真实 E2E，
`workspace`
执行其余成员（不含 Testlab）的完整覆盖率、格式／类型／交付包检查及安装 smoke，
`testlab` 显式准备 Docker 镜像并执行 Testlab 的完整覆盖率与真实 E2E。
四个分组覆盖完整验证范围；CLI 最多四个 Vitest worker，其余成员最多两个，
`workspace` 最多并行调度两个成员任务。三种 Node 环境的十二个组合必须全部
成功，才允许 Release verification (v2) 通过；不因容器内 Node 固定为开发版本
而删除其他宿主 Node 下的 Testlab 验证。本地 `pnpm check-release` 仍保留原来的
单机完整串行验证，需要事先显式准备 Docker 镜像。此拆分优先改善等待时间，
会增加同时占用的 runner；实际提速仍需远端完整运行确认。
CLI 的完整测试任务显式依赖 MCP Apps SDK 的构建，确保零端口 App 子进程测试
在独立 runner 上也能加载 SDK 的交付入口，不依赖其他分组先构建或已有 dist。
修改通道传输时，应保留真实 CLI／Daemon 子进程的 MCP 握手与工具调用验证，
并覆盖打开回复先于首帧、打开前取消、断流清理和有界缓冲；仅模拟 App 主动发出的
消息，无法发现 Host 主动初始化时的握手竞态。
取消恰好发生在 Host 操作完成、IPC 回复发出之前时，也须回收读句柄并拒绝提交结果；
关闭通道必须立即停止缓冲回放和当前分发，不能再调用后续监听器。

Release validation 跨运行保存仅含 build 任务的 Turbo 缓存快照，按操作系统、
架构、实际 Node 版本及根依赖声明／锁文件隔离；源码变更仍由 Turbo 任务哈希校验。
只有 workspace 分组在完整构建成功后、任何静态检查或测试之前保存快照，其他分组
只恢复，不在 job 结束时保存，防止把测试或覆盖率成功记录带到下次验证。
同一 SHA 再验证可命中准确缓存，后续 SHA 可复用兼容前缀内未变化的构建任务。
缓存缺失时正常构建，失败仍阻断；缓存不代替静态检查、完整测试、门槛及安装 smoke。
首次冷运行和 Docker 内构建不因此加速；首轮同时启动的分组不会等待或共享尚未保存
的快照。

当前为七个 npm 交付包：Store `0.1.0-rc.9`、Bundle／Builder `0.1.0-rc.13`、
Open SDK `0.1.0-rc.2`、CLI `0.1.0-rc.19`，Web App SDK／Bundle Viewer SDK
复用 `0.1.0-rc.0`；准确 SHA 与发布记录见下文“rc.19 发布与验证基线”。
Swarm Explorer 与 System Console 仍为 private Bundle Apps。
开发 Node 固定为官方当前稳定 LTS 26.15.0，消费者最低版本仍为 22.20.0。
本轮发布顺序为 Store → Bundle → Builder → Open SDK →
CLI，另两个 SDK 复用已发布版本。
冻结提交后须取得该准确 main SHA 的日常 CI、三环境完整 Release validation
及各聚合检查成功；不能将旧 SHA、定向重跑、局部覆盖率或真实设备试验视为替代证据。

以下保留早期候选的验证与回归记录，不代表当前七包组合或 M4 跨设备整体验收：
本轮候选使用 Node 26.14.0／准确 pnpm 11.28.12 完成冻结安装、根 `check`
及五包独立安装 smoke；workspace 链接的 lockfile importers 重算后无差异。
收束时修正 `open --help` 超过三条例子的回归，并为 Windows Swarm 测试清理增加
有界文件占用重试，未调整任何测试时限或覆盖率门槛。最终准确 SHA 的三环境
CI、完整覆盖率／E2E、安装 smoke 和逐包 registry 发布资格均已通过，见下文发布结果。
接续验证中已适配不再激活节点的 status 的真实 onboarding 测试，并让 Pivot E2E
复用工作流下载的准确 checksum Kubo 归档，避免额外 release API 配额依赖。
`d111d3f` 的三环境日常 CI 成功、CLI 全部 762 项测试通过，但三环境完整验证均因
CLI 分支覆盖率 89.64% 未达到 90% 而失败；随后补齐新增检查缓存及 daemon
状态转换的行为回归，不降低门槛，不用旧 SHA 的成功代替新提交验证。
Windows 的离线 Skills E2E 使用隔离的 npm 风格 bin shim 调用真实 Skills CLI；
不复用 pnpm 的 CMD shim，避免新版 npm 转义命令名后错误解析相对目录。
仍执行真实离线 npx、通用目标及两个显式 Agent 安装和 hooks 不执行断言，
不改变生产安装器或测试时限。
根 workspace 保持 private。每个交付包都有 `deliverable.yaml`、`files` 清单和
真实 `publint --strict` 检查，不把零任务当作发布验证。
Check Spec 组件和 Check viewer App 是 private 成员，不加入这五个 npm 交付项。
Markdown Reader 也是 private App；构建只生成 CAR，运行需要当前 CLI 的
`context.inspectBundle`。它不自动注册、发布或执行链接目标。
Swarm Explorer 同样为 private Bundle App，使用共享 State 类型契约，只读浏览内置
`local` Swarm 与自托管 Hub Swarm 快照；
构建不导入设备 Store、不注册关联或发布到 Swarm。
根 `ipab build` 只做通用组装，App 准备由项目显式调用 `prepareApp` 完成；
迁移及验收边界见 [MVP 实现](docs/mvp-implementation.md)。
Check SDK 同样 private；其显式模板的真实测试覆盖 STDIN 输入、正常业务失败报告
提交，以及原始 Check model 根 CID 在 App／Result 中的准确复用。
Open SDK 与 Open Note App 同样是 private 成员，通过现有 workspace/Turbo 自动进入
build、typecheck、test、test-ci 和完整覆盖率门禁，不加入 npm 交付清单。
Office Opener 也是 private Bundle 成员，支持六种准确 Office 类型；
构建不导入或发布，运行只导出本地副本并调用系统默认应用，不回写编辑结果。
`@ipab/bundle/open` 独立定义并校验 v1 Descriptor；SDK 显式选择回环 Web／官方 MCP
Streamable HTTP 服务，stdout 单行发现、stderr 诊断，tab 关闭不结束 MCP。
标准 App/Editor/Format、隔离 Session、原格式 Checkpoint 和显式 IPC 最终
Bundle 协议见 [Open App](docs/open-app.md)。声明支持类型从适配器生成，不维护
平行列表；普通 App 输出空间保持兼容。真实 HTTP handshake/list/read/tool、
共享编辑、Finish 响应排空、在途取消及 App CAR exec/open 是 release-e2e；
日常 CI 仅运行其 unit/mock。试用与定向验证见 [Open Note](bundles/open-note)。
它们的日常测试包括有界 Markdown 引用、静态校验器、移动／桌面 hydration，
以及真实 App CAR 读取示例 Content Bundle 后的内容 SSR 与关闭行为。
Check Viewer 的仓库构建使用独立临时 CLI 状态目录，不读取或修改设备已有的
Store 配置，完成后只清理本次创建的状态目录。
private [Bug desk](bundles/bug-app/README.md) 提供 Bug v1 类型、可编辑 Web Open
App、
内容示例和新建模板，支持随 Bundle 保存图片／视频。构建仅生成 CAR，
不自动发布或注册；沿用 Open SDK 的不可变 Checkpoint／Finish 协议。
private
`@ipab/slides-spec`、`@ipab/slides-templates`、[Slides App](bundles/slides-app/README.md)
与 [Slide Template Viewer](bundles/slide-template-viewer/README.md) 提供内容与
版式分离的 HTML Slides 开放格式与播放／协作编辑能力，均通过 workspace/Turbo
进入日常检查与覆盖率门禁，不加入五个 npm 交付项；构建仅生成 CAR，不自动导入或发布。
Bundle／Builder 测试覆盖 Markdown frontmatter、入口字节保留和 Agent Skill
示例 CAR；CLI 测试覆盖通用 Template
Bundle 初始化，不从类型 Schema 生成默认数据。
Bundle entry 不含 defaultValue；Template
parameters 的 default 仍是渲染参数默认值。
Builder 的各测试任务将 Skill 示例
源文件纳入 Turbo 缓存输入，不将示例生成的 `dist/` 作为输入或资源。

## 工程命令

| 命令                 | 用途                                                     |
| -------------------- | -------------------------------------------------------- |
| `pnpm build`         | Turbo 按依赖顺序构建成员                                 |
| `pnpm typecheck`     | 检查根配置及所有成员类型                                 |
| `pnpm lint`          | 全仓库 lint，包括根配置、成员源码与测试                  |
| `pnpm format-check`  | 只读格式检查                                             |
| `pnpm format`        | 有意修改格式时使用                                       |
| `pnpm test`          | 单轮成员测试，不开启覆盖率                               |
| `pnpm test-ci`       | 日常成员 unit/mock 白名单，不开覆盖率                    |
| `pnpm test-coverage` | 成员覆盖率及四项门槛检查                                 |
| `pnpm lint-package`  | 构建并检查声明该命令的交付包                             |
| `pnpm check-ci`      | 日常完整静态检查与关键行为验证                           |
| `pnpm check`         | 与 check-ci 相同的日常静态检查、unit/mock 与包检查       |
| `pnpm check-release` | 静态检查、全部测试及覆盖率、包检查、安装 smoke，失败即停 |
| `pnpm clean`         | 清理根和直接成员的 dist、coverage、Turbo 输出            |

`format-check` 使用 Prettier 的内容缓存，缓存保存在忽略的
`node_modules/.cache/` 中，不依赖文件时间戳。
共享 Vitest 配置将每个成员限制为最多两个 worker，避免根测试并行执行成员时，
文件密集型用例因磁盘争用超时；不增加用例时限或自动重试。
测试内调用 CLI 时使用独立临时 `--state-dir`，不读写开发者默认状态目录，
并在清理目录前等待仍在执行的调用结束。纯数量上限测试优先模拟目录枚举，
不要为触发一个边界实际创建、读取数千个空文件。
`lint` 通过 Turbo 的根任务 `lint-workspace` 执行同一条全仓库 type-aware
ESLint 命令。缓存输入包含整个仓库的非忽略文件和所有代码成员构建后的
`dist/**/*.d.{ts,cts,mts}`，以及 Node 路径和影响解析的 Node 环境变量；
跨包源码、类型声明、依赖锁文件或 lint/TypeScript 配置变化都会重新检查。
不使用可能漏掉跨文件类型变化的 ESLint 单文件缓存。
需要绕过任务缓存时可直接执行 `pnpm lint-workspace`。

## 依赖安装与集成验证

若脚本启动前报告 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 且提示
`version not present in registry manifest`，先检查当前设备 registry 的元数据
和锁文件变更，不关闭 `minimumReleaseAge` 或 `verifyDepsBeforeRun`。
确认缺失的传递依赖后，可用
`pnpm -r update --lockfile-only --depth Infinity <package-name> ...`
定向重新解析，再执行 `pnpm install --frozen-lockfile` 和 `pnpm check`。
不要将设备专用 registry／代理地址写入共享锁文件。

`pnpm build` 将 `templates/{node,web-app,mcp-app,open-app}` 构建为
`apps/cli/dist/builtins/template.{node,web-app,mcp-app,open-app}.car`，检查准确模板类型、CAR 完整性
和实际渲染；失败阻止 CLI 构建成功。CLI 交付清单包含这些 CAR，
这些 CAR 仅用于新 Swarm 首个 HEAD 的初始化 seed，不提供 builtin
pin 或运行时回退。
创建 journal 保存准确 CAR 字节及 root；恢复不依赖后来安装的 CLI 资源。
运行时不重建模板，也不读取仓库模板目录。Turbo 将模板源码纳入 CLI 构建缓存键，
CLI 的 test 与 test-coverage 先构建自身以准备资源。

CLI 同时将 `skills/ipab` 构建为 `dist/builtins/skill.ipab.car`，校验 Markdown
入口、准确 Skill 类型及 seed 加载器 CID。Skill 源码参与 CLI
build 的 Turbo 缓存键，
用于新 Swarm 首个 HEAD 播种和 doctor 的 Agent 引导安装，
不提供运行时 builtin pin／source／export；
运行时不读取仓库源码。`skills list/sync` 通过所选 Swarm 根 State Bundle 的
skillPath 发现（旧 v2/v3/v4 使用 Meta），
明确授权后调用固定官方 npx skills@1.9.1 全局安装；不执行 Skill 脚本。
公开 Agent API 与 installer 要求 Node >=22.20.0；经用户确认，所有代码包和
生成模板的最低 Node 统一为 22.20.0。测试使用可注入进程边界及隔离 HOME，
不触碰开发者全局 Skills。

`pnpm build` 后执行 `pnpm test-package-smoke` 只做 npm 交付安装 smoke：
从 `deliverable.yaml` 发现七个非 private 交付包，分别打包为 tarball，
在独立临时消费目录从这些 tarball 安装，加载公开 JS 入口并运行 CLI `--version`。
CLI 另用隔离状态目录执行 `pin list`，确认不再暴露 seed builtin pins，
并只读验证安装后的 Skill seed CAR 可加载；
不读取或修改用户状态。
内部依赖用临时 pnpm overrides 映射到本次 tarball，不链接 workspace；
不安装开发工具、不做类型编译，不创建模板项目、不构建或启动 Viewer。
业务行为由各包现有测试覆盖，不在此重复。
使用当前设备 registry，关闭 Corepack 联网；临时配置只允许既有 esbuild 构建脚本，
不修改设备策略、个人 Store 或 CLI 状态，结束后清理本次临时目录。
既有 package-smoke 补丁将根仓已批准的 `minimumReleaseAgeExclude` 精确例外传入
隔离消费目录，使当天发布的 registry ABI 可安装；不关闭或降低发布年龄门槛，
也不扩大例外。缺失／非法例外配置明确失败。
该 smoke 仅在发布前的默认环境和 Node 兼容矩阵执行，不进入每次 PR/main push。
通用机制由独立 devtool 包 `@silvermoon-work/devtool.package-smoke` 提供：
通过真实 pnpm workspace 列表发现非 private 成员、打包、隔离安装及清理，
不自动构建源码。根命令直接调用
`package-smoke --verify scripts/package-smoke.mjs --allow-build esbuild`；
`scripts/package-smoke.mjs` 只声明 IPAB 的基本启动验证，复制到临时消费目录执行，
其 package imports 解析到安装后的 tarball。验证文件须是独立 `.mjs`，
不依赖原目录的相对模块或资源。命令有五分钟超时，失败立即停止；
临时目录不是安全沙箱。

## Workspace

- private [`@ipab/testcase-template`](bundles/testcase-template) 构建标准数据式
  Template Bundle；使用既有 `templates render` 生成顶层 `test/<name>` private
  测试源码 workspace。模板源码、Template Bundle、生成源码、Test Case Content
  Bundle 与执行器是不同阶段。首个项目为 `test/shell-smoke`，源码纳入版本管理，
  `dist/` 与运行报告忽略。普通 build/check 不安装、执行 hooks、启动 Docker
  或执行 trusted assertion；运行须单独调用既有 Testlab 并显式 `--trust`。
  生成项目复用 `@ipab/testlab/case`
  类型／解析器与共享 Builder，不复制类型 Schema。
  顶层场景的范围、实测状态与运行方式见
  [E2E Test Plan](test/TEST_PLAN.md)；Docker 场景仅手工触发，
  不加入 CI 或 release gate，源码的静态检查与 unit/mock 测试仍进入根 check。

- private [`@ipab/testlab`](packages/testlab) 是可复用 Docker 开发工具，
  位于 `packages/testlab`，不加入 npm 交付项。严格类型、type-aware lint、
  共享 Vitest 与四项 90% 覆盖率门禁保持不变。
  `test-ci` 只运行 unit/mock；完整 `test`／`test-coverage` 的
  Docker `release-e2e` 明确要求 Linux Docker Engine 和预先准备的本地镜像，
  缺失时失败，不隐式下载或跳过。显式执行
  `node packages/testlab/dist/bin.js prepare` 后运行完整测试；
  Release validation 在完整验证前执行该在线准备阶段。
  本地 YAML Test-case Content Bundle runner 必须显式 `--trust`；容器持久
  shell 与宿主机隔离 worker 中的命名 JS 断言均是可信代码，不是沙箱。
  自动报告保留自然语言意图和实际输出，代码断言失败不得被人工描述改写为通过。
  新 workspace 使用无冒号的同名 Node 脚本接口，不重构既有成员的直接工具脚本。
- 新建成员按交付方式分类，不仅按是否可执行或是否 private 分类：
  - `bundles/`：`private: true` 且构建交付 Bundle/CAR 的 code workspace，
    用于显式发布到 Swarm；包括系统控制面 App 和测试配套 Bundle 产物。
    当前成员为 open-note、swarm-explorer、system-console、template-viewer、
    testcase-template、testcase-viewer。
    构建不得自动导入设备 Store、发布到 Swarm 或 npm。
  - `packages/`：可复用代码库、SDK 和开发工具，无论是否 private。
    被 Bundle 引用、使用 esbuild 编译 JS 或名称含 bundle 都不是迁入
    `bundles/` 的条件。
  - `apps/`：以 npm 包交付的可执行应用，当前为 CLI。
  - `test/`：顶层 `test/*` private E2E 测试源码 workspace，构建 Test Case
    Content Bundle，由独立 Testlab 执行；不是模板源码或运行结果目录。
  - `templates/`、`skills/`、`examples/` 保留专用布局，不纳入上述 code
    workspace 分类。
- pnpm workspace 同时包含 `apps/*`、`bundles/*`、`packages/*`、`test/*`。
  新成员保持两层布局，扩展根配置并声明独立 build/typecheck/test/test-ci/
  test-coverage，沿用共享配置和 Turbo 依赖图，不人为维护测试成员白名单。
  移动成员时同步锁文件 workspace links、跨包路径、缓存输入、测试夹具、
  清理范围与 Markdown 文档。不要仅因新目录而改变包名、private 或 npm 交付范围。
- 共享第三方依赖放在 pnpm catalog，内部依赖使用 `workspace:*`。
- `bundles/testcase-viewer` 构建只读用例 App/source CAR，复用
  `@ipab/testlab/case` 的准确类型和语义校验；打开内容不导入断言 JS、
  不执行 shell 或启动 Docker。Viewer 测试不要求 Docker，
  真实 App CAR／HTTP 验证标记为 release-e2e。
- 根包保持 private，不发布整个 workspace。
- TypeScript 源码和测试保持 strict，并由 type-aware ESLint 检查。
- 每个 code package 扩展根 TypeScript 配置，并独立声明 build/typecheck。
- 测试用共享 `vitest.config.ts`，在成员目录显式指定
  `--root . --config ../../vitest.config.ts`。
- `pnpm test` 为单轮非 coverage 测试，`pnpm test-coverage` 执行覆盖率。
  同一个 worktree 的 `pnpm check-release`／`pnpm test-coverage` 必须顺序运行；
  Vitest 对共享 coverage 目录加锁，另一轮运行未结束时不要删除锁或报告目录。
  需要并行验证时使用独立 worktree，或直接调用 Vitest 并明确指定独立
  `--coverage.reportsDirectory`；这不替代提交前的根 check。
- 共享或资源紧张的开发机可设置 `VITEST_MAX_WORKERS=1` 后执行上述命令；
  Turbo 显式传递并将该值纳入各测试任务缓存，避免不同 worker 设置误用缓存。
  这只限制并发，不改变测试选择、timeout 或覆盖率门槛。
- 全部四项全局覆盖率门槛为 90%，包含未测试源码，不使用 `passWithNoTests`
  隐藏缺失测试。日常测试不生成部分 coverage 报告或将其冒充全量覆盖率；
  完整门槛由 `pnpm test-coverage` 和 `pnpm check-release` 执行。
- 根检查编排使用固定的 `npm-run-all2@8.0.4` 提供的 `run-s`：
  按参数顺序执行，首项失败立即停止并返回非零；不并行、不吞掉失败。
  该稳定版本兼容 Node 22.15.0；9.x 要求更高的 Node，不能自动升级。
  根 `test-ci` 直接调用 Turbo，成员直接调用 tsc、Vitest 和 publint，
  不保留纯转发文件。根 scripts 只保留 link-cli 与项目 package-smoke 验证；
  成员中生成 CAR／AJV 等实际构建逻辑保留，使用标准 Node 子进程调用本地 tsc。
  此命令优先约定及与标准脚本接口的差异见项目指导。
- 所有适用成员 minimum engines.node 保持 22.20.0；修改最低消费环境需明确决定。

对单个成员执行依赖感知验证：

```sh
pnpm exec turbo run test --filter=<package-name>
```

不要把成员测试移到根目录或人为维护包列表。Turbo 读取真实 workspace
及依赖图；共享配置的变化参与缓存失效。

`clean` 只移除受信任 workspace 布局中的指定生成目录，不清除依赖、内容 Store
或其他仓库。不要对不可信目录布局执行清理。

## CI 与交付

### rc.19 发布与验证基线

2026-12-09 核对的准确 `main` SHA 为
`bba7bd962244e786a5fec7dd29ad44d815592882`：
[CI](https://github.com/silvermoon-work/ipab/actions/runs/48152852612)、
[Release validation](https://github.com/silvermoon-work/ipab/actions/runs/48152853935)
在默认 Node 26.14.0、22.20.0、24.11.1 三环境及聚合检查全部成功；
完整验证包含四项 90% 覆盖率门槛、全部 E2E 和七包安装 smoke。

逐包发布结果按依赖顺序为
[Store rc.9](https://github.com/silvermoon-work/ipab/actions/runs/48155493952)、
[Bundle rc.13](https://github.com/silvermoon-work/ipab/actions/runs/48155796155)、
[Builder rc.13](https://github.com/silvermoon-work/ipab/actions/runs/48157265850)、
[Open SDK rc.2](https://github.com/silvermoon-work/ipab/actions/runs/48157952400)、
[CLI rc.19](https://github.com/silvermoon-work/ipab/actions/runs/48158520806)
（版本均为 `0.1.0-rc.n`）；Web App SDK／Bundle Viewer SDK 复用 `0.1.0-rc.0`。
仅发布 `rc`，`latest` 未动。

上述为核心仓准确 SHA 的自动化与发布证据，不代表最新 RC 的真实跨设备完整闭环。
三外仓当前 `main` 仍主要使用 CLI rc.16、Bundle rc.11、Store rc.7、Open SDK
rc.0；其旧依赖 CI 成功不能替代新组合验证。
M4 仍未整体验收，剩余验收边界及源台账见
[路线图 M4](docs/release-roadmap.md)。
Silvermoon Check 只校验协议与状态，不是真实测试或用户接受的替代证据。

### rc.12 已发布

CLI `0.1.0-rc.12`、Store `0.1.0-rc.6`、Bundle／Builder `0.1.0-rc.10`
和 Web App `0.1.0-rc.7` 已从准确提交
`d38cb77323c24e129e8da3b58a596b1516694375` 发布至 `rc`。
Store 与 Web
App 有交付源码变更；Bundle／Builder 随 workspace 运行时依赖重新交付，
不改变其 Bundle／CAR 语义。发布顺序为 Store → Bundle → Builder → Web App → CLI，
每包发布后确认 registry 依赖可用，再推进下一包；不发布 private
workspace 或 Silvermoon。
开发 Node 仍为 26.14.0，消费者最低 Node 保持 22.20.0。

`release/rc12` 从 `03da623318217fafdda3c38fc8e4bdedbe216e23` 的最新
`origin/main` 建立，包含 Swarm UnixFS 文件操作、Pivot 就绪观测与主动复制、
Store 批量保留及 Web App 协议更新。所有门禁修复留在该 release 分支；
准确最终提交须通过日常 CI、三环境完整 Release validation 和聚合检查，
再合并回 `main` 并逐包授权 Trusted Publishing，仅使用 `rc`，不改动 `latest`。
此前完整验证的 CLI 分支覆盖率为 89.84%，低于既有 90% 门槛；
不能复用失败提交或降低门槛作为本轮发布证据。
本轮补齐 Pivot 复制请求与就绪响应的行为测试。Skills CLI 测试同时用
`TASK_CONTENT_CONFIG` 隔离内容 Store，不能把 `--state-dir` 或传给 `runCli`
的 HOME 当作内容 Store 隔离；内容配置读取进程环境。UnixFS 测试夹具使用系统
临时目录，Windows 同步路径通过 `realpathSync.native` 消除短文件名别名。
测试断言、超时和覆盖率门槛保持不变。

该准确提交的
[release 分支 CI](https://github.com/silvermoon-work/ipab/actions/runs/47327884273)、
[三环境完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/47327886234)
及
[main-push CI](https://github.com/silvermoon-work/ipab/actions/runs/47329924707)
均已成功，包括原四项 90% 覆盖率门槛、真实 E2E 和五包安装检查。
已按顺序完成
[Store](https://github.com/silvermoon-work/ipab/actions/runs/47330767249) →
[Bundle](https://github.com/silvermoon-work/ipab/actions/runs/47331459474) →
[Builder](https://github.com/silvermoon-work/ipab/actions/runs/47332150511) →
[Web App](https://github.com/silvermoon-work/ipab/actions/runs/47332565453) →
[CLI](https://github.com/silvermoon-work/ipab/actions/runs/47333226955)
的 Trusted Publishing，未修改 `latest`。
新版本元数据曾短暂尚不可见；等待同步后，仅重试后继包的只读 dry-run 门禁，
确认依赖可用才推下一个准确 tag，未移动 tag、跳过生命周期检查或重新发布已成功的包。
本发布记录是后续文档更新，不改变冻结发布提交和 tag。

### rc.11 已发布

CLI `0.1.0-rc.11` 与 Web App `0.1.0-rc.6` 已发布至 `rc`；Store
`0.1.0-rc.5`、Bundle `0.1.0-rc.9`、Builder `0.1.0-rc.9` 交付源码未变化，
继续复用已发布版本。准确提交为 `a20dbe0f6815044c60d8f44dcf32c3ac6a053ede`，
[Web App 发布](https://github.com/silvermoon-work/ipab/actions/runs/47068555423)
与 [CLI 发布](https://github.com/silvermoon-work/ipab/actions/runs/47069049710)
均成功；private workspace 未发布。
Node 最低版本保持 22.20.0，开发 Node 保持根 `.node-version`。
本轮包含内置单机 `local` Swarm、本地 Bundle 目录快照打开、Template Viewer
文件树与 solo self-Pivot 发布、Web App `disconnectGraceMs` 配置以及测试／CI
门禁性能优化。
发版基于从最新 `origin/main` 拉出的 `release/rc11` 分支锁定基线，门禁修复
提交到该 release 分支，待最终准确提交通过日常 CI 与三环境完整 Release
validation 并合并回 `main` 后逐包发布。

### rc.10 已发布

CLI `0.1.0-rc.10`、Bundle／Builder `0.1.0-rc.9`、Store／Web App `0.1.0-rc.5`
已从冻结提交 `05fe5433172d2bf45c3c0cff9e90e8d9d92ea157`
按 Store → Bundle → Builder → Web App → CLI 顺序发布到 `rc` 通道。

### 日常快速验证

所有指向 `main` 或 `release/*` 的 PR 以及 `main` / `release/*`
分支 push 执行冻结安装与 `pnpm check-ci`，保留默认 Node、
22.20.0、24.11.1 三个环境及全部格式、构建、严格类型、type-aware lint
与包检查。`CI verification (v2)` 要求全部 job/matrix 成功，不是完整发布证据。
本地 `pnpm check` 使用同一日常范围，不再运行 E2E 或完整覆盖率。

成员 `test-ci` 使用同一共享 Vitest 配置和成员 root，
通过 `--tags-filter '(unit or mock) and !release-e2e'` 显式允许 unit/mock。
未标记的新测试不会自动进入 CI；每个测试必须在用例或 suite 上声明分类。
分类依据测试边界，不依据耗时或文件名：

- `unit`：隔离函数、解析／校验、内存数据结构、组件及本地文件适配器单元测试。
  可以用临时文件、内存 CAR 和模拟 DOM；不启动真实应用、服务或构建链路。
- `mock`：外部进程、网络／服务、应用 context 或存储端口被替换的测试。
  例如 package-smoke 的 spawn mock、浏览器 bridge mock 和内存 Store source。
  spy 后继续调用真实 spawn／服务不算 mock。
- `release-e2e`：真实 tsc/esbuild/Vite 构建链路、启动构建结果或 CLI 子进程、
  App exec/open、真实 HTTP 服务、Store／SQLite 持久保留及恢复等集成验证。
  不论快慢都只在发布前测试中跑；不能标 unit/mock 来绕过此边界。

混合文件逐用例分类，纯同类 suite 可以继承分类。CI 的显式 E2E 排除优先于
unit/mock 标签，避免被错误双标的测试进入日常验证。
全部原断言、超时和完整执行入口保留，不通过 skip、删测试或降低覆盖率提速。
完整执行使用 `pnpm check-release`；开发时可以显式用 `pnpm test` 或
`pnpm test-coverage` 调试完整测试，它们不是日常 CI 入口。
相关构建保留取消信号，清理前等待在途子进程关闭；不访问共享 daemon 管理接口。

CLI 集成夹具拥有其启动的 CLI／App 进程树，绑定当前测试的取消信号，
超时或清理时先终止并等待进程关闭，再关闭 Store 和删除状态目录。
同进程调用 `execute` 也由夹具跟踪；先调用 `work.stop()` 等待执行及恢复写入结束，
再关闭 State，不能在超时后让执行继续访问已关闭的数据库或删除的文件。
通用 CLI 集成夹具和 Swarm workflow 使用 `realpath(tmpdir())` 下各自新建的
独立目录，不把临时 Store／SQLite 的同步写入固定到源码工作区卷；
Windows 短路径或 junction 先规范化，权限检查和 FULL durability 保持不变，
完成后只清理本次分配的目录。
独立的空输出成功与失败不提交输出各自验证，不共用一个超时预算。
App 程序的动态依赖及非法预编译 CJS 矩阵直接调用构建使用的同一验证函数，
仍运行真实 esbuild；代表性完整严格 tsc／hook／CAR 构建和失败不覆盖旧产物
断言保留在完整集成测试中。Markdown Reader 的真实 React 模块和 Gateway
deadline 测试的 HTTP 依赖在测试模块收集时导入，不将冷转换成本放进
行为测试的 beforeAll hook；生产路径的懒加载与 HTTP deadline 断言保持不变。
Swarm workflow 夹具使用真实编码、准确类型、四个不同模板与一个 Skill 的精简
seed Bundle，并在用例间清空 mock State 表；不为测试关联／缓存／pin 反复写入
完整交付模板。真实默认 seed 的完整资源仍由模板、Skill、打包和 Kubo 旅程验证。
App 子进程的 IPC client 和独立 State 入口使用轻量错误／参数守卫；
IPC client 不通过路径／分块辅助函数导入宿主的 Bundle／Store 模块图，
State 配置读取也不实例化或导入 Store
runtime。宿主仍执行完整内容、类型和权限校验。独立 Node 进程的
导入限制回归保护这个启动边界，原路径校验和分块上限不变。
Swarm workflow 每例重置一次性故障注入；清理时等待在途 workflow／setup 完成，
再还原 mocks、关闭实际分配的 State／Store 并删除夹具，避免超时后污染下一例。

Turbo 为 `test-ci` 单独缓存，依赖成员自身 `build`，确保导入当前构建资源；
测试源码、成员脚本与共享 Vitest 配置参与缓存失效。
它不写 coverage，也不与完整 `test-coverage` 共享任务缓存；
测试分类、成员过滤命令和共享配置变化均使缓存失效。

修改元数据、模板或包导出时，先定向验证，再跑原门禁：
纯 App 元数据和内存模板渲染进日常测试；资源路径、真实模板编译、
CAR 替换失败保护、Viewer 三种输入和跨账号发布仍在完整测试中执行。
修改公开入口后可先构建并运行 `pnpm test-package-smoke`，以早点发现
消费端的导入错误；不能用 workspace import 或定向 coverage 代替发布验证。
成员需要增加跨包测试输入时，在成员 `turbo.json` 继承根任务，
用 Turbo 的 `--dry=json` 确认 `dependsOn`、`VITEST_MAX_WORKERS` 和
`coverage/**` 没有丢失。Check Viewer 的完整测试还依赖仓库 Check 示例；
CLI 构建保留四种 Swarm seed 模板和 Skill 源码，不读取 `apps/cli/test/`；
只改 CLI 测试或夹具会使测试缓存失效，但不需要重建 CLI。
CLI 完整测试还读取 React Viewer 模板和根 `package.json` 的 `packageManager`。

### 发布前完整验证（只读）

**IPAB 所有 npm 发布仅从专用 `release/*` 分支（如 `release/0.1.1`、
`release/0.2.0`）执行，绝不直接从 `main` 发布。**
需要准备发布时，从基线拉出独立 `release/<x.y.z>` 分支锁定发布线，在该分支上完成
版本准备与所有 gate failure 修复；`release/*` 分支不合并回
`main`，修复按需选择性
`cherry-pick` 回 `main`。每次推送至 `release/*` 均会自动触发日常
[CI](.github/workflows/ci.yaml)。准备就绪后，仅从目标 **`release/*`**
分支手动触发
[Release validation](.github/workflows/release-validation.yaml)（从 `main`
或其他
分支触发会被显式拒绝），输入当前 dispatch 选定的完整发布分支 SHA。输入必须等于
workflow 自身 `head_sha`，不能用另一个提交的 workflow 状态为目标提交背书；
分支前移后需要重新选择并验证新的准确 SHA。

1. 先核对 dispatch 分支匹配 `refs/heads/release/*`、准确 SHA 匹配
   `inputs.sha === GITHUB_SHA === HEAD`，并拉取校验该 SHA 为
   `origin/${GITHUB_REF_NAME}` 的祖先。
   完整验证不重新实现日常 CI 证据门禁；两个 workflow 的最新执行结果在实际发布
   生命周期中由 `scripts/lib/publish-gate.mjs` 统一检查。
   推送 release tag 前，目标准确 SHA 必须同时满足：属于至少一个
   `origin/release/*` 分支祖先，且在同一精确 SHA 上最新 `ci.yaml`（`release/*`
   `push`）与 `release-validation.yaml`（`release/*`）均为 `completed/success`；
   不能用 `main`、PR 或旧 SHA 的成功结果替代发布证据。
2. 冻结安装，在默认 Node、22.20.0、24.11.1 上执行真实
   `pnpm check-release`：格式、构建、类型、lint、完整 test-coverage
   （不带 tag filter，所有测试及四项 90% 覆盖率门槛）、包检查，
   最后 7 包 tarball 安装、JS 入口加载和 CLI / Hub smoke。
3. 只有目标检查与全部完整矩阵成功，才产生 `Release verification (v2)`。
   旧 `Release verification (v1)` 及新的日常汇总均不能单独作为完整发布证据。

该 workflow 是 dry-run 验证，不含 publish、tag、dist-tag、远程制品上传或
写权限。每个 workflow 自己负责完整测试选择、矩阵及汇总失败传播。
仅运行本地 `pnpm check-release` 不构成发布授权/远程证据。

### 单包 npm 发布

Trusted Publisher 的约定为 `silvermoon-work/ipab`、
`publish-npm.yaml`、environment `npm`，每个包须允许直接 `npm publish`。
在 GitHub 配置 `npm` environment 的保护规则和所需审批，不放 npm token。
只使用 GitHub-hosted runner 和 npm >=11.5.1 的 OIDC Trusted Publishing。

每个实际发布包的 `deliverable.yaml` 仅声明 `type: npm`，包名和版本由同目录
`package.json` 读取。发布 tag 为 `@ipab/<包名>@<准确版本>`，
由准确包名派生，不另配 tagPrefix。一个 tag 只发布一个包；创建并推送 tag 是对准确包、
版本和提交的显式授权。不得自动创建、移动或批量推送 release tag。
手动 `workflow_dispatch` 仅允许从 `release/*` 分支触发（显式拒绝 `main` 及其他
分支），须提供匹配该发布分支的准确 SHA、包名和版本，始终 `--dry-run`；
它仍须满足相同的 `origin/release/*` 祖先、远程证据与依赖可用性门禁。

上轮已按 `bundle` → `bundle-builder` → `cli` 顺序发布
`0.1.0-rc.4`；`ipfs-store` 复用已发布的
`0.1.0-rc.2`，`web-app` 复用已发布的 `0.1.0-rc.1`，
两者没有交付源码变更，不重复发布。各包 workspace 依赖由 native pnpm 转换为所引用
包的准确版本，因此必须逐包确认内部依赖可用后再发布下一包。
候选版本变更不是发布授权；确认最终 commit 后逐包批准 tag。

上一轮已发布 Bundle、Builder、CLI 的 `0.1.0-rc.5` 和 Web App 的
`0.1.0-rc.2`。Bundle 提供 Scope 请求重试与 Open Descriptor；
Builder 重新绑定新版 Bundle；CLI 包含 Kubo 安装进度与取消、受保护状态目录
和搜索本机别名输出；Web App 提供可选 Open 接口的显式服务生命周期。
Store 交付源码未变化，仍复用 rc.2。
发布提交为 `22117dda782d740627b4c20fe7c4aed5d0a49704`，准确 SHA 的日常 CI
和三环境完整验证均通过，再按 Bundle → Builder → Web App → CLI 顺序发布。
四个包均使用 `rc` dist-tag。

### rc.9 发布结果

仅 `@ipab/cli@0.1.0-rc.9` 发布到 `rc`，准确提交为
`4f26a7e1739eb083d09b95c7a068c8f770baded0`。
该提交的
[日常 CI](https://github.com/silvermoon-work/ipab/actions/runs/46675009066)
和
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/46675025712)
均通过默认 Node、22.20.0、24.11.1 及全部 v2 聚合检查。
默认环境 CLI 全部 798 项测试通过，statements／branches／functions／lines 为
93.79%／90.06%／95.63%／94.28%；全部 workspace 门槛、真实 Kubo 旅程和五包隔离
安装 smoke 均通过。

[单包 dry-run](https://github.com/silvermoon-work/ipab/actions/runs/46677000522)
成功后，创建唯一映射到上述提交的 `@ipab/cli@0.1.0-rc.9` tag，
[Trusted Publishing](https://github.com/silvermoon-work/ipab/actions/runs/46677301570)
通过安装的生命周期 gate 并完成实际发布（非 dry-run）。
Bundle／Builder 复用已发布 rc.8，Store／Web App 复用已发布 rc.4；
未重复发布依赖、移动已有 tag、修改 `latest`、更新设备或部署 Worker。

本轮修复包括后台就绪记录删除／读取竞态和源码／交付入口一致性。
真实 Kubo 夹具显式停止自己启动的 IPAB 管理器后再关闭所属 Kubo，
离线缓存断言前也排空这些管理器；不读取或控制开发者已有进程。
Windows 完整并行测试曾触发既有 5 秒用例超时，完整发布证据以上述准确 SHA 的
远端三环境结果为准；未调整既有超时、排除代码或降低覆盖率门槛。

### rc.8 发布结果

最终发布 SHA 为 `2eebac149aa77d3b48b4a0c736a6189f59163b2e`，包含缓存缺失
自动拉取的 bug fix。该准确 SHA 的
[日常 CI](https://github.com/silvermoon-work/ipab/actions/runs/46643657629) 和
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/46643656858)
均通过默认 Node、22.20.0、24.11.1 及两个 v2 汇总检查。
三环境 CLI 全部 772 项测试通过；statements／branches／functions／lines 为
93.87%／90.12%／95.93%／94.34%。所有 workspace 门槛、真实 Kubo E2E
及五包隔离安装 smoke 均通过。

| 包                     | 准确版本     | 成功发布证据                                                                    |
| ---------------------- | ------------ | ------------------------------------------------------------------------------- |
| `@ipab/ipfs-store`     | `0.1.0-rc.4` | [46645363578](https://github.com/silvermoon-work/ipab/actions/runs/46645363578) |
| `@ipab/bundle`         | `0.1.0-rc.8` | [46646315460](https://github.com/silvermoon-work/ipab/actions/runs/46646315460) |
| `@ipab/bundle-builder` | `0.1.0-rc.8` | [46646934141](https://github.com/silvermoon-work/ipab/actions/runs/46646934141) |
| `@ipab/cli`            | `0.1.0-rc.8` | [46647653030](https://github.com/silvermoon-work/ipab/actions/runs/46647653030) |

四个 tag 映射同一准确 SHA，依照依赖顺序逐包 Trusted Publishing 到 `rc`；
Bundle 首次 dry-run 因刚发布 Store 的元数据传播延迟被阻断，等待传播后原 run
第二次检查成功，再创建 Bundle release tag。没有重复发布、移动 tag、跳过生命周期
或修改 `latest`。Web App 没有运行时代码变化，继续复用已发布 rc.4；
private SDK／App 不发布 npm，也未更新设备或部署 Worker。
本机保持 NRM 选择的 Tencent registry；镜像索引暂不可见不代表正式发布失败。

### rc.7 候选与兼容性收口

候选版本为 CLI／Bundle／Builder `0.1.0-rc.7`、Web App `0.1.0-rc.4`、
Store `0.1.0-rc.3`，private SDK 和 App 不新增 npm 交付项。
用户已明确批准全部代码包最低 Node 统一提高至 22.20.0，以满足直接依赖
`skills@1.9.1` 的安装约束；不关闭 engineStrict，不只提高 CI 而保留错误消费声明。
生成模板和 cf-tools
payload 同步该最低版本；开发 Node 仍由根 .node-version 指定。
因此 Store 虽无交付源码行为变化，也因消费者最低环境变更准备新版本。
内部依赖保持 workspace 语义，native pnpm 打包为候选准确版本；
发布顺序为 Store → Bundle → Builder → Web App → CLI，逐包确认依赖可用。

候选选择性补回冻结 rc.6 的 Windows ACL 优化、只读诊断／安装恢复和
持久 pin 边界回归，以及真实集成夹具修复；保留新 Swarm／模板／Open App 行为。
Skills mock 用例的 secureNew 仅保留真实路径类型校验，避免在事务行为测试中
反复启动 PowerShell；真实 ACL 仍由 state-storage 集成回归检查，门槛不变。
发布必须最终准确提交的日常 CI、三环境完整 Release validation 及汇总全部成功，
不以本地或旧提交的通过替代；候选版本本身不表示已发布。

本地收口验证已通过完整 `check-release`：CLI 40 个文件、
702 passed／1 skipped，statements／branches／functions／lines 为
94.23%／90.02%／95.69%／94.71%。新增 Skills ledger／指纹预算／确认竞态、
安装器错误与进程退出清理测试，不调整四项 90% 门槛或测试 timeout。
完整 workspace coverage、真实隔离 Kubo 旅程和五包 tarball 安装 smoke 均通过；
该本地结果不替代最终提交的远端矩阵证据。

### rc.7 发布结果

最终发布 SHA 为 `59a25791bcfcd59ac2c5c0ff86ca565b00ae57a1`。
首次候选 `ba3e41d` 的日常 CI 成功，但 Linux 完整矩阵的 CLI 分支覆盖率
89.92% 使发布被阻断；随后补充不依赖 Windows 的 Skills 无 Agent 状态、
pending／缺失副本和文件数量预算回归，不降低任何门槛。
最终准确 SHA 的
[日常 CI](https://github.com/silvermoon-work/ipab/actions/runs/46570260659)
及
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/46570260466)
均成功，包括默认 Node、22.20.0、24.11.1 和两个 v2 汇总检查。
三环境 CLI 的四项覆盖率为 94.23%／90.07%／95.98%／94.66%，
所有 workspace 门槛、真实隔离 E2E 和五包安装 smoke 均通过。

| 包                     | 准确版本     | 成功发布证据                                                                    |
| ---------------------- | ------------ | ------------------------------------------------------------------------------- |
| `@ipab/ipfs-store`     | `0.1.0-rc.3` | [46571653266](https://github.com/silvermoon-work/ipab/actions/runs/46571653266) |
| `@ipab/bundle`         | `0.1.0-rc.7` | [46571923882](https://github.com/silvermoon-work/ipab/actions/runs/46571923882) |
| `@ipab/bundle-builder` | `0.1.0-rc.7` | [46572416509](https://github.com/silvermoon-work/ipab/actions/runs/46572416509) |
| `@ipab/web-app`        | `0.1.0-rc.4` | [46572529139](https://github.com/silvermoon-work/ipab/actions/runs/46572529139) |
| `@ipab/cli`            | `0.1.0-rc.7` | [46572808350](https://github.com/silvermoon-work/ipab/actions/runs/46572808350) |

五个 tag 均指向同一准确 SHA，依照依赖顺序逐包 Trusted Publishing 到 `rc`；
等待元数据传播后才继续下一个包，未移动 tag、关闭生命周期或修改 `latest`。
private SDK／App 不发布 npm，设备与 Worker 部署未变更。

### rc.6 冻结发布记录

用户授权将业务内容锁定在 `7722dcc`，并批准发布分支验证例外。
最终发布 SHA 为 `3bd38999e0c2c795d16483f36e709d24e9bac69f`；
相比业务快照只增加两个验证 workflow 的分支支持及贡献说明。
`release/rc6` push 执行相同日常 CI，显式 dispatch 执行相同的三环境完整验证。
`e4d77de` 是 ancestry-only merge，保留当时 main 的文件树不变，
同时让冻结提交真实成为 main 祖先，未伪造 Git refs 或替换共享发布门禁。
本次例外不将后续 Root State Bundle／Swarm
Meta、模板管理或 Skills 同步纳入 rc.6。

准确 SHA 的
[CI](https://github.com/silvermoon-work/ipab/actions/runs/46444970225)
和
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/46444991130)
均成功，包括默认 Node、22.15.0、24.11.1 和两个 v2 汇总检查。
依次使用原有 tag／npm environment／OIDC／包内 prepublishOnly 发布：

| 包                     | 准确版本     | 成功发布证据                                                                                   |
| ---------------------- | ------------ | ---------------------------------------------------------------------------------------------- |
| `@ipab/bundle`         | `0.1.0-rc.6` | [run 46447245371](https://github.com/silvermoon-work/ipab/actions/runs/46447245371)            |
| `@ipab/bundle-builder` | `0.1.0-rc.6` | [run 46447441924](https://github.com/silvermoon-work/ipab/actions/runs/46447441924)，attempt 2 |
| `@ipab/web-app`        | `0.1.0-rc.3` | [run 46447982922](https://github.com/silvermoon-work/ipab/actions/runs/46447982922)            |
| `@ipab/cli`            | `0.1.0-rc.6` | [run 46448255436](https://github.com/silvermoon-work/ipab/actions/runs/46448255436)，attempt 2 |

四个准确包名／版本 tag 均指向同一发布 SHA，发布 channel 为 `rc`，
Store 保持已发布 `0.1.0-rc.2`，不改动 `latest`。
Builder／CLI 首次被刚发布内部依赖的索引传播延迟阻断，
等待依赖可见后重试同一 run 成功；未移动 tag、跳过生命周期或放宽门禁。
本机保持原 Tencent registry，镜像索引可晚于官方发布；不因镜像暂不可见重复发布。
本次未部署 Worker 或更新设备。冻结分支／tag 不追加发布后文档；
本记录仅更新 main，后续功能进入下个 RC。
发布后在 main `650fe0f` 上补充本文时另跑根 `check`：
新 Skills 同步测试有 5 个 Windows timeout，并伴随 SQLite `EBUSY` 清理错误。
它们不在冻结发布 SHA 中，不回写 rc.6，不降低门槛，留待后续开发处理；
不能据此把 main 当前状态宣称为已通过 rc.6 的完整发布验证。

发布 workflow 用 `publish-gate target --json` 选择唯一包，构建并 lint 所选包及
构建依赖，然后使用 native pnpm 在包目录执行 `publish --no-git-checks`。
pnpm 负责 workspace/catalog 转换和打包；不发布 tarball、不跳过生命周期。
唯一的发布资格门禁是已发布 publish-gate 的 prepublishOnly：
它检查 Git/main ancestry、tag、包身份、OIDC、目标版本、RC 连续性、
runtime/peer 依赖可用性，以及两个 workflow 的最新准确 SHA 结果。
关闭 pnpm 的通用分支检查不关闭共享门禁的准确 SHA/main ancestry 校验。
目标版本已存在、RC 不连续、依赖不存在或 registry/API 失败均阻止发布。
Registry 包不存在或 HTTP 错误不是版本缺失的证明。
稳定 `x.y.z` 用 `latest`，`x.y.z-rc.n` 用 `rc`，不支持其他 prerelease；
不会递归发布依赖、上传远端制品或修改已有 dist-tag。

发布包的 `publishConfig.registry` 明确为官方 npm，以满足共享门禁的发布契约；
GitHub-hosted runner 的有效 registry 也必须与之相符，不通过 `--registry`
临时覆盖。
该字段只约束发布，不改变本机 NRM registry、安装或元数据查询的 Tencent 配置。
源码与 declaration/source maps 一起交付，
测试、开发脚本、coverage、配置和依赖目录不进入包。

### 发布分支门禁（`scripts/lib/publish-gate.mjs`）

全部 7 个 npm 交付包（`packages/{app-protocol,ipfs-store,bundle,bundle-builder,hub-protocol}`
与 `apps/{hub,cli}`）的 `package.json` 均准确声明：

```json
{
  "scripts": {
    "prepublishOnly": "node ../../scripts/lib/publish-gate.mjs check --workflow ci.yaml --workflow release-validation.yaml"
  }
}
```

`publish-npm.yaml` 在 checkout 后显式拉取
`+refs/heads/release/*:refs/remotes/origin/release/*`，通过
`node scripts/lib/publish-gate.mjs target --json`
选择唯一包，构建并 lint 后直接由
native pnpm 执行包内 `prepublishOnly` 生命周期（不能发布 tarball 绕过钩子）。
门禁强制保留全部安全不变量并将发布分支锚点收敛为 `origin/release/*`：

- **发布分支专用**：`workflow_dispatch` 仅接受 `refs/heads/release/*` 且要求
  `inputs.sha === GITHUB_SHA === HEAD`、强制 `--dry-run`；tag 推送要求
  `HEAD === GITHUB_SHA`、tag 指向精确提交且该提交是至少一个
  `refs/remotes/origin/release/*` 分支的祖先（显式拒绝 `main` 及非发布分支）。
- **精确 SHA 双 workflow 证据（AND）**：按文件路径与 API workflow ID 确认身份，
  要求同仓库、同完整 SHA 的最新 `ci.yaml`（必须为 `release/*` 分支 `push`
  事件）与
  `release-validation.yaml`（必须在 `release/*` 分支执行）均为
  `completed/success`，
  并在 registry 检查前后执行 TOCTOU 复核，拒绝验证期间新增 run/rerun/重建及
  API/分页失败；旧成功后的新 run/rerun 失败直接阻断，不搜索历史成功替代。
- **OIDC 与 fail-closed 资格校验**：要求 `id-token: write`
  OIDC 环境变量并拒绝任何
  `NPM_TOKEN` / `NODE_AUTH_TOKEN`；核对干净工作区、非 private 公开包身份、唯一
  `deliverable.yaml`（`type: npm`）、`latest`（稳定版）与 `rc`（`-rc.N` 从
  `rc.0`
  连续增长）通道、官方 npm
  registry 与无 scope 重定向、npm 目标版本缺失（严格区分
  404 `Not found` 与 HTTP 错误，fail-closed）以及全部 runtime / optional / peer
  依赖（含解析后的 `workspace:*` 与 `catalog:`）已在 npm 上可用。

标准 `PNPM_CONFIG_REGISTRY/ACCESS/TAG/PROVENANCE/DRY_RUN` 环境配置传入生命周期，
发布专用 registry 为官方 npm，并与 `publishConfig` 一致，`provenance` 固定
`true`，
手动 dispatch 的 `dry-run` 固定 `true`，只有显式 tag 授权才是 `false`。
`PACKAGE_INPUT` 传准确包名，Actions token 以 `GITHUB_TOKEN` 提供；
不保存 npm token，不使用 `--ignore-scripts`，也不自动运行/重跑证据 workflow。
单元测试位于 `scripts/test/publish-gate.test.mjs`，可通过
`node --test scripts/test/publish-gate.test.mjs` 验证全部正反向门禁路径。
IPAB 发布仍须另行授权，不因门禁检查成功自动发布。

代理先读 [AGENTS.md](AGENTS.md) 和 [项目指导](docs/agent-project.md)。

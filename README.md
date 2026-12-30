# IPAB

**InterPlanetary Artifact Bench**
— 面向人与 Agent 共同创作的内容寻址工作台（Human-Agent Co-Creation Workbench）。

以不可变 **Bundle** 为内容载体，基于 **L0 `ipab-kernel` + L1 本地宿主壳** 双层
架构，让人与 AI Agent 围绕同一份可验证的内容树、常驻服务、交互式会话与版本化
Handoff Note 协同工作。

> **当前 0.3.0 演进线说明**：本分支已完成向 L0 `ipab-kernel`（当前使用
> `@ipab/kernel@0.4.0-rc.1` /
> `@ipab/kernel-client@0.4.0-rc.1`）与 L1 本地宿主壳的迁移，彻底剥离
> `skill`（`skills@1.9.1`）、
> `template`（`liquidjs`）、`app-authoring`/`prebuild`（`esbuild`），并已将
> 旧自托管 Hub 与 TypeScript Store（`@ipab/hub`、`@ipab/hub-protocol`、
> `@ipab/ipfs-store`）退出主仓源码与 npm 交付。`@ipab/cli` 与 `@ipab/bundle`
> 生产交付均实现零 `@ipab/ipfs-store` 依赖（下游生态脱离与既有存量 Hub
> 服务下线迁移须另行推进，不因主仓退出自动完成）。L1 Trust Monitor 已正式切换至
> 内核强类型 `trust.changed` SSE 实时止损（含游标续传与
> `409 events.invalidCursor` 缺口恢复）+ 30 秒全量复核；**暂不提前修改包版本号
> 发版**，待全量端到端验收闭环后统一对齐发版。

Host 与内核之间仅使用 L0 ABI `2.0.0` 的 `/v2/`；本地 IPC 与 Gateway
仍提供 `/v1/`。L1 内容操作默认读写永久 `main` 根，显式 CID 仍读取固定
快照。L1 SSE 只发布 `main` 换头事件，不暴露内核根标识。Host 拒绝不匹配的
内核 ABI 或版本；不降级到旧协议，也不自动迁移旧库。

> 愿景与设计思路见 [Vision](VISION.md)；正式版路线图与生态拆分见
> [正式版路线图](docs/release-roadmap.md)。

## 为什么选择 IPAB

- **L0 内核单树内容面 + ABI 字节级一致**：由托管拉起的 `ipab-kernel`
  提供单机单树
  内容存储（`fs` / `bundle` / `app` / `binding`）与路径级 CAS（`--expect` /
  `--expected-head`）；`@ipab/bundle-builder` 对齐 `ipab-kernel` ABI §4.1 并经
  Golden Vectors 校验。
- **L1 本地宿主壳与独立本机 Web Host**：`ipab host run` 经本机 UDS / Windows
  Named Pipe 提供控制面（无对外控制端口），并在本机回环 `127.0.0.1:0` 启动独立
  `L1WebHost` 托管 MCP Apps 沙箱 UI；统一编排常驻服务（仿 `systemd` 三分离与
  退避熔断）、交互式会话（仿 `ActivityManager` 实例锁、不可恢复终态
  `activityId`、基于 `detachedSince` 的后台 LRU 与单一 5 秒 L0 `session.stop`
  窗口）、事件长轮询（`ipab session wait`）及离线可用的版本 CAS `Handoff Note`。
- **原生 MCP 控制桥与三平台 OS 托管描述**：`ipab mcp` 提供轻量 stdio
  MCP 控制壳；
  `ipab host service-install` 显式启用当前用户登录托管：macOS LaunchAgent、
  Linux `systemd --user`、Windows Startup 无控制台监督器。`service-spec`
  只读预览，安装 npm 包不会启用托管。
- **清晰的内容与宿主边界**：保留 Rust `ipab-store`（L0 `ipab-kernel`）、Kernel
  ABI 与离线内容工具链（`@ipab/bundle` / `@ipab/bundle-builder`）；旧版
  TypeScript `@ipab/hub` / `@ipab/hub-protocol` / `@ipab/ipfs-store` 已退出主仓
  交付。可选 mTLS Gateway（私有 workspace 包 `@ipab/gateway`，仅构建时嵌入
  `@ipab/host`，默认关闭、零默认监听）已作为 Host 的可选远端访问
  入口实现；后续跨设备同步仍规划为独立 Sync App（当前未实现）。历史部署与迁移
  注意事项见
  [旧自托管 Hub 退役与迁移说明](docs/self-hosted-hub.md)。

> **安全提示：IPAB 不是沙箱。** 应用拥有当前用户的文件系统、网络和环境权限，
> 只运行你信任的应用。

---

## 30 秒快速开始

环境要求：Node.js `>= 22.20.0`。

### 1. 安装 CLI 并完成自检

```sh
npm install --global @ipab/cli
ipab --version
ipab doctor
```

### 2. 启动常驻 L1 宿主壳（或导出 OS 托管配置）

L1 宿主壳采用显式常驻模式（本地命令与 `ipab mcp`
仅连接已运行的宿主，不会隐式拉起临时宿主机；多个 CLI 与 MCP 客户端可并发共享同一运行中宿主）：

```sh
# 前台运行本地 L1 宿主壳（UDS / Windows Named Pipe，自动托管底层 L0 ipab-kernel）
ipab host run

# 在另一个终端确认宿主就绪
ipab host status --json

# 只读预览当前用户登录托管配置
ipab host service-spec --platform darwin
ipab host service-spec --platform linux
ipab host service-spec --platform win32
```

初始化工作台并结束前台 Host 后，使用 `ipab host service-install` 注册并启动。
`ipab host service-status` 检查注册和 IPC 就绪；`ipab host stop` 暂停本次登录，
`ipab host service-start` 显式恢复；`ipab host service-uninstall` 移除登录托管，
保留内容与 Trust。自定义工作台须对各命令使用相同的 `--state-dir`。

### 3. 单机单树内容面与接入 MCP

宿主运行后即可读写内容树、导入 Bundle 或接入 MCP（离线构建 `bundle build` 与诊断
`bundle diff`、`doctor` 不依赖运行中宿主）：

```sh
# 写入并查看内容树
ipab fs set /notes/welcome ./README.md
ipab fs ls / --recursive
ipab fs stat /notes/welcome

# 打包与校验 Artifact Bundle
ipab bundle build ./my-bundle --output ./my-bundle.car
ipab bundle inspect ./my-bundle.car --json
```

比较已保存的两个 Bundle 根 CID，或任意混用本地 Bundle 目录与 CAR，无需先启动
L1 Host。CID 仅从 `--state-dir` 选中的本地库读取：

```sh
ipab bundle diff ./before ./after.car --json
```

需要分步编辑或隔离预览时，本机 WorkbenchClient 支持
[临时根](docs/temporary-roots.md)：使用与主根同构的接口，最后通过主根路径
CAS 显式发布。

默认显示文本补丁和二进制摘要；机器输出与退出码见
[Bundle 对比参考](docs/reference.md#bundle-diff--离线版本对比)。

同一用户下的 Runtime Home 可通过[受管 Home 入口](docs/managed-home.md)
共享 Host 与块库，同时保留各自的持久根和独占写租约。

`#`、`%` 可以直接用于文件名和内容树路径，例如
`ipab fs stat '/demo/C#/%20literal.txt'`。只有 `ipfs://` 子路径和 HTTP
内容查询需要转义；`C%23/%2520literal.txt` 与 `C%23/%20literal.txt`
分别指向字面 `%20` 文件和空格开头的文件。
参见[字面路径、URI 与升级说明](docs/reference.md#content-path-encoding)。

将以下配置加入支持 MCP 的宿主（如 VS Code Copilot、Claude
Code、Cursor），接入前请先确保 `ipab host run` 已在对应 `--state-dir` 运行：

```json
{
  "mcpServers": {
    "ipab": {
      "command": "ipab",
      "args": ["mcp"]
    }
  }
}
```

仅本机保留应用状态时，在内容命令加 `--private`，用
`ipab fs scope /project/state --private` 查询生效边界。私有树不进入共享根或远端
Gateway，仍支持快照和 CAS；参见[本机私有路径](docs/reference.md#本机私有路径)。

---

## 核心命令速览

顶层全局选项包括
`-h/--help`、`--version`、`--state-dir PATH`、`--remote NAME`（与 `--state-dir`
互斥，显式选路到已注册的远端 mTLS
Gateway 工作台，永不静默回退本地）；完整命令帮助可通过
`ipab --help` 与 `ipab <command> --help` 查看。

| 层级                     | 命令                                     | 职责                                                                                                                                             |
| ------------------------ | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **L0 内容树与 Bundle**   | `ipab fs` / `bundle` / `app` / `binding` | 单树读写（`ls`/`stat`/`cat`/`get`/`set`/`rm`）、Bundle 构建校验导入、App 与 Schema 绑定管理                                                      |
| **L1 宿主与常驻服务**    | `ipab host` / `service` / `trust`        | L1 宿主运行/状态/停机/OS 托管描述（`service-spec`）、仿 `systemd` 常驻服务编排、L0 Trust 查询与评估                                              |
| **L1 会话与 MCP 控制壳** | `ipab open` / `exec` / `session` / `mcp` | 交互式活动会话治理（实例锁/本机 Web Host UI/`--no-browser`/`session wait` 事件长轮询/挂起/强杀/日志）、版本 CAS `session note`、stdio MCP 控制桥 |
| **可选 mTLS Gateway**    | `ipab gateway` / `remote`                | 只读本地 Gateway 状态（`gateway status`）、P-256 身份管理（`gateway identity`）、远端别名管理与连通性测试（`remote add/list/remove/test`）       |
| **本机配置与诊断**       | `ipab config` / `doctor`                 | 宿主配置读写与 `ipab-kernel` / 状态目录 / Trust 与本机 enroll 就绪诊断（`--fix` 仅补齐状态目录，不隐式 `trust init`）                            |

---

## 旧自托管 Hub（`@ipab/hub`）退役与迁移说明

旧版 TypeScript 服务端与存储包（`@ipab/hub`、`@ipab/hub-protocol`、
`@ipab/ipfs-store`）已退出本仓源码与 npm 交付，不再推荐用于新安装或新建部署。

- **边界说明**：主仓退出交付**不等同于**下游生态仓已完成脱离，也**不等同于**存量
  自托管 Hub 服务已下线。可选 mTLS Gateway（私有包 `@ipab/gateway`，默认关闭并
  仅构建时嵌入 `@ipab/host`）已作为 Host 的可选远端入口实现；CLI 按需加载
  Host 的公开网关子路径。后续独立
  Sync App 尚未在此实现。
- **存量部署迁移风险**：若仍有运行中的 `ipab-hub` 实例，停机前须另行授权并完成
  备份与恢复演练、隔离导入、路径与 CID 核对、历史保留策略确认、成员权限重新审批
  （不得自动继承旧成员权限）及客户端试切与回退验证。

历史参数、HTTPS 接入记录与迁移核查清单见
[旧自托管 Hub 退役与迁移说明](docs/self-hosted-hub.md)。

---

## 核心交付包与生态版图

本仓（`silvermoon-work/ipab`）严格定位为 **L1 Host
Daemon（`@ipab/host`）及其访问层（`@ipab/host-client`、`@ipab/cli`
及私有内嵌可选 Gateway
`@ipab/gateway`）**。长期协议与仓库分工遵循**“协议跟随能力提供方”**原则：

- **子进程传输 ABI 归
  `ipab-kernel`**：L0 内核（`ipab-kernel@0.3.0`）仅提供透明 NDJSON 子进程传输通道，其传输 ABI 由
  `ipab-kernel` 定义并演进；
- **上层宿主与 App 协议归本仓（Host）**：当前 Host
  API（`packages/host-client/src/host-api.ts`）以及未来若 Host 提供 Open /
  MCP 等上层 App 协议能力，相关协议定义均归属本仓；
- **`ipab-sdk` 只消费契约，不拥有协议定义**：`silvermoon-work/ipab-sdk`
  维护[开发者脚手架模板](https://github.com/silvermoon-work/ipab-sdk/tree/main/templates)
  与面向契约的 SDK 封装，不拥有任何底层或上层协议定义。

### 核心仓 npm 交付包（共 3 个公开 npm 包）

| 类别                                  | 包名                                           | 定位与边界                                                                                                                           |
| ------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **L1 宿主与访问层核心包（当前同仓）** | `@ipab/host`、`@ipab/host-client`、`@ipab/cli` | 本机 L1 宿主运行期（唯一托管 L0 `ipab-kernel`）、零运行期依赖 L1 本地 IPC 客户端与 Host API 契约、客户端 CLI 与内置 stdio MCP 控制桥 |

> 注：`@ipab/app-protocol`、`@ipab/bundle`、`@ipab/bundle-builder`
> 由
> [`ipab-kernel`](https://github.com/silvermoon-work/ipab-kernel/tree/main/packages)
> 维护，主仓通过 npm catalog 外部消费（Bundle/Builder 为
> `0.3.0-rc.1`）；`@ipab/hub`、`@ipab/hub-protocol`、`@ipab/ipfs-store`
> 已退出核心仓交付；已发布的 npm 历史版本不会自动撤包，下游仓依赖升级与存量部署迁移独立推进。

### 非 npm 资产

- [`ipab-sdk` 脚手架模板](https://github.com/silvermoon-work/ipab-sdk/tree/main/templates)：Node、Web
  App、MCP App 和 Open App。
- [`ipab-testlab` MCP Apps 能力探针](https://github.com/silvermoon-work/ipab-testlab/tree/main/experiments/mcp-apps-probe)及[原始报告](https://github.com/silvermoon-work/ipab-testlab/blob/main/experiments/mcp-apps-probe/REPORT.md)。
- [`ipab-kernel` Bundle 测试示例](https://github.com/silvermoon-work/ipab-kernel/tree/main/packages/fixtures/examples)：`agent-skill`
  与 `note-type`，由内核仓测试直接消费。

### 上层 SDK、官方应用与测试仓

- [`silvermoon-work/ipab-sdk`](https://github.com/silvermoon-work/ipab-sdk)：6
  个 npm 包（Layer 0 `@ipab/app-sdk`、Layer 1 `@ipab/mcp-apps-sdk`、Layer 2
  纯单轨 `@ipab/open-sdk`、只读 Viewer SDK `@ipab/viewer-sdk`、独立本地 Web App
  `@ipab/web-app-sdk`、
  `@ipab/bundle-preview-ui`）。SDK 的 App 侧薄运行时依赖并兼容重导出核心
  `@ipab/app-protocol`；CLI／Daemon 生产只依赖协议，不依赖 SDK 实现。
- [`silvermoon-work/ipab-apps`](https://github.com/silvermoon-work/ipab-apps)：官方
  App Bundles 独立交付仓库，用户按需作为普通 App 导入并经 L0 Trust 授信后通过
  `ipab open` / `ipab exec` / `ipab service` 运行（核心仓不内置特权 Web/Console
  宿主，也不随 `@ipab/cli` 打包 `skills`）。
- [`silvermoon-work/ipab-testlab`](https://github.com/silvermoon-work/ipab-testlab)：离线
  Docker Testlab 与跨设备集成验收环境。

### 外部独立领域生态仓库

领域扩展与应用生态独立维护，均基于已发布的 `@ipab/*` npm 包构建：

- [`silvermoon-work/silvermoon`](https://github.com/silvermoon-work/silvermoon)：通用
  Check 协议、SDK、Viewer、Check 模板与 Silvermoon 工作流 CLI。
- [`silvermoon-work/ipab-slides`](https://github.com/silvermoon-work/ipab-slides)：轻量
  HTML Slides 开放文档协议（`@ipab/slides-spec`）、版式模板、Template
  Viewer 与基于
  reveal.js + MCP 的协作 Slides App。
- [`silvermoon-work/ipab-incubator`](https://github.com/silvermoon-work/ipab-incubator)：领域
  App Bundles 孵化器（含 Bug Desk、Weekly Draft Editor、Markdown Reader、Office
  Opener 等领域应用）。

---

## 更多文档

- [愿景（Vision）](VISION.md) 与
  [核心概念 Wiki](wiki/README.md)：长期场景、术语与边界。
- [命令参考](docs/reference.md)：15 顶层入口完整命令手册、全局选项与退出码。
- [旧自托管 Hub 退役与迁移说明](docs/self-hosted-hub.md)：旧 Hub 退役边界、存量迁移前置条件与历史 HTTPS 接入参考。
- [App SDK 分层](docs/design-overview.md#app-sdk-分层) 与
  [标准 Open App 协议](docs/open-app.md)：开发面向 MCP
  Apps 与本地 Web 的统一应用。
- [正式版路线图与仓库拆分](docs/release-roadmap.md)：里程碑演进与交付边界（前代单机 Local
  Swarm、Swarm Meta、旧回环静态资源代理等已退役文档统一归档于
  [`docs/archive/`](docs/archive/README.md)）。

---

## 参与开发与从源码构建

请先安装 Git、[指定版本的 Node](.node-version)（`>= 22.20.0`）和
[packageManager 指定版本的 pnpm](package.json)：

```sh
git clone https://github.com/silvermoon-work/ipab.git
cd ipab
pnpm install
pnpm check
pnpm link-cli
ipab --version
```

- **Monorepo 结构**：`apps/`（`@ipab/cli`）、`packages/`（3 个包：L1 核心
  `@ipab/host` / `@ipab/host-client` 与私有内嵌可选 Gateway
  `@ipab/gateway`）、`skills/ipab`、`scenarios/`；`@ipab/app-protocol`、
  `@ipab/bundle` 与 `@ipab/bundle-builder` 由 `ipab-kernel` 维护，主仓通过
  npm catalog 消费。
- **验证分层**：日常 `pnpm check`／`pnpm check-ci` 执行 unit/mock；发布前只读
  `pnpm check-release` 执行完整测试、四项 90% 覆盖率与 3 包安装 smoke。详见
  [参与贡献（CONTRIBUTING.md）](CONTRIBUTING.md) ·
  [问题反馈](https://github.com/silvermoon-work/ipab/issues)。

## 许可证

[MIT](LICENSE)

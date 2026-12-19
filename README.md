# IPAB

**InterPlanetary Artifact Bench**
— 面向人与 Agent 共同创作的内容寻址工作台（Human-Agent Co-Creation Workbench）。

以不可变 **Bundle** 为内容载体，基于 **L0 `ipab-kernel` + L1 本地宿主壳** 双层
架构，让人与 AI Agent 围绕同一份可验证的内容树、常驻服务、交互式会话与版本化
Handoff Note 协同工作。

> **当前 0.3.0 演进线说明**：本分支已完成向 L0
> `ipab-kernel`（`@ipab/kernel@0.1.0` /
> `@ipab/kernel-client@0.1.0`）与 L1 本地宿主壳的迁移，彻底剥离
> `skill`（`skills@1.9.1`）、
> `template`（`liquidjs`）、`app-authoring`/`prebuild`（`esbuild`），并使
> `apps/cli`
> 实现零 `@ipab/ipfs-store` 运行期依赖（`packages/ipfs-store` 仍保留供
> `@ipab/hub`
> 服务端使用）。当前 `ipab-kernel@0.1.0` 尚未推送 `trust.changed` 事件（L1 Trust
> Monitor
> 以 `trust.changed` 监听 + 2 秒过渡兜底轮询 +
> 30 秒全量复核保障失信止损），**暂不提前
> 修改包版本号发版**，待新版 `ipab-kernel` 补齐 `trust.changed`
> 后再统一对齐发版。

> 愿景与设计思路见 [Vision](VISION.md)；正式版路线图与生态拆分见
> [正式版路线图](docs/release-roadmap.md)。

## 为什么选择 IPAB

- **L0 内核单树内容面 + ABI 字节级一致**：由托管拉起的 `ipab-kernel`
  提供单机单树
  内容存储（`fs` / `bundle` / `app` / `binding`）与路径级 CAS（`--expect` /
  `--expected-head`）；`@ipab/bundle-builder` 对齐 `ipab-kernel` ABI §4.1 并经
  Golden Vectors 校验。
- **零 TCP 的 L1 本地宿主壳**：`ipab host run` 仅经本机 UDS / Windows Named Pipe
  提供控制面（零 TCP、零 Web 宿主、零 Bearer Token），统一编排常驻服务（仿
  `systemd` 三分离与退避熔断）、交互式会话（仿 `ActivityManager` 实例锁、租约、
  LRU 与单一 5 秒 L0 `session.stop` 窗口）及离线可用的版本 CAS `Handoff Note`。
- **原生 MCP 控制桥与三平台 OS 托管描述**：`ipab mcp` 提供轻量 stdio
  MCP 控制壳；
  `ipab host service-spec` 只读导出 macOS `launchd`、Linux `systemd --user` 与
  Windows SCM（显式禁止 `LocalSystem`）托管配置，仅托管单一 L1 宿主进程。
- **跨设备协作可扩展**：需要多设备共享时，可部署独立无头服务端 `@ipab/hub`
  （`ipab-hub init` / `serve`）。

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

### 2. 单机单树内容面（托管 L0 `ipab-kernel`）

无需外部服务，命令按 `--state-dir` 自动托管连接本地 `ipab-kernel`：

```sh
# 写入并查看内容树
ipab fs set /notes/welcome ./README.md
ipab fs ls / --recursive
ipab fs stat /notes/welcome

# 打包与离线校验 Artifact Bundle
ipab bundle build ./my-bundle --output ./my-bundle.car
ipab bundle inspect ./my-bundle.car --json
```

### 3. 运行 L1 宿主壳、导出 OS 托管配置与接入 MCP

```sh
# 前台运行本地 L1 宿主壳（UDS / Windows Named Pipe）
ipab host run
ipab host status --json

# 只读导出三平台 OS 托管描述（launchd / systemd --user / Windows SCM）
ipab host service-spec --platform darwin
ipab host service-spec --platform linux
ipab host service-spec --platform win32 --account .\alice
```

将以下配置加入支持 MCP 的宿主（如 VS Code Copilot、Claude Code、Cursor）：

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

---

## 核心命令速览

顶层全局选项仅包括 `-h/--help`、`--version`、`--state-dir PATH`；完整命令帮助可
通过 `ipab --help` 与 `ipab <command> --help` 查看。

| 层级                     | 命令                                     | 职责                                                                                                |
| ------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **L0 内容树与 Bundle**   | `ipab fs` / `bundle` / `app` / `binding` | 单树读写（`ls`/`stat`/`cat`/`get`/`set`/`rm`）、Bundle 构建校验导入、App 与 Schema 绑定管理         |
| **L1 宿主与常驻服务**    | `ipab host` / `service` / `trust`        | L1 宿主运行/状态/停机/OS 托管描述（`service-spec`）、仿 `systemd` 常驻服务编排、L0 Trust 查询与评估 |
| **L1 会话与 MCP 控制壳** | `ipab open` / `exec` / `session` / `mcp` | 无 UI 活动会话治理（实例锁/租约/挂起/强杀/日志）、版本 CAS `session note`、stdio MCP 控制桥         |
| **本机配置与诊断**       | `ipab config` / `doctor`                 | 宿主配置读写与 `ipab-kernel` / 状态目录健康诊断                                                     |

---

## 跨设备协作：独立无头自托管 Hub（`@ipab/hub`）

独立无头服务端 `@ipab/hub`（命令 `ipab-hub`）仍保留在工作区并由
`packages/ipfs-store`
提供块存储支持：

```sh
npm install --global @ipab/hub
ipab-hub init --name "My Bench"
ipab-hub serve
```

HTTPS 接入方案（Cloudflare Tunnel / Tailscale Serve / Caddy /
Nginx）与 Owner 私钥
冷存分离见 [自托管 Hub 指南](docs/self-hosted-hub.md)。

---

## 核心交付包与生态版图

### 核心仓 npm 交付包（7 个内核包）

| 类别             | 包名                                                                                                   | 定位                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| **内核与协议**   | `@ipab/app-protocol`、`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol` | App ABI/IPC 契约、Hub 侧内容寻址 Store、Bundle 格式与 ABI §4.1 构建器、Hub 路径级协议                                        |
| **宿主与服务端** | `@ipab/cli`、`@ipab/hub`                                                                               | 客户端 CLI / L1 宿主壳 / MCP 控制桥（`ipab`，托管 L0 `ipab-kernel`，零 `@ipab/ipfs-store` 依赖）与独立无头 Hub（`ipab-hub`） |

### 上层 SDK、官方应用与测试仓

- [`silvermoon-work/ipab-sdk`](https://github.com/silvermoon-work/ipab-sdk)：5
  个 npm 包（Layer 0 `@ipab/app-sdk`、Layer 1 `@ipab/mcp-apps-sdk`、Layer 2
  纯单轨 `@ipab/open-sdk`、独立本地 Web App `@ipab/web-app-sdk`、
  `@ipab/bundle-preview-ui`）。SDK 的 App 侧薄运行时依赖并兼容重导出核心
  `@ipab/app-protocol`；CLI／Daemon 生产只依赖协议，不依赖 SDK 实现。
- [`silvermoon-work/ipab-apps`](https://github.com/silvermoon-work/ipab-apps)：官方
  Apps（经 GitHub Releases 独立交付 `app.console.car` 等，用户按需作为普通 App
  安装至 `local` Swarm：`ipab app set console ./app.console.car --swarm local`，
  可选配置 `ipab config set console.cid <CID>`（或 `IPAB_CONSOLE_CID`）授予精确
  CID 级本地宿主控制面特权后直接通过 `ipab exec console` 或 MCP
  `session_exec({ app: "console", openBrowser: false })` 启动；`skills/ipab`
  直接随核心仓离线打包进 `@ipab/cli`）。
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
- [命令参考](docs/reference.md)：16 顶层入口完整命令手册、全局选项与退出码。
- [自托管 Hub 指南](docs/self-hosted-hub.md) 与
  [内置单机 Local Swarm](docs/local-swarm.md)：跨设备 Hub 部署、HTTPS 接入、Owner 私钥分离与单机本地 Swarm 说明。
- [App SDK 分层](docs/design-overview.md#app-sdk-分层)、
  [标准 Open App 协议](docs/open-app.md) 与
  [会话级静态资源代理](docs/static-content-proxy.md)：开发面向 MCP
  Apps 与本地 Web 的统一应用。
- [Swarm Meta](docs/swarm-meta.md)：Swarm 根树与命名域元数据规范。
- [正式版路线图与仓库拆分](docs/release-roadmap.md)：里程碑演进与交付边界（历史退役文档归档于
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

- **Monorepo 结构**：`apps/`（`@ipab/cli`、`@ipab/hub`）、`packages/`（5 个内核与协议库：`@ipab/app-protocol`、`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol`）、`templates/`、`examples/`。
- **验证分层**：日常 `pnpm check`／`pnpm check-ci` 执行 unit/mock；发布前只读
  `pnpm check-release` 执行完整测试、四项 90% 覆盖率与 7 包安装 smoke。详见
  [参与贡献（CONTRIBUTING.md）](CONTRIBUTING.md) ·
  [问题反馈](https://github.com/silvermoon-work/ipab/issues)。

## 许可证

[MIT](LICENSE)

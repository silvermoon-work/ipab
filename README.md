# IPAB

**InterPlanetary Artifact Bench**：面向人与 Agent 共同创作的内容寻址工作台
（Human-Agent Co-Creation Workbench），以不可变 **Bundle** 为内容载体，通过内
容标识符（CID）与共享 Swarm 发现、打开、协作迭代并交付文档、数据、Skill 与应用。

项目愿景见 [Vision](VISION.md)；正式版规划与仓库拆分见
[正式版路线图](docs/release-roadmap.md)。

IPAB 使用 Node 子进程运行 App Bundle，保留应用的命令行参数和标准输入输出，
并通过常驻 Daemon 提供 IPFS 文件读取、运行态 Session 托管与可写输出空间：

- **四层 OS 命令体系（15 个顶层入口）**：
  - **L1 共享文件系统**：`ipab fs`（`ls`、`stat`、`cat`、`get`、`search`、`set`、`publish`、`rm`）
  - **L2 进程与会话**：`ipab open`、`ipab exec`、`ipab session`（`list`、`show`、`view`、`call`、`close`、`kill`、`rm`）、`ipab mcp`
  - **L3 共享域管理**：`ipab swarm`（`list`、`use`、`join`、`connect`、`rm`、`status`、`sync`、`member`、`request`、`authority`）
  - **L4 绑定、模板、Skill、打包与本机运维**：`ipab binding`、`ipab template`、`ipab skill`、`ipab bundle`、`ipab store`、`ipab profile`、`ipab config`、`ipab doctor`、`ipab daemon`
- **开箱即用的内置单机 `local`
  Swarm**：无需外部服务或 Kubo，CLI 按需拉起本机单实例
  Daemon，默认即可使用 `fs`、`open`、`exec`、`binding`、`template` 与
  `skill`，详见
  [内置单机 Local Swarm 设计](docs/local-swarm.md)。
- **零 Kubo 自托管 Hub 协作**：独立无头服务端 `@ipab/hub`（`ipab-hub`）与客户端
  `ipab swarm` 配合，支持跨设备与 Agent Team 协同。

> **安全提示：IPAB 不是沙箱。** 应用拥有当前用户的文件系统、网络和环境权限，
> 只运行你信任的应用。

领域扩展与应用生态已拆分至独立仓库，均基于已发布的 `@ipab/*` 核心 npm 包构建：

- [`silvermoon-work/silvermoon`](https://github.com/silvermoon-work/silvermoon)：Check 协议、SDK、Viewer、Check 模板与 Silvermoon 工作流 CLI。
- [`silvermoon-work/ipab-slides`](https://github.com/silvermoon-work/ipab-slides)：轻量的 HTML
  Slides 开放文档协议（`@ipab/slides-spec`）、5 个基础版式模板、Slide Template
  Viewer 与基于 reveal.js + MCP 的协作 Slides App。
- [`silvermoon-work/ipab-incubator`](https://github.com/silvermoon-work/ipab-incubator)：领域 App 孵化器，包含 Bug
  Desk、Weekly Draft Editor、Markdown Reader 与 Office Opener。

[Test Case Template](bundles/testcase-template/README.md) 是 private Template
Bundle workspace：模板源码 → Template CAR → `test/<name>` 测试源码 package →
Test Case Content Bundle → 显式交给 `@ipab/testlab` 执行。首个真实生成的项目为
[`test/shell-smoke`](test/shell-smoke)；普通构建／检查不启动 Docker 或执行可信断言。
后续组网、发布与搜索用例的范围和实测状态见
[E2E Test Plan](test/TEST_PLAN.md)，这些 Docker 场景仅供手工触发。

## 安装

### 从源码安装

请先安装 Git、[指定版本的 Node](.node-version)（最低 Node >=22.20.0）和
[packageManager 指定版本的 pnpm](package.json)，然后执行：

```sh
git clone https://github.com/silvermoon-work/ipab.git
cd ipab
pnpm install
pnpm link-cli
ipab --version
```

`pnpm link-cli` 会构建并链接本地命令，不发布 npm 包，兼容 pnpm 的 JavaScript
入口与原生可执行文件。
如果提示全局 bin 目录未配置，先执行 `pnpm setup`，重启终端后重试。

### 自托管 Hub 服务端（`@ipab/hub`）

核心仓 npm 交付包为 **10 个**，其中共享协议包 `@ipab/hub-protocol`
与独立无头自托管
Hub 服务端 `@ipab/hub`（命令
`ipab-hub`）用于跨设备协作；客户端与 Owner 远程管理命令
统一在 `@ipab/cli`（`ipab swarm`）中提供：

```sh
# 在 Hub 主机安装并启动独立无头服务端
npm install --global @ipab/hub
ipab-hub init --name "My Team"
ipab-hub serve
```

HTTPS 接入方案（Cloudflare Tunnel / Tailscale Serve / Caddy /
Nginx）、Owner 私钥冷存
分离与 `systemd` 保活示例见 [自托管 Hub 指南](docs/self-hosted-hub.md)。

### 本机 Store 与 Daemon

始终使用本地内容 Store，**无需安装 Kubo**。可选择一个上游 HTTP
Gateway 获取本地缺失的
内容，例如局域网存储节点提供的 Gateway：

```sh
ipab config set store.gateway http://127.0.0.1:8080
```

内容保留由 UnixFS 树与 GC Roots（`local`
树、Session 输出挂载、Artifact 版本历史与
Swarm 缓存）统一保障；清理未引用块运行 `ipab store gc`。

CLI 常规命令通过受鉴权的 `127.0.0.1` `/v1/*`
回环 API 按需拉起并复用同 state-dir 的
本机 Daemon。也可显式控制 Daemon 生命周期并打开内置系统控制台：

```sh
ipab daemon status
ipab daemon start
ipab daemon restart
ipab daemon stop
ipab daemon run              # 前台运行
ipab exec builtin://console  # 打开内置 System Console
```

## 快速上手

### 环境自检与随包 Skill 引导

```sh
ipab doctor
ipab doctor --fix --yes
```

`doctor` 只读检查本机状态、身份、Swarm 登记与随包 IPAB
Skill；`doctor --fix --yes`
经授权补齐缺失状态并全局安装或更新随包 IPAB Skill（来源标记
`bundled:ipab`，不覆盖
自定义内容或 Swarm 管理的 Skill）。

### 共享域（Swarm）与个人资料

内置单机 `local` Swarm 开箱即用；接入自托管 Hub Swarm 只需 `join` → Owner 批准 →
`connect`：

```sh
# 新设备提交入群请求
ipab swarm join https://hub.example.com --owner <OWNER_PUBKEY> --alias work --name "Wei"

# Owner 在个人设备审核入群请求与管理成员
ipab swarm request list --swarm work
ipab swarm request approve <REQUEST_ID> --permissions read,write --swarm work
ipab swarm member list --swarm work
ipab swarm member set <PUBKEY> --permissions read,write --swarm work
ipab swarm member rm <PUBKEY> --swarm work
ipab swarm authority update <HUB_PUBKEY> --swarm work

# 获批后连接并切换默认 Swarm
ipab swarm connect https://hub.example.com --owner <OWNER_PUBKEY> --alias work
ipab swarm list
ipab swarm use work
ipab swarm status --swarm work
ipab swarm sync --swarm work
ipab swarm rm work           # 仅移除本机登记，不撤销远端成员资格
```

个人账号资料与单域成员资料统一由 `profile` 管理：

```sh
ipab profile                                       # 查看账号级默认资料
ipab profile --name "Wei" --description "Builder"  # 更新账号级默认资料
ipab --swarm work profile                          # 查看 work Hub Swarm 成员资料
ipab --swarm work profile --name "Wei (Work)"      # 更新 work Hub Swarm 成员资料
```

### 文件读写、搜索、导出与发布（`fs`）

全局选项（`--swarm`、`--json`、`--state-dir`、`--store-gateway`）除 `exec`
外均可
放在命令之前或之后：

```sh
ipab fs ls --swarm work
ipab fs stat ipab://work/notes/readme
ipab fs cat runs/2026-12-11/r1/output/result.txt --offset 0 --bytes 4096
ipab fs cat ipfs://<CID>/result.txt
ipab fs get ipab://work/notes/readme -o ./readme
ipab fs search hello --swarm work
ipab fs search hello --all --json

# 原始路径绑定 vs Artifact 版本链发布
ipab fs set apps/reader --source ./app.car --swarm work
ipab fs publish notes/readme ./README.md --swarm work
ipab fs publish notes/readme ./NEXT.md --expect OLD_TARGET_CID --swarm work
ipab fs rm notes/draft --expect OLD_CID --swarm work
```

- `fs publish NAME SOURCE` 为有效 Content
  Bundle（含 App 与 Meta）创建 Artifact 版本，
  重名或 CAS 冲突返回退出码 `3`。
- `fs set PATH (CID | --source SOURCE)` 直接绑定原始路径，不包装/解包 Artifact。
- `fs get` 支持导出普通 UnixFS 文件/目录（如
  `runs/.../output`）、Bundle/Artifact
  （默认解包，`--raw` 导出原始节点）、`ipfs://` CID 与 `builtin://<app>`。

### 运行应用与管理会话（`open` / `exec` / `session`）

```sh
# 绑定 Schema -> App，并用 open 按类型打开内容
ipab binding set <schema-cid> <app-cid> --swarm work
ipab binding set <schema-cid> ipab:///apps/reader --swarm work --swarm team --replace
ipab binding list --swarm work
ipab binding resolve ipab://work/notes/example
ipab binding rm <schema-cid> --swarm work

ipab open ipab://work/notes/example
ipab open . --no-open --wait
ipab exec builtin://console
ipab exec --no-open --wait ./dist/app.car --help

# 管理 Daemon 托管的活跃会话与已结束记录
ipab session list
ipab session list --all --limit 20
ipab session show s1 --json
ipab session view s1
ipab session call s1 list_items --args '{"limit":10}'
ipab session close s1 --save
ipab session kill s1
ipab session rm s1 --delete-output --yes
```

- `open` 与 `exec` 默认由 Daemon 托管后台 Session 并在浏览器打开 UI（默认
  `--open`，
  传 `--no-open` 抑制弹浏览器，传 `--wait` 等待退出，传 `--log` 记录日志）。
- `exec` 在 `APP` 之后的所有参数原样透传给 App（IPAB 自身选项必须放在 `APP`
  之前）。
- 产出自动挂载至
  `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`，`session rm --delete-output`
  带防覆盖误删守卫连带卸载挂载。

### 模板、Skill 与 Bundle 工具

新 Swarm 默认包含 `node`、`web-app`、`mcp-app` 与 `open-app` 四个官方项目模板，
均作为 Swarm 内的普通 Content Bundle 存放（`mcp-app` 基于 `@ipab/mcp-apps-sdk`，
`open-app` 基于 `@ipab/open-sdk`）。通过 `ipab template render`
按模板名称或本地目录／CAR／CID 展开项目，完整 Meta 结构见
[Swarm Meta](docs/swarm-meta.md)：

```sh
# 项目模板（默认提供 node / web-app / mcp-app / open-app）
ipab template list --swarm work
ipab template show node --refresh --swarm work
ipab template render node my-app
ipab template render mcp-app my-mcp-app --param mcpAppsSdkDependency=0.1.0-rc.0
ipab template render open-app my-open-app --param openSdkDependency=0.1.0-rc.2
ipab template set team/node ./template.car --swarm work
ipab template rm team/node --expect OLD_TARGET_CID --swarm work

# Swarm Skills 管理与本地 Agent 同步
ipab skill list --swarm work
ipab skill show SCHEMA_OR_CONTENT --swarm work
ipab skill set SKILL_CID --global --type SCHEMA_CID --swarm work
ipab skill rm my-skill --type SCHEMA_CID --swarm work
ipab skill sync --dry-run
ipab skill sync ipab --agent github-copilot --yes
ipab skill sync ipab --replace --yes

# Bundle 构建、配方组装、检查与导入
ipab bundle build ./note
ipab bundle assemble ./my-app -o ./my-app.car --replace
ipab bundle inspect ./my-app.car --json
ipab bundle import ./my-app.car

# 存储与配置
ipab store usage
ipab store gc
ipab config get
ipab --help
```

## 更多文档

### Monorepo 结构

- `bundles/`：不发布 npm（`private: true`），但构建交付 Bundle/CAR 的 workspace，
  包括 App 和 Worker，供显式发布到 Swarm。新建这类成员统一放在这里。
- `packages/`：可复用代码库、SDK 和开发工具；即使是 private，也不因其被
  Bundle 使用而搬入 `bundles/`。
- `apps/`：以 npm 包交付的可执行应用，当前为客户端 CLI（`@ipab/cli`）与独立自托管
  Hub 服务端（`@ipab/hub`）。
- `test/`：private E2E 测试源码 workspace；构建 Test Case Content Bundle，
  不在普通 build/check 中执行 Docker 场景。
- `templates/`、`skills/`、`examples/`：模板、Skill 源码和示例，保持各自布局；
  它们不是因可构建为 Bundle 就自动归入 `bundles/` 的 code workspace。

构建只生成产物，不自动发布到 Swarm 或 npm。新成员的配置与验证规则见
[Workspace](CONTRIBUTING.md#workspace)。

- [MVP 主链路](docs/mvp-user-journey.md)：两台设备按同一个正式名称运行、修改并验证 App
  Bundle（目标场景）。
- [自托管 Hub 指南](docs/self-hosted-hub.md)：`@ipab/hub`（`ipab-hub`）两步启动、Owner 私钥分离、Cloudflare
  Tunnel / Tailscale / Caddy / Nginx HTTPS 接入与客户端闭环。
- [Swarm onboarding](docs/onboarding.md)：内置单机 `local` Swarm 与自托管 Hub
  Swarm 的接入、审批与管理说明。
- [IPAB Testlab](packages/testlab)：private
  Docker 开发工具；声明客户端与重叠网络，
  在离线 Linux 客户端中执行任意命令／真实 IPAB。
- [命令参考](docs/reference.md)：15 顶层入口完整命令手册、全局选项规则、会话管理、
  Swarm、绑定、模板、Skill、配置与退出码。
- [App SDK 分层](docs/design-overview.md#app-sdk-分层)：Layer 0
  [`@ipab/app-sdk`](packages/app-sdk)、Layer 1
  [`@ipab/mcp-apps-sdk`](packages/mcp-apps-sdk)、Layer 2
  [`@ipab/open-sdk`](packages/open-sdk) 与独立本地
  [`@ipab/web-app-sdk`](packages/web-app-sdk)。
- [标准 Open App 协议](docs/open-app.md) 与 [Open SDK](packages/open-sdk)：
  单轨 MCP App Open 框架，通过零端口 `openChannel("ipab.mcp")` 同时服务 MCP
  Agent Host 与 Daemon 本地浏览器伪 Agent
  Host；[Open Note 示例](bundles/open-note)。
- [正式版路线图与仓库拆分](docs/release-roadmap.md)：核心仓与独立扩展仓边界、M0–M4 里程碑与验收口径。
- [Test Case Viewer](bundles/testcase-viewer)：只读查看 Testlab 用例。
- [Swarm Explorer](bundles/swarm-explorer)：通过
  `ipab exec builtin://swarm-explorer`
  或 `ipab open ipab:///` 浏览 Swarm State 中的 Names、模板、绑定与 Skills，详见
  [需求与设计](docs/swarm-explorer.md)。
- 外部领域仓库：[`silvermoon`](https://github.com/silvermoon-work/silvermoon)、
  [`ipab-slides`](https://github.com/silvermoon-work/ipab-slides)、
  [`ipab-incubator`](https://github.com/silvermoon-work/ipab-incubator)。
- [问题反馈](https://github.com/silvermoon-work/ipab/issues) ·
  [参与贡献](CONTRIBUTING.md) · [设计概览](docs/design-overview.md)
- [验证分层](CONTRIBUTING.md#ci-与交付)：日常 `pnpm check`／`pnpm check-ci`
  只跑 unit/mock；发布前只读 `pnpm check-release`
  保留完整测试、覆盖率与安装验证。

## 许可证

[MIT](LICENSE)

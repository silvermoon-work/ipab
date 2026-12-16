# IPAB

**InterPlanetary Artifact Bench**
— 面向人与 Agent 共同创作的内容寻址工作台（Human-Agent Co-Creation Workbench）。

以不可变 **Bundle** 为内容载体，让不同设备上的人与 AI Agent
站在同一张可验证的工作台前：用可读名称定位同一份
Artifact，按内容寻址（CID）自校验，通过 **MCP Apps** 或本地 **Web UI**
协同审阅、编辑、显式 `save`
保存与交接，并把 App、模板与 Skill 一并作为工作台能力复用。

> 愿景与设计思路见 [Vision](VISION.md)；正式版路线图与生态拆分见
> [正式版路线图](docs/release-roadmap.md)。

## 为什么选择 IPAB

- **同一个名字，可验证的版本**：`Name` 负责可读发现，`CID`
  负责精确校验与不可变版本链，告别反复传文件与猜版本。
- **人机同屏的 Artifact 协作**：内置常驻 Daemon 与标准 MCP
  Server（`ipab mcp`），原生支持
  **MCP Apps** 交互界面，并在无 MCP Apps 宿主时无损回退到本地 Web UI 或纯文本。
- **内容、应用与 Skill 同台分发**：文档、数据、操作它们的 App、脚手架模板与
  Agent Skill 统一封装为 **Artifact Bundle**，跨设备一致复用。
- **零 Kubo，本地即用、私有可扩展**：无需安装 IPFS Kubo。内置单机 `local`
  Swarm 开箱即用；需要跨设备协作时，用独立无头 `@ipab/hub`
  两步起服，支持离线已验证缓存只读回退与路径级并发自动合并（同路径冲突提供
  `baseCid` / `oursCid` / `theirsCid` 三方合并信息）。

> **安全提示：IPAB 不是沙箱。** 应用拥有当前用户的文件系统、网络和环境权限，
> 只运行你信任的应用。

---

## 30 秒快速开始

环境要求：Node.js `>= 22.20.0`。

### 1. 安装 CLI 并完成自检

```sh
npm install --global @ipab/cli
ipab --version

# 检查本机状态，并安装随包 IPAB Skill（不覆盖自定义内容）
ipab doctor --fix --yes
```

### 2. 单机开箱即用（内置 `local` Swarm）

无需任何外部服务，首次命令自动拉起本机 Daemon：

```sh
# 发布一份内容到本机工作台并查看
ipab fs publish notes/welcome ./README.md
ipab fs ls --recursive
ipab fs stat notes/welcome

# 如需系统控制台（System Console），从 silvermoon-work/ipab-apps Releases 下载 app.console.car 导入后配置：
# ipab bundle import ./app.console.car
# ipab config set console.cid <CID>
# ipab exec builtin://console
```

### 3. 接入 AI Agent（MCP Server）

`ipab mcp` 是面向常驻 Daemon `/mcp` 的极薄 stdio 代理，向宿主暴露统一 7
域工具与 `ui://ipab/session-host` 交互容器。将以下配置加入支持 MCP 的宿主（如
VS Code Copilot、Claude Code、Cursor）：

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

## 跨设备协作：两步启动自托管 Hub

当需要在多台设备与多个 Agent 之间共享工作台时，在任意一台主机部署独立无头服务端
`@ipab/hub`（命令 `ipab-hub`）：

```sh
# 1. 在 Hub 主机安装并启动
npm install --global @ipab/hub
ipab-hub init --name "My Bench"
ipab-hub serve
```

HTTPS 接入方案（Cloudflare Tunnel / Tailscale Serve / Caddy / Nginx）、Owner
私钥冷存分离与 `systemd` 保活示例见
[自托管 Hub 指南](docs/self-hosted-hub.md)。

```sh
# 2. 新设备提交入群请求
ipab swarm join https://hub.example.com --owner-key <OWNER_PUBKEY> --alias work --name "Alice"

# 3. Owner 在个人设备审批（无需登录 Hub 主机）
ipab swarm request list --swarm work
ipab swarm request approve <REQUEST_ID> --permissions read,write --swarm work

# 4. 获批后连接并设为默认 Swarm
ipab swarm connect https://hub.example.com --owner-key <OWNER_PUBKEY> --alias work
ipab swarm use work
ipab swarm status
```

成员与权威管理统一在 `ipab swarm`
下完成（`member list|set|rm`、`authority update`）；移除本机登记使用
`ipab swarm rm work`（不撤销远端成员资格）。

---

## 核心命令速览（四层 16 顶层入口）

顶层全局选项仅包括 `-h/--help`、`--version`、`--state-dir PATH`（`--state-dir`
也支持放在子命令之后，`exec` 须放在 `APP` 之前）；`--swarm` 与 `--json`
为命令级选项，放在子命令之后（`exec` 放在 `APP` 之前），完整手册见
[命令参考](docs/reference.md)。

| 层级                  | 命令                                                                                                            | 职责                                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **L1 共享文件系统**   | `ipab fs`                                                                                                       | `ls`、`stat`、`cat`、`get`、`search`、`set`、`publish`、`rm`                               |
| **L2 进程与会话**     | `ipab open` / `exec` / `session` / `mcp`                                                                        | 按类型打开 Artifact、运行 App、管理托管 Session、接入 MCP 宿主                             |
| **L3 共享域管理**     | `ipab swarm`                                                                                                    | `list`、`use`、`join`、`connect`、`rm`、`status`、`sync`、`member`、`request`、`authority` |
| **L4 扩展与本机运维** | `ipab app` / `binding` / `template` / `skill` / `bundle` / `store` / `profile` / `config` / `doctor` / `daemon` | 应用目录发现、类型绑定、项目模板、Agent Skill 同步、Bundle 打包校验与本机存储/Daemon 运维  |

### 常用工作流示例

```sh
# 读写、检索与路径级乐观锁发布（重名或 CAS 冲突返回退出码 3）
ipab fs ls --swarm work
ipab fs stat ipab://work/notes/readme
ipab fs get ipab://work/notes/readme -o ./readme
ipab fs search "roadmap" --all-swarms --json
ipab fs publish notes/readme ./NEXT.md --expect OLD_TARGET_CID --swarm work
ipab fs set apps/reader --source ./app.car --swarm work

# 绑定 Schema -> App，按内容类型打开并管理托管 Session（sessionId 直接沿用 Run UUID）
ipab binding set <schema-cid> <app-cid> --swarm work
ipab open ipab://work/notes/readme
ipab session list
ipab session note set <session-id> "排查结论：已确认草稿可交接"
ipab session call <session-id> list_items --args '{"limit":10}'
ipab session call <session-id> save
ipab session close <session-id>
ipab session rm <session-id> --delete-output --yes

# 使用内置官方模板（node / web-app / mcp-app / open-app）快速创建项目
ipab template list
ipab template render open-app my-open-app

# 同步 Swarm 中的 Agent Skill 与管理本机存储
ipab skill list --swarm work
ipab skill sync ipab --agent github-copilot --yes
ipab store usage
ipab store gc

# 管理本机 Daemon 与账号/域成员资料
ipab daemon status
ipab profile set --name "Alice" --description "Builder"
ipab profile set --name "Alice (Work)" --swarm work
```

- `open` 与 `exec` 默认由 Daemon 托管后台 Session 并在浏览器打开 UI（可传
  `--no-browser`、`--wait`、`--log`）。新建 Session 直接沿用所属 Run 的 UUID
  （`sessionId === runId`，不再分配新的 `sN` 编号；历史旧 `sN` 仅保留只读兼容
  查找与 `/ui/sessions/:legacyId` 302 跳转）。可通过 `ipab session note`（以及
  Daemon HTTP `/v1/sessions/:id/note*`、MCP `session_note_set` /
  `session_note_history` 与系统控制台）在全生命周期（含已结束历史记录）维护可
  编辑交接便签，持久化在本地 SQLite 且不影响运行状态或关闭保护。Open App 通过
  显式 **`save`** 产生确认 Checkpoint（有可写 Swarm URI 时以 CAS 写回远端，无
  目标 URI 时落盘本机 Store 并推进 `confirmedCid`），优雅退出统一使用
  **`ipab session close`**，未确认草稿不会泄漏为最终
  `outputCid`；本地运行产出自动挂载至
  `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`，也可通过 `ipab fs publish`
  直接从本地 CID 或 `ipab://local/...` URI 共享至远端 Hub。
- 普通 Open App [嵌入子会话](docs/open-app.md#embedding-child-sessions)
  默认关闭。作者在 `ipab.yaml` 顶层声明 `capabilities: [session.embed]`，
  宿主审核后将最终 App CID 加入 `IPAB_SESSION_EMBED_ALLOWLIST` 并重启 Daemon。
  升级后重新审核新 CID；普通 App 不获得系统控制台权限。
- `exec` 在 `APP` 之后的所有参数原样透传给 App（IPAB 自身选项须放在 `APP`
  之前）。

---

## 核心交付包与生态版图

### 核心仓 npm 交付包（7 个内核包）

| 类别             | 包名                                                                                                   | 定位                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| **内核与协议**   | `@ipab/app-protocol`、`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol` | App ABI/IPC 契约、本地内容寻址 Store、Bundle 格式与构建器、Hub 路径级协议    |
| **宿主与服务端** | `@ipab/cli`、`@ipab/hub`                                                                               | 客户端 CLI / Daemon / MCP Server（`ipab`）与独立无头自托管 Hub（`ipab-hub`） |

### 上层 SDK、官方应用与测试仓

- [`silvermoon-work/ipab-sdk`](https://github.com/silvermoon-work/ipab-sdk)：5
  个 npm 包（Layer 0 `@ipab/app-sdk`、Layer 1 `@ipab/mcp-apps-sdk`、Layer 2
  纯单轨 `@ipab/open-sdk`、独立本地 Web App `@ipab/web-app-sdk`、
  `@ipab/bundle-preview-ui`）。SDK 的 App 侧薄运行时依赖并兼容重导出核心
  `@ipab/app-protocol`；CLI／Daemon 生产只依赖协议，不依赖 SDK 实现。
  新协议候选尚未发布，跨仓 registry 验证须等待首次授权发布；ABI/wire 不变。
- [`silvermoon-work/ipab-apps`](https://github.com/silvermoon-work/ipab-apps)：官方
  Apps（经 GitHub Releases 独立交付 `app.console.car` 等，用户按需下载导入并通
  过 `ipab config set console.cid <CID>` 启用 `builtin://console`；`skills/ipab`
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

- [愿景（Vision）](VISION.md)：人机协作工作台的长期场景与边界。
- [命令参考](docs/reference.md)：16 顶层入口完整命令手册、全局选项与退出码。
- [自托管 Hub 指南](docs/self-hosted-hub.md)：`@ipab/hub` 两步启动、HTTPS
  接入与 Owner 私钥分离。
- [内置单机 Local Swarm](docs/local-swarm.md) 与
  [Swarm Onboarding](docs/onboarding.md)：本地与远程 Swarm 接入说明。
- [App SDK 分层](docs/design-overview.md#app-sdk-分层) 与
  [标准 Open App 协议](docs/open-app.md)：开发面向 MCP Apps 与本地 Web
  的统一应用。
- [Swarm Explorer](docs/swarm-explorer.md) 与
  [Swarm Meta](docs/swarm-meta.md)：系统控制面与命名域元数据规范。
- [正式版路线图与仓库拆分](docs/release-roadmap.md)：里程碑演进与交付边界。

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

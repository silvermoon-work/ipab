# IPAB

**InterPlanetary Artifact Bundle**：通过内容标识符（CID）获取、运行和管理应用。

项目愿景是让人与 Agent 跨设备共享、理解和演进 Artifact，详见
[Vision](VISION.md)；正式版规划与仓库拆分见
[正式版路线图](docs/release-roadmap.md)。下文描述当前已实现的应用运行与内容管理能力。

IPAB 使用 Node 子进程运行 App Bundle，保留应用的命令行参数和标准输入输出，
并提供 IPFS 文件读取与可写输出空间。你可以：

- 通过 CID 或 Swarm 共享 Name 运行应用，用 pin 保留固定版本或跟随共享名称。
- 为内容类型关联应用，使用 `ipab open` 打开内容。
- 查看执行历史和输出 CID，按需记录运行日志。
- 开箱即用的内置单机 `local` Swarm：无需配置 Variable 服务、Kubo 或 HOME
  身份（CLI 按需拉起本机单实例 daemon，无需手动启动），默认即可直接使用
  `publish`、`search`、`register`、`open`、`templates` 与 `skills`，详见
  [内置单机 Local Swarm 设计](docs/local-swarm.md)。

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

### 自托管 Hub 独立拆分（2026-12-11）

核心仓 npm 交付包为 **10 个**：在 Phase 3 收敛的 8 包基础上，新增共享协议包
`@ipab/hub-protocol` 与独立无头自托管 Hub 服务端 `@ipab/hub`（命令
`ipab-hub`），客户端与 Owner 远程管理命令仍保留在 `@ipab/cli`（命令 `ipab`）。

跨设备（单人 2–3 台设备 / Agent Team）自托管 Hub 快速启动：

```sh
# 在 Hub 主机安装并启动独立无头服务端
npm install --global @ipab/hub
ipab-hub init --name "My Team"
ipab-hub serve
```

HTTPS 接入方案（Cloudflare Tunnel / Tailscale Serve / Caddy /
Nginx）、Owner 私钥冷存分离与 `systemd` 保活示例见
[自托管 Hub 指南](docs/self-hosted-hub.md)。

### rc.20 与新 SDK 分层收敛准备（2026-12-10）

核心仓 npm 交付包收敛为 **8 个**，确立三层 App SDK 分层体系与独立本地 Web App
SDK：

- **Layer 0** `@ipab/app-sdk`：最小内核 ABI 原语与薄入口；
- **Layer 1** `@ipab/mcp-apps-sdk`：基于 `openChannel("ipab.mcp")` 的零端口
  MCP Apps 服务端与浏览器 View 客户端；
- **Layer 2** `@ipab/open-sdk`：构建在 `@ipab/app-sdk` + `@ipab/mcp-apps-sdk`
  之上的纯单轨 Open 文档领域框架（彻底移除双轨 Web UI、回环 HTTP `/mcp` 与
  `stdout OpenDescriptor`）；
- **独立本地 Web App SDK** `@ipab/web-app-sdk`：与 MCP 无关的独立本地 Web App
  SDK，平滑对齐 Layer 0 `@ipab/app-sdk`；
- 移除 `@ipab/bundle-viewer-sdk` 与 `templates/bundle-viewer`（只读查看 Content
  Bundle 统一走 `@ipab/open-sdk` 单轨 MCP App）。

本轮新增与收敛能力：

- **Daemon 本地浏览器伪 Agent Host（Standalone MCP App Host）**：`ipab open`、
  `ipab explore` 与 `ipab console` 直接通过 Daemon 托管的本地回环浏览器宿主
  渲染纯 MCP App 的 `ui://` View，与 Agent Host 共享同一套 UI 与会话状态；
- `ipab fs cat` 文件/原始块流式读取（`--offset`/`--limit`/`--raw`、禁 `--json`、
  TTY 二进制保护）与 `ipfs://<CID>[/<subpath>]` 不可变内容直读（覆盖 `fs ls` /
  `fs stat` / `fs cat` 及 MCP `fs_ls` / `fs_stat` / `fs_cat`）；
- `ipab exec` / `ipab open` 产物自动挂载至
  `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`
  及 `ipab history remove --delete-output`（默认保留挂载，传参才连带卸载且带防覆
  盖误删守卫）；
- 常驻 Daemon MCP Server 对称 `fs_*` 工具与 Layer 0/1 零端口 `ipab.mcp`
  通道支持。

### rc.19 与 GA 准备现状（2026-12-09）

当前发布基线为 `bba7bd962244e786a5fec7dd29ad44d815592882`，按依赖顺序完成：
[Store `0.1.0-rc.9`](https://github.com/silvermoon-work/ipab/actions/runs/48155493952)
→
[Bundle `0.1.0-rc.13`](https://github.com/silvermoon-work/ipab/actions/runs/48155796155)
→
[Builder `0.1.0-rc.13`](https://github.com/silvermoon-work/ipab/actions/runs/48157265850)
→
[Open SDK `0.1.0-rc.2`](https://github.com/silvermoon-work/ipab/actions/runs/48157952400)
→
[CLI `0.1.0-rc.19`](https://github.com/silvermoon-work/ipab/actions/runs/48158520806)。
Web App SDK 与 Bundle Viewer SDK 继续复用 `0.1.0-rc.0`；仅更新 `rc`，未修改
`latest`，消费者最低 Node 仍为 22.20.0。

该准确 SHA 的
[main-push CI](https://github.com/silvermoon-work/ipab/actions/runs/48152852612)
与
[完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/48152853935)
均通过默认 Node 26.14.0、22.20.0、24.11.1 三环境及聚合检查；完整验证包含四项
90% 覆盖率门槛、E2E 与七包安装 smoke。
M2、常驻 Daemon MCP、统一 System Console、Swarm Explorer
Hub 适配及焦点上下文均已有各自的用户部署接受记录。
这些证据不等于最新 RC 的完整跨设备闭环已验收；M4 与三外仓新组合验证仍待完成，详见
[正式版路线图的 M4](docs/release-roadmap.md)。

### rc.16 与 `-sdk` 系列已发布

CLI `0.1.0-rc.16` 及三个统一命名的 App SDK 包已发布至
`rc`，最低 Node 仍为 22.20.0。
准确发布提交为 `e87d5c5d991d97c2166f6911022b21cd28fd6218`：
[`@ipab/web-app-sdk@0.1.0-rc.0`](https://github.com/silvermoon-work/ipab/actions/runs/47632820482)、
[`@ipab/bundle-viewer-sdk@0.1.0-rc.0`](https://github.com/silvermoon-work/ipab/actions/runs/47632937941)、
[`@ipab/open-sdk@0.1.0-rc.0`](https://github.com/silvermoon-work/ipab/actions/runs/47632937998)、
[`@ipab/cli@0.1.0-rc.16`](https://github.com/silvermoon-work/ipab/actions/runs/47632938133)
（`@ipab/ipfs-store@0.1.0-rc.7`、`@ipab/bundle@0.1.0-rc.11`、`@ipab/bundle-builder@0.1.0-rc.11`
保持复用）。

- 完成核心仓瘦身与领域扩展拆分（`silvermoon`、`ipab-slides`、`ipab-incubator`），
  移除 CLI 对 `templates/check` 的内置 seed 耦合。
- 将 `@ipab/web-app` 更名为 `@ipab/web-app-sdk`、`@ipab/bundle-viewer` 更名为
  `@ipab/bundle-viewer-sdk`，并与 `@ipab/open-sdk` 一并作为核心 npm 交付包发布。

该提交已通过
[三环境完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/47631798551)
及
[main-push CI](https://github.com/silvermoon-work/ipab/actions/runs/47631797768)。
仅更新 `rc`，未修改 `latest`。

### rc.14 修复候选

CLI `0.1.0-rc.14` 修复单台在线 Pivot 无法写入多成员 Swarm 的问题：
已声明且有 HEAD 权限的 Owner/Pivot 或成员 Pivot 可复用完整本机 Receipt
验证与持久 Pin 流程发布，不依赖第二台 Pivot 在线。普通成员仍需授权 Pivot；
签名、内容校验、HEAD CAS 和后台复制保持不变。本机回执不承诺独立副本，
详见 [Pivot 协议](docs/onboarding.md#pivot-backbone-and-persistent-pins)。

此处仅为候选；准确提交通过日常 CI、完整 Release validation 并经授权
Trusted Publishing 成功后才算发布。依赖包继续复用 rc.13 配套版本。

### rc.13 已发布

CLI `0.1.0-rc.13` 已发布至 `rc`。配套版本为 Store `0.1.0-rc.7`、Bundle／Builder
`0.1.0-rc.11`，Web App 复用 `0.1.0-rc.7`，最低 Node 仍为 22.20.0。
准确发布提交为 `1f7adf8e19f7900f52ca16868a1fee0f340810c0`：
[Store 发布](https://github.com/silvermoon-work/ipab/actions/runs/47481720436)、
[Bundle 发布](https://github.com/silvermoon-work/ipab/actions/runs/47481934361)、
[Builder 发布](https://github.com/silvermoon-work/ipab/actions/runs/47482157896)、
[CLI 发布](https://github.com/silvermoon-work/ipab/actions/runs/47482472754)。

- CLI 演进为 5 大顶级业务领域回环 HTTP
  API（`/v1/{store,swarms,runs,host,daemon}`）
  的薄包装层，除 `--help`/`--version`/`doctor`/前台 `daemon`
  及无状态本地构建／CAR 检验外统一按需拉起本机 Daemon，Daemon 不维护隐式当前 Swarm。
- Store `Retention` 拆分为短临界区元数据落盘与锁外并发
  `prepare`，消除慢速同步期间
  阻塞前台 `open`；`withLocalSource` 共享父级协调器并支持单进程快速路径。
- Daemon 统一采集请求／协调／SQL 三层耗时与慢事件（脱敏轮转 `telemetry.log`），
  并在自带只读回环 WebUI 新增「Overview & Observability」面板。

该提交已通过
[三环境完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/47480016726)
及
[main-push CI](https://github.com/silvermoon-work/ipab/actions/runs/47481132843)，
四包按依赖顺序完成 Trusted Publishing。仅更新 `rc`，未修改 `latest`；
registry 镜像可能需要时间同步新版本。

### rc.12 已发布

CLI `0.1.0-rc.12` 已发布至 `rc`。配套版本为 Web App `0.1.0-rc.7`、Store
`0.1.0-rc.6`、Bundle／Builder `0.1.0-rc.10`，
最低 Node 仍为 22.20.0。
准确发布提交为 `d38cb77323c24e129e8da3b58a596b1516694375`：
[CLI 发布](https://github.com/silvermoon-work/ipab/actions/runs/47333226955)、
[Web App 发布](https://github.com/silvermoon-work/ipab/actions/runs/47332565453)。

- Swarm UnixFS 文件操作与命令集成，以及 Pivot 就绪观测和主动复制。
- Store 增加批量保留更新；Bundle／Builder 随准确 workspace 运行时依赖重新交付。
- Web App 更新浏览器桥接和会话协议；随包 IPAB Skill 同步更新。

该提交已通过
[三环境完整 Release validation](https://github.com/silvermoon-work/ipab/actions/runs/47327886234)
及
[main-push CI](https://github.com/silvermoon-work/ipab/actions/runs/47329924707)，
五包按依赖顺序完成 Trusted Publishing。仅更新 `rc`，未修改 `latest`；
registry 镜像可能需要时间同步新版本。

### rc.11 已发布

CLI `0.1.0-rc.11` 与 Web App `0.1.0-rc.6` 已发布至 `rc`，
准确提交为 `a20dbe0f6815044c60d8f44dcf32c3ac6a053ede`：
[CLI 发布](https://github.com/silvermoon-work/ipab/actions/runs/47069049710)、
[Web App 发布](https://github.com/silvermoon-work/ipab/actions/runs/47068555423)。
Bundle／Builder 复用 `0.1.0-rc.9`，Store 复用 `0.1.0-rc.5`。

- 内置单机 `local` Swarm：无需配置 Variable 服务、Kubo、daemon 或 HOME 身份即可
  使用核心内容与模板／Skill 能力。
- 支持直接打开本地 Bundle 目录快照，以及 Template Viewer 嵌套文件树、右侧边栏与
  solo self-Pivot 发布。
- Web App 增加 `disconnectGraceMs`
  断开宽限期配置，方便应用和集成场景精确控制退出等待。

候选版本不代表发布成功。冻结提交须通过准确 SHA 的日常 CI、三环境完整
Release validation、合并回 `main` 与逐包 Trusted Publishing，发布通道仅为 `rc`。

### rc.10 已发布

CLI `0.1.0-rc.10`、Bundle／Builder `0.1.0-rc.9`、Store／Web App `0.1.0-rc.5`
已发布到 `rc` 通道，最低 Node 仍为 22.20.0：

- 新建 Swarm 使用 v7 UnixFS 根；已有 State 和创建 journal 不隐式迁移。
- Pivot 统一提供持久复制、HEAD 写入 Receipt 和增量搜索；新成员授权使用
  Config v3／Approval v2，角色区分 HEAD 写权限。
- 后台 daemon 周期同步所有已登记 Swarm，并提供仅本机可用的只读状态 WebUI。
- Pivot Receipt 使用 daemon 当前托管节点，不因后台读取切换为懒内容源而失去节点。
- Store 增加直接 block 保留和进程内保留锁排队；Bundle 提供浅校验和对应协议。
- Web App 增加移动端 viewport 及本地 blob 图片／媒体支持；Builder
  随 Bundle 依赖更新，CAR 构建语义不变。

候选版本不代表发布成功。冻结提交须通过准确 main SHA 的日常 CI、三环境完整
Release validation 和逐包 Trusted Publishing，发布通道仅为 `rc`。
组网协议升级须协调全部测试节点；本轮使用新建 Swarm，不改写旧 Swarm。

### rc.9 已发布

CLI `0.1.0-rc.9` 新增按需后台 Swarm 管理和 Agent Skill 引导安装：

- 实际 Swarm 网络激活时拉起一个后台 daemon，管理当前 state-dir 的全部已登记
  Swarm 既有节点；不配置系统／登录自启，诊断和本地操作不触发。
- `doctor` 只读检查随包 IPAB Skill；`doctor --fix` 经授权后为检测到的 Agents
  安装／更新，不需要先加入 Swarm，不覆盖自定义或其他来源的安装。
- Swarm `skills sync` 默认只安装到 universal，覆盖已有内容需显式
  `--override-existing`；doctor 不启用该覆盖选项。

```sh
npm install --global @ipab/cli@0.1.0-rc.9
ipab doctor
ipab doctor --fix --yes
```

发布提交为 `4f26a7e1739eb083d09b95c7a068c8f770baded0`，
[三环境日常 CI](https://github.com/silvermoon-work/ipab/actions/runs/46675009066)、
[完整发布验证](https://github.com/silvermoon-work/ipab/actions/runs/46675025712)
及
[Trusted Publishing](https://github.com/silvermoon-work/ipab/actions/runs/46677301570)
均成功。仅发布 CLI；其余依赖包沿用 rc.8 发布时所用版本，不修改 `latest`。

### rc.8 已发布

CLI／Bundle／Builder 已发布 `0.1.0-rc.8`；Store 已发布
`0.1.0-rc.4`，Web App 复用已发布的 `0.1.0-rc.4`，最低 Node 仍为 22.20.0。
Builder 随 Bundle 依赖更新，CAR 构建语义不变。新增内容包括：

- 私网 Pivot 自声明、私有 DHT／中继候选和显式 `ipab daemon`，取代全员 Peering。
- State v6 绑定 Config URL、共享 State 类型契约与只读 Swarm Explorer；
  Explorer 保持 private Bundle App，不随 npm 发布自动登记或发布到 Swarm。
- 根 `ipab:///` 引用读取／打开／跟随 pin 当前 State；
  新建 Swarm 模板前缀为 `ipab/templates`，不改写既有 State 或 Names。
- 本机 `swarm set/list/remove/use` 别名管理与成员授权分离，以及普通列表列对齐。
- members/status 默认优先读检查缓存，缺失时自动拉取；`--refresh`
  强制刷新公开 Variables，
  不激活节点。Store 包含事务式保留更新、已有 block 写入优化及配置入口懒加载。

**组网升级须协调全部成员客户端。** rc.7 及更旧客户端拒绝新增的 Profile `pivot`
字段；即使普通节点写入 `pivot:false`，也会影响旧客户端读取成员资料。
先在所有设备升级客户端，再启动新组网或 daemon；旧地址记录不自动成为 Pivot。
已有身份、密钥、repo 和监听端口保留，启动期拓扑变化会受控重启对应 Kubo。
新建 v6 State 不兼容旧客户端；旧 State／creation journal 保持原类型与字节，
没有隐式升级。

发布提交为 `2eebac149aa77d3b48b4a0c736a6189f59163b2e`，准确 SHA 的三环境
[日常 CI](https://github.com/silvermoon-work/ipab/actions/runs/46643657629)
和[完整验证](https://github.com/silvermoon-work/ipab/actions/runs/46643656858)均通过。
四包按依赖顺序 Trusted Publishing 到 `rc`，未修改 `latest` 或部署 Worker。

```sh
npm install --global @ipab/cli@0.1.0-rc.8
```

本机镜像元数据可能晚于正式 registry 同步。以下保留 rc.7 及更早版本的发布记录：

rc.7 统一要求 Node >=22.20.0（含普通 CLI 和 Skills），
不改变历史 rc.6 的原有环境要求。

rc.7 已发布：CLI／Bundle／Builder `0.1.0-rc.7`、
Web App `0.1.0-rc.4`、Store `0.1.0-rc.3`。包括 Root State Bundle、
Swarm 模板／Registry／Skills 与标准可编辑 Open App 会话。
所有代码包和生成模板的最低 Node 统一提高至 22.20.0。
发布提交 `59a25791bcfcd59ac2c5c0ff86ca565b00ae57a1` 的准确 SHA 日常 CI、
三环境完整验证及五包 Trusted Publishing 均成功。

已发布 `0.1.0-rc.7`。支持 Windows、
macOS 和 Linux。安装现有 RC：

```sh
npm install --global @ipab/cli@0.1.0-rc.7
```

`0.1.0-rc.3` 包含拆分的 Bundle 类型协议、
自动 Swarm 接入、临时目录导出与内置 IPAB Skill。

`0.1.0-rc.4` 增加短 Scope ID 协议、共享状态与 `--local`
本机诊断分离、ACL 批量校验、
并行成员资料读取，以及 Windows 节点监听地址配置以避免防火墙弹窗。

Bundle、Builder、CLI 的 `0.1.0-rc.5` 和 Web App 的
`0.1.0-rc.2` 已发布：包含 Kubo 安装进度与取消、受保护的状态目录、
Scope 请求重试、搜索本机别名输出及可选 Open 接口的服务生命周期支持。
Store 保持 `0.1.0-rc.2`。

Bundle、Builder、CLI `0.1.0-rc.6` 和 Web App `0.1.0-rc.3` 已发布至 `rc`，
Store 仍为 `0.1.0-rc.2`。本次冻结在
`3bd38999e0c2c795d16483f36e709d24e9bac69f`，包含统一 publish／跟随 Name pin、
Swarm-only Register/Open、raw Variable／验证 ETag、Config v2／State v3、
doctor／账号管理及 Search 默认当前 Swarm。
准确 SHA 的日常 CI、三环境完整验证及逐包 Trusted Publishing 均成功。
后续 main 的 Root State Bundle／Swarm Meta、模板管理和 Skills 同步等改动
**不在 rc.6 中**，已在 rc.7 中交付；它们不自动迁移旧 Swarm。
本轮未更新设备或部署 Variables Worker；HTTP 协议变化仍须协调客户端／服务升级。

使用当前源码：
请先安装 Git、[指定版本的 Node](.node-version) 和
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

始终使用本地内容 Store，**无需安装 Kubo**。可选择一个上游 HTTP Gateway
获取本地缺失的内容，例如局域网存储节点提供的 Kubo Gateway：

```sh
ipab config set store.gateway http://127.0.0.1:8080
```

这里填写的是 Gateway 地址，不是 RPC API。获取的 block 校验后缓存到本地；
写入、pin、空间统计和 GC 都留在本地，不上传或控制上游节点。
不配置 Gateway 时仅使用本地内容。

旧 `store.rpc` 已移除：先执行 `ipab config reset store.rpc`，再设置 Gateway。
旧 Kubo pin／历史保留记录不会自动迁移或解除；需重新获取并建立本地 pin，
旧节点上的 pin 由你独立管理。

共享 Name 使用 Scope / Variable 服务与独立私网 Kubo。IPAB 按需校验下载安装
Kubo（兼容范围
`^0.43.2`），每个 Swarm 独立受保护 repo、密钥和端口，后台节点随 CLI 退出
仍常驻；CLI 常规命令通过受鉴权的 `127.0.0.1` `/v1/*` 回环 API 按需拉起并复用
同 state-dir 单例后台 IPAB daemon，并校验 `/health` 版本与就绪状态。
设备重启后首次命令使用时按需恢复，不安装系统服务或登录自启；首次使用前不会自动
运行或在线。`--help`/`--version`、`doctor`、前台 `daemon`、`build --no-import`
及纯本地 `.car` 的 `bundle inspect` 不拉起后台 daemon。
daemon 负责全部已登记 Swarm 的三项核心职责：
1）维护成员身份和网络拓扑；
2）启动时及每轮结束后默认每 60 秒强制刷新 HEAD、更新 State／Names 并刷新跟随
名称的 pins；
3）自动同步全部 Skills（安装到 universal，保留自定义内容、本地编辑和其他来源的
同名安装，不自动卸载已删除来源）、Templates 与 Registry App
Bundles 到本地 Store。
运行状态与诊断作为副产物记录，后台日志在状态目录 `swarm-daemon/daemon.log`，
并同时在 `127.0.0.1` 提供纯只读状态 WebUI（默认动态端口，可通过
`daemon.uiPort`／`IPAB_DAEMON_UI_PORT` 指定固定端口；校验 `Host`/`Origin`
防 DNS rebinding，不暴露私钥、`swarm.key` 或 Kubo Bearer token）。
运行 `ipab daemon ui [--open]` 可按需确保选定 state-dir 的本机 daemon 运行，并
查看或打开其只读状态页（含实时可观测性面板）。
可用 `ipab config set swarm.syncInterval 60` 或 `IPAB_SWARM_SYNC_INTERVAL`
设置间隔秒数（1–86400），重启 daemon 生效。服务部署仍由运营者明确完成。
私有网络保留 `swarm.key`，不加入公共 IPFS。可自行部署 Pivot 提供私网
DHT／中继控制通道；普通节点不再自动公布接口地址或与全体成员 Peering。
Pivot 是节点自行声明的角色，不由 Owner 分配：

```sh
ipab config set swarm.pivot true
ipab daemon
```

`swarm.pivot` 默认 false（环境变量 `IPAB_SWARM_PIVOT`）。前台 daemon
探测候选、刷新成员资料、冷却失败地址并重试；Ctrl-C 释放管理锁，Kubo 保持运行。
Pivot 公布接口 IPv4 快照（包括公网 IPv4）及手动地址提示，不保证这些地址可达。
Kubo 0.43.2 的受限 circuit-v2 连接不能保证 Bitswap 内容流可用：
内容仍需直接可达或成功打洞升级。已完成一次用户确认的多设备新内容获取试验，
但未取得该次实际传输路径证据，不宣称跨 NAT 打洞／纯中继内容传输已获实网验证，
也不提供公共中继、内容托管或内容加密。详见 [网络说明](docs/onboarding.md)。
完整流程和限制见 [Onboarding](docs/onboarding.md)。

**Pivot 统一承担骨干互联与持久 Pin 服务**，不再单独区分 Store 节点：

```sh
ipab --swarm work swarm profile --pivot true
ipab daemon
ipab --swarm work swarm members --refresh
```

普通发布先经私网 libp2p（`/x/ipab-pivot/1.0.0`）向一个独立且获 Owner 授权的
Pivot 请求 HEAD 写入 Receipt：Pivot 校验成员身份与 publication 中的 `writer`
字段、完成完整已发布内容闭包的持久 Pin，再用自己的 HEAD 证书签发 Receipt 返回；
客户端凭该 Receipt 向 Variable
Service 提交 CAS 更新（90 秒超时不提交，不等待所有
Pivot，其余 Pivot 后台补齐）。普通 `swarm approve` 仅授予成员 Profile 写权限，
不再直接颁发 HEAD 写证书；Owner 通过 `swarm approve --pivot --yes` 或
`swarm pivot grant MEMBER_PUBLIC_KEY --yes` 显式授权 Pivot（撤销需
`swarm exclude` 轮换 epoch）。Variable Service 保持完全通用，只验证
`Owner → Pivot 证书 → Pivot 写入签名` 两层，`lastWriter` 记录 Pivot 公钥，
实际提交成员记录在 publication 的 `writer` 字段中。没有 Pivot 时 doctor 给出
warning，普通发布明确失败。骨干 Pivot 互相 Peering，建议由运营者通过 Tailscale
互联；普通设备无需全部加入 Tailscale。详见
[Pivot 骨干](docs/onboarding.md#pivot-backbone-and-persistent-pins)。
当前源码用 `ipab doctor` 只读检查设备；`ipab doctor --fix --yes` 明确授权补齐
缺失状态、共享 Kubo 和受保护 HOME 身份，以及兼容稳定版升级。已有坏安装或身份
不会被覆盖；同时检测 Agents 的随包 IPAB Skill，修复时经授权全局安装／更新，
不需要先加入 Swarm，不覆盖自定义或 Swarm 管理的 Skill。
归档缓存自动保存在选定状态目录。检查不修改原状态、锁、数据库或缓存；
SQLite 使用受保护临时副本读取已提交 WAL 数据，完成后清理副本，
不启动或联系 daemon，不创建 Swarm repo 或登录自启。旧 `setup`
返回错误并指引 doctor。
已有程序来源未确认时，`--fix`
可经授权下载同版本官方归档比较字节；一致则复用原程序，
不重装、不停止节点，不一致则报错并保留原程序。
独立 CID pin 的本机操作仍不要求 Kubo。

### 多 swarm 与名称缓存

Owner 创建 Swarm，分享返回的公开配置 URL，并通过可信第二渠道提供 status
显示的 Owner 指纹。成员生成自包含 Request 文件，核对生成时显示的 Owner 指纹后
手工将文件发送给 Owner；Owner 人工核对并审批后，
成员下一次正常使用自动取得加密授权包并启动自己的私网节点；没有 Invite、
Response 文件或 Join 步骤。Request 可原样重导出，无自动到期。

```sh
ipab swarm create --name Team --alias work
ipab --swarm work swarm status --refresh
# 在成员设备上：
ipab swarm set work <config-url>
ipab swarm request work > request.json
# 默认 stdout 输出完整签名 Request JSON；也可直接指定文件：
ipab swarm request work --output request.json
# 核对输出的 Owner 指纹后，手工将 request.json 发给 Owner。
# Owner 核对身份后：
ipab swarm approve request.json --yes
# PowerShell 也可从 stdin 审批：
Get-Content -Raw request.json | ipab --swarm work swarm approve - --yes
# 成员正常使用，自动接入：
ipab swarm list
ipab swarm use work
ipab profile --name "Wei"
ipab --swarm work swarm members --refresh
ipab search hello
ipab get --refresh ipab://work/apps/hello
ipab get ipab:///apps/hello
```

共享名称使用
`ipab://<本机别名或百分号编码的配置URL>/<path>`；URI 中的 swarm 优先，
省略时用 `ipab:///<path>`，按 `--swarm 配置URL或别名`、保存的 `swarm.default`
选择。搜索的普通输出优先使用本机别名 URI；无别名时使用完整配置 URL。
空 Name 恒定指向该 Swarm 的 root State：`ipab open ipab:///` 打开当前域快照，
`ipab open ipab://work/` 显式选择域（须登记准确 State 类型对应的查看 App）。
根绑定不在 Names 表中，不能被 publish 覆盖；仍遵循 HEAD 缓存和强制刷新规则。
`ipab --json search` 的 `reference` 始终使用稳定配置 URL，适合跨设备分享，
不使用本机别名或旧 descriptor CID。
旧 `name:<path>` 已移除；`IPAB_SWARM`
被完全忽略，不参与选择，也不会因其存在而报错。
选择 Swarm 请使用 `--swarm` 或 `swarm use`。
`get` 省略 `--output`
时解包到独立的系统临时目录，普通 stdout 只输出绝对目录路径；
`--json` 保留 CID 与原始目标信息。临时导出不会在退出时删除，调用方负责清理，
需持久位置时显式指定 `--output`。命令组合见
[获取 Bundle](docs/reference.md#获取-bundle-与命令组合)。
`swarm use` 不需要设置环境变量；`swarm remove work` 只移除本机登记，
不删除证书、内容或远程成员资格。
`swarm list` 只读本机登记和当前选择，不联网、不启动节点，也不加载内容校验、
应用执行或 Swarm 网络模块；全新状态目录仍须先完成本机私有存储初始化。
`ipab swarm set work CONFIG_URL` 仅保存本机登记与短名；无需联网、本机身份
或成员审批，不会申请或授予成员资格。同一映射重复设置无副作用；每个 URL
保留一个 alias，设置新 alias 会替换该 URL 的旧 alias。将已有 alias 改指向
另一个 URL 时须交互确认或显式 `--yes`；旧 URL 仍登记、仅失去该 alias，
已有凭据、缓存和默认 URL 不变。
实际需要成员授权的操作仍检查权限。首次登记仅在没有默认 Swarm 时设为默认值。
`ipab swarm request work` 只生成并保存申请，不修改本机登记、alias 或默认值；
也可直接使用 `ipab swarm request CONFIG_URL`，无需先设置 alias。未登记的
目标后续须使用显式配置 URL；需要本机列表／默认选择时另行 `swarm set`。
旧 `swarm add` 和 `swarm request --alias` 已移除，错误提示给出新命令。
`swarm update` 只有 Owner 可修改公开组织名称和描述；成员只能改自己的资料。
`ipab profile`
查看账号唯一的个人姓名和描述，`ipab profile --name NAME --description TEXT`
只更新指定字段；空描述清除。修改先按公钥受保护地保存到 HOME，
再同步所有已登记 Swarm，保留各自网络地址。部分失败会逐项报告并返回非零；
重试相同修改或正常激活失败的成员资格即可同步。以后创建／加入的 Swarm
也使用这份资料，`swarm create --name` 仍只设置组织名。旧资料仅在各 Swarm
的字段一致时沿用，冲突字段须显式选择，不自动挑选某个 Swarm。
`swarm members` 和 `swarm status` 默认优先读取带时间戳和新鲜度的本机检查缓存，
已有缓存时不联网；没有缓存时自动拉取公开 Variables。不读取或初始化 HOME 身份、不启动节点。
刷新公开 Config／Scope／Member／Profile／HEAD Variables 后才原子保存完整快照；
失败返回非零并保留上次成功缓存。刷新 Variables 不代表新探测或新连接观测。
`swarm members` 列出包括 Owner 的所有成员及完整公钥；唯一 PIVOT 列显示
`selected`、`cooldown`、`unknown`、`self`、`candidate` 或 `-`（普通成员）。
`selected` 仅表示已应用的本机 Bootstrap／StaticRelays 选择，不表示连接成功。
已有 Swarm 的操作统一用全局 `--swarm`，否则使用保存的默认值；
不再接受 status、update、resume、export、profile 的目标位置参数。
`ipab --swarm work swarm status` 保留组织／Owner／HEAD 信息，默认包含 daemon
新鲜度、Pivot 选择／最近探测／失败计数／冷却和独立连接快照。
连接只来自 daemon 对自己受控节点的鉴权采样，不由检查命令实时查询 Kubo。
State 内容不下载或验证，明确显示 unavailable；需要内容时用 `get ipab:///`。
即使 `--refresh` 也不激活节点、写远程 Profile、协调拓扑或拨号。
`--local` 保留为已弃用的无操作别名，不再触发旧激活行为；不再报告实时本机地址。
过期／不可用本机快照为 unknown，
不是离线证明；Pivot 可连接也不保证内容可用。JSON 契约见
[本机 Pivot 可见性](docs/swarm-networking.md#local-pivot-visibility)。
所有存活 Variable 均公开读，只鉴权写，Owner 证书准确绑定 HEAD／本人资料 ID，
不设过期。HEAD 用内容 CID CAS（允许 ABA），不是历史 revision。
Owner 用 `ipab --swarm work swarm exclude MEMBER_PUBLIC_KEY --yes` 移除成员：
原子 freeze 旧 HEAD 后保留最后确认发布，换 HEAD/key/epoch 与剩余包，同配置 URL
发布，并删除旧 HEAD／离开者资料。中断须 Owner
`ipab --swarm work swarm resume`，永不解冻。
离线切换窗口、公开元数据及陈旧节点未提交上传风险是明确接受的限制。

`exec`、`open`、`get` 的共享名称解析默认复用 5 分钟内的已验证 swarm HEAD；
缓存有效且内容已在本机时，不接入私网节点或读取远程成员资料；
`open` 的共享关联查询也优先使用该缓存。有效缓存找不到名称或关联时刷新一次，
内容缺失时才重新校验成员授权并按需接入私网源。`--refresh` 要求立即刷新；`exec`
的该参数必须
放在 App 引用之前，App 引用之后的参数仍全部透传。
`--no-refresh` 覆盖既有 `swarm.forceRefresh`／`IPAB_SWARM_FORCE_REFRESH` 设置；
旧 `--force`／`--no-force` 保留兼容。members/status 默认缓存优先、缺失时拉取；
其他命令的 TTL、缺失时获取和自动刷新策略不变。
`search` 默认只按名称关键字检索当前 Swarm，显式 `--swarm` 可选择其他域，
`--all` 才检索所有已登记 Swarm；未选择当前域时明确报错，不自动扩大范围。
缓存有效时只读本地信息，缺失或过期时读取公开配置与 HEAD；
只有内容缺失或 Name pin 同步需要获取缺失内容时才接入私网。详情见
[swarm 与名称缓存](docs/mvp-implementation.md#swarm-registry-and-header-cache)。

## 快速上手

### Swarm Skills

新 Swarm 的首个 HEAD 包含普通 Name `ipab/skills/global/ipab`，与 State
Bundle 根配置、四个模板一同
完整保留和提供。包内 Skill 同时用于 doctor 的 Agent 引导安装，
不支持运行时 `builtin:skill.ipab`；
已有内容仍可通过已缓存的准确 CID 离线 `get CID`。升级不会改写已有 Swarm。

```sh
ipab doctor
ipab doctor --fix --yes
# 以下为加入 Swarm 后的独立共享 Skill 管理与同步：
ipab --swarm work skills list
ipab --json skills list
ipab --swarm work skills show SCHEMA_OR_CONTENT
ipab --swarm work skills set SKILL_CID --global --type SCHEMA_CID
ipab --swarm work skills remove --global my-skill --type SCHEMA_CID
ipab skills sync --dry-run
ipab skills sync ipab --agent github-copilot --yes
ipab skills sync ipab --override-existing --yes
```

选择仅按全局 `--swarm`、保存的默认值决定，一次一个 Swarm，无 `--all`。
`<skillPath>`（默认 `ipab/skills`）下分为 `global/<skill-name>`（全局同步）与
`types/<schemaCid>`（按 Bundle 类型 1:1 关联，daemon 仅本地 Store
retain，不全局安装）。
`list`
从同一已验证 HEAD 的根配置 skillPath（旧 v2/v3/v4 使用 Meta）同时展示 Global
Skills
与 Type Skills；`show` 支持类型 CID、内容 Bundle CID、Swarm URI 与本地
`.car`/目录；
`set` / `remove` 在单次 HEAD CAS 中原子写入/移除关联。
`sync` 仅扫描 `<skillPath>/global/*`，不传 Name 同步全部；`ipab code-review`
等 frontmatter 安装名或完整共享
Name（如
`ipab/skills/global/ipab`）选择子集，统一从同一已验证快照解析；`--agent`
可重复，默认仅使用 `universal` 目标，安装到 `~/.agents/skills`，
不按检测结果安装到其他 Agent 专属目录；其他目标须显式指定 `--agent`。
需要 Node >=22.20.0，其他命令的最低环境不变。
安装实际调用固定官方
`npx --yes --package skills@1.9.1 skills add ... --global --copy`，
Agent 路径通过其公开 API 和该准确版本的 canonical-read 规则确定，不假设所有 Agent
读取同一目录。不同 Agent 的加载、始终加载设置仍由其自身决定。

确认前显示源 Swarm、版本、目标 Agents／路径以及新增／变更／移除的文件；
`--dry-run` 不调用 npx、不改已安装 Skills。非交互必须显式 `--yes`；
该选项只跳过 IPAB 确认，不隐含覆盖授权。`--override-existing` 显式允许覆盖
所选安装目标中非 IPAB 管理的同名 Skill 和 IPAB 管理内容的本地修改；
预览显示覆盖及文件变更，`--dry-run` 仍不安装。不绕过跨 Swarm／来源冲突、
symlink／junction 或预览后的并发修改保护，也不覆盖其他未选目录。
不自动删除来源已移除的安装。
不执行下载 Skill 的 hooks／scripts；明确授权的第三方 installer 有当前用户权限，
**不是沙箱**。子进程设置官方 `DISABLE_TELEMETRY=1`／`DO_NOT_TRACK=1`，
关闭遥测和远程审计；npm 生命周期脚本也禁用。
HOME 下受保护的 `.ipab/skills`
持久记录准确来源、CID、实际文件指纹、路径和 Agents；
doctor 的来源标记为 `bundled:ipab`，与 Swarm 来源互斥，不静默接管彼此的安装。
部分失败逐项报告并返回非零，可重试相同命令恢复。
旧 v5 根无 skillPath 时须新建已播种 Swarm 并显式重发审查后的 Names，
不能用发布用户 Name ipab 覆盖根配置；旧 v2/v3/v4 direct Meta 也不能用新版
Artifact 发布维护，须显式新建 v7 Swarm 并审查后转移路径。完整边界见
[Swarm Meta](docs/swarm-meta.md#existing-swarms-and-migration)。

### 运行应用

将示例中的 `<app-cid>` 替换为你信任且当前 Store 可获取的 App Bundle CID：

```sh
ipab pin <app-cid>
ipab exec <app-cid> --help
ipab exec <app-cid>
```

`pin CID` 只接受完整 Bundle，获取、验证并保留固定的不可变版本；
裸文件需先与 `.bundle.yaml` 和其引用的 `.bundle-type.yaml`
包装，独立类型 block 不能 pin。
它不会运行应用或安装依赖。
`exec` 也可以直接接受 App CID，应用名之后的参数会原样传给应用。

如果拿到的是本地 CAR 文件，先导入，再用返回的 CID 执行上述步骤：

```sh
ipab bundle import ./app.car
```

导入不等于持久保留；需要保留内容时使用 `pin CID`。

共享路径绑定与制品版本是两个独立动作：

```sh
ipab --swarm work fs set apps/reader --source ./app.car
ipab --swarm work publish notes/readme ./README.md
ipab --swarm work publish apps/reader NEXT_APP_CID --expect OLD_TARGET_CID
ipab pin ipab://work/apps/reader
ipab pin show ipab://work/apps/reader
ipab unpin ipab://work/apps/reader
```

`publish NAME SOURCE` 接受准确 Bundle CID、CAR、普通文件或目录；严格生成／校验
标准 Bundle，不执行项目编译器或 hooks。目录有 manifest 时使用准确入口／类型，
无 manifest 的普通项目沿用 package.json 源码快照默认；独立
`.json/.yaml/.yml/.md/.txt` 文件按后缀包装，其他类型须明确 manifest／类型。
发布自动建立本机 `pin CONTENT_CID` 保护，并在 Kubo 提供确认后提交 HEAD。
已有 Name 必须显式提供准确旧 target CID（Artifact 或直接 Bundle
CID），不能自动覆盖。
所有有效 Content Bundle（包括 App／Meta）都建立 Artifact，结果
`{cid:ARTIFACT_CID,contentCid:CONTENT_CID}`；准确旧 Artifact 或 direct Bundle
原样成为 previous，不制造基线版本。相同 payload 也产生新版本。
`fs set PATH CID` 直接绑定原始 CID，不解包／包装；互斥的 `--source SOURCE`
复用上述来源准备并直接绑定内容，返回原 FS 字段，其中 `cid` 是内容 CID。
来源、Artifact 与路径块由一次 Daemon 操作 stage，durable owner 接管后才释放。
`--snapshot` 一律早期退出 2，迁移到 source FS；FS 相同 target 可 no-op，
不再是旧 snapshot 的严格 initial-only。App／Meta Publish 会在 stderr
明确诊断新 target CID 改变；需要 direct 时用 FS。
Name pin 保存规范 Swarm 配置 URL 与准确 Name，在相关 HEAD 读取／同步时更新，
不是持续后台监视。新版本校验保留成功后才释放订阅旧版本；
失败保留最后版本并显示 stale，名称删除显示 missing，不自动删内容。
`unpin REF` 只释放保存的实际 roots，不重新解析或修改共享 Name，不自动 GC；
`unpin CONTENT_CID`
仅释放普通 CID pin owner，合法 previous 历史／其他 owner 仍保护各自内容。
当前 payload 不自动加入历史 owner；解除 Name 和普通 pin 后可被显式 GC 回收。
目前没有释放 publication 历史的 CLI；`fs rm` 只解除路径，不 unpin 或 GC。
本机内容别名和 `pin add/delete/rename` 已移除，Swarm Names 是唯一可变命名权威。
旧具名 pins 原样归档为 `legacy_named_pins`，list 可审查，按准确 CID unpin 释放
原 Store owner，不丢弃历史、身份或恢复数据。旧 Kubo RPC owner 仍需独立管理。

### 打开内容

应用声明支持某个内容类型后，可以在 Swarm 中保存统一的类型与应用关联：

```sh
ipab swarm use work
ipab register set <schema-cid> <app-cid>
ipab open <content-cid>
```

固定把内容 CID 作为唯一参数传给应用；不支持关联自定义 argv，
需要其他参数时使用 `exec APP_CID ARGS`。
IPAB 不会自动选择应用；关联的类型必须与应用声明支持的准确类型 CID 匹配。

`ipab open .`、`ipab open .\dist\bundle.car` 或
`ipab open ".\local Bundle"` 也可打开本地 Content Bundle 目录或 `.car`
文件（支持相对／绝对路径，空格路径需加引号）。同样地，`ipab exec` 与
`ipab register set SCHEMA APP` 也接受本地 App `.car` 文件或已组装的 App Bundle
目录；`ipab bundle import` 也接受本地 Content Bundle 目录。目录必须包含有效的
`.bundle.yaml`、类型定义与入口；按 `.bundle-ignore`
选择文件后，校验并快照导入本地
Store。不会编译、生成源目录 CAR、发布（`register set` 除外）、自动 pin
或将编辑结果回写源目录。快照在运行期间临时保留，之后沿用既有执行／历史保留规则；
`--raw`
不改变本地快照，刷新选项仍控制 Swarm 注册表查询。普通目录与非 `.car`
文件明确报错，不会猜测类型或回退选择应用。

当前源码仅支持 Swarm 注册表（尚未随 rc.5 发布）。
省略 `--swarm` 时，`register` 操作保存的默认 Swarm；未选择时明确报错，
需传入 `--swarm` 或先执行 `ipab swarm use`。
显式指定 `--swarm` 操作共享注册表；`register list` 只看当前或单个指定
Swarm，重复 `--swarm` 报错。普通列表显示别名、配置 URL 和关联数量，
空列表提供登记指引。`set/remove` 仍可重复指定多个 Swarm：

```sh
ipab register set <schema-cid> ipab:///apps/reader --swarm work --swarm team
ipab register list --swarm work
ipab register remove <schema-cid> --swarm work
ipab open .
ipab open ipab://work/notes/example
```

Open 只查询内容 URI 的 Swarm，其次显式 `--swarm`，最后保存的默认 Swarm。
没有所选 Swarm 时明确报错；需要直接选择 App 时使用 `exec`。
不会查询本机关联或其他 Swarm，获取、不兼容或执行失败均不回退。
关联保存准确 App CID；App 更新后须显式替换关联。
旧 User 注册表在状态数据库中原样改名为 `legacy_user_registrations`，不再生效，
不自动上传或删除；`register`／`open`
会提示归档位置。检查归档后仅对确实需要共享的
条目显式执行 `register set ... --swarm ...`，迁移方式见
[命令参考](docs/reference.md#本机命令与上游-gateway)。
共享写入需要 HEAD 写权限；多个 Swarm 逐个提交，不保证跨 Swarm 原子性，
失败会报告已完成的目标。App 仍拥有当前用户权限，注册不代表安全运行保证。

新 Swarm 的 State CID 本身是可用普通 Bundle 工具打开的 UnixFS Content Bundle，
其准确类型 JSON entry 同时保存扁平 Names 与
`templatePath: ipab/templates`、`registryPath: ipab/registry`、`skillPath: ipab/skills`
根配置，
不需要特殊 Name `ipab`；同名用户内容不会覆盖根配置。
默认模板 `node`、`web-app`、`mcp-app`、`open-app` 都是该 Swarm 内的普通 Bundle，
`templates render TEMPLATE NAME [DIR]`
的显式选择器通过 Meta 解析；没有默认模板，显式目录／CAR／可用 CID 仍支持离线。
注册表只是 `${registryPath}/${exactTypeCid}` 到准确 App CID 的 Names 映射，
与 Meta 使用同一已验证 HEAD，不存在平行注册索引或 builtin 模板回退。
升级不改写已有 Swarm；旧 v2/v3/v4 State 仍只按原 typed Meta Name 解析，
缺失／无效 Meta 对依赖操作明确报错，旧共享注册表
仅为恢复保留，不再参与 Open。迁移与完整 Meta 类型见
[Swarm Meta](docs/swarm-meta.md)。

通过独立命令管理当前 Swarm 的模板：

```sh
ipab --swarm work templates list
ipab --swarm work templates show node --refresh
ipab --swarm work templates render node my-app
ipab --swarm work templates set team/node ./template.car
ipab --swarm work templates remove team/node --expect OLD_TARGET_CID
```

`set` 支持准确 Template CID、自足 CAR 或显式 manifest 目录，不执行构建／hooks。
替换已有模板须 `--expect` 准确旧 Name target
CID（有 Artifact 包装时用包装 CID）。
`remove` 只移除 Name，不 unpin、不 GC、不删内容或历史。只选一个 Swarm，
全局 `--swarm`／`--json` 放在命令前，省略目标时用保存的默认值，无回退。
路径由同一验证快照的 Meta `templatePath` 决定；嵌套模板名受完整 Name 限制。
`show` 普通输出包含使用示例、参数表和有界输出文件树；JSON 保留完整技术元数据。
`get` 导出原始 Bundle；`templates render` 校验参数与默认值、只渲染 `project/`
到新建或空目录，不执行 hooks 或安装依赖。旧根 `init`／`--template` 已移除。

新 State 使用 Names-only v4/v6，并通过
Config v3 拍平公开成员目录与 Owner 管理的 Approval
Variables 支持 256 位成员（含 Owner），
存活 Variable 数为 `2N + 1`（Owner 自身 `approvalId: null`）；
成员本人可写的 Profile 保持独立。Variable HTTP 正文直接返回 value，
内容 CID 放入 ETag，CAS 仍使用 If-Match。数据结构与容量边界见
[Onboarding](docs/onboarding.md#configuration-publication-and-crypto)。

### 管理内容与历史

```sh
ipab pin list
ipab store usage
ipab store gc
ipab history list
ipab history show <run-id>
ipab exec --log <app-cid>
ipab --help
```

`store usage` 显示本地缓存 block 字节与所有递归 pin 的去重 block 字节；
`store gc` 显式清理整个当前本地 Store 中未受保护的 block，保留 pin、
所有参与者引用及未完成操作／导入。不会自动 GC，也不会请求 Kubo daemon GC。

历史默认保存实际命令行参数，但不记录标准输入输出。
参数中不要传入秘密；必要时通过 `ipab config set history.enabled false`
关闭历史。
`--log` 需开启历史，且可能记录敏感输出，仅在需要调试时使用。

## 更多文档

### Monorepo 结构

- `bundles/`：不发布 npm（`private: true`），但构建交付 Bundle/CAR 的 workspace，
  包括 App 和 Worker，供显式发布到 Swarm。新建这类成员统一放在这里。
- `packages/`：可复用代码库、SDK 和开发工具；即使是 private，也不因其被
  Bundle 使用而搬入 `bundles/`。
- `apps/`：以 npm 包交付的可执行应用，当前为客户端 CLI（`@ipab/cli`）与独立自托管 Hub 服务端（`@ipab/hub`）。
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
  测试情景可使用 Vitest 或显式信任的 YAML Test-case Content Bundle；
  原生持久 shell 变量、命名 JS 断言与本地报告，不把 Swarm／身份角色混入网络拓扑。
- [命令参考](docs/reference.md)：CID／共享 Name
  pin、发布、应用关联、配置、历史与隐私。
- [创建应用](docs/reference.md#app-开发上层-node-profile)：Node / Web
  App 模板与构建。
- [App SDK 分层](docs/design-overview.md#app-sdk-分层)：Layer 0
  [`@ipab/app-sdk`](packages/app-sdk)、Layer 1
  [`@ipab/mcp-apps-sdk`](packages/mcp-apps-sdk)、Layer 2
  [`@ipab/open-sdk`](packages/open-sdk) 与独立本地
  [`@ipab/web-app-sdk`](packages/web-app-sdk)。
- [标准 Open App 协议](docs/open-app.md) 与
  [Open SDK](packages/open-sdk)：构建在 `@ipab/app-sdk` + `@ipab/mcp-apps-sdk`
  之上的单轨 MCP App Open 框架，以一个准确 Bundle CID 创建隔离编辑 Session，
  通过零端口 `openChannel("ipab.mcp")` 同时服务 MCP Agent
  Host 与 Daemon 本地浏览
  器伪 Agent Host，支持保留原格式的 Checkpoint 和显式最终 Bundle 提交；
  [Open Note 双格式示例](bundles/open-note) 包含单一 MCP App View、Agent 工具、
  真实 App／Content CAR 及隔离 Store 的试用说明。
- [正式版路线图与仓库拆分](docs/release-roadmap.md)：核心仓与独立扩展仓边界、M0–M4 里程碑与验收口径。
- [Test Case Viewer](bundles/testcase-viewer)：只读查看 Testlab 用例的重叠网络、
  命令步骤、自然语言预期与断言源码；支持本地目录预览和准确 Bundle CID，
  不启动 Docker 或执行用例。执行器仍为独立的 `@ipab/testlab` 开发工具。
- [Swarm Explorer](bundles/swarm-explorer)：只读浏览 State Bundle 中的 Names、
  模板、Registry 与 Skills；通过快照记录的 Config
  Variable 地址显式检查当前状态。
  快照中的地址不是身份或写权限证明，检查失败不代表已是当前版本。
  具体范围、协议和后续写操作见[需求与设计](docs/swarm-explorer.md)。
- 外部领域仓库：[`silvermoon`](https://github.com/silvermoon-work/silvermoon)（Check
  Spec/SDK/Viewer 与 Silvermoon
  CLI）、[`ipab-slides`](https://github.com/silvermoon-work/ipab-slides)（HTML
  Slides 生态）、[`ipab-incubator`](https://github.com/silvermoon-work/ipab-incubator)（Bug
  Desk、Weekly Draft Editor、Markdown Reader、Office Opener）。
- [Bundle 工具](docs/reference.md#bundle-开发底层)：构建、检查与导入；
  `ipab templates render TEMPLATE NAME [DIR]` 通过通用 Template
  Bundle 创建项目或内容。
- [Agent Skill Bundle](docs/reference.md#agent-skill-bundle)：以 Markdown 为入口，
  校验 frontmatter 元数据；[可构建示例](examples/agent-skill)。
- [问题反馈](https://github.com/silvermoon-work/ipab/issues) ·
  [参与贡献](CONTRIBUTING.md) · [设计概览](docs/design-overview.md)
- [验证分层](CONTRIBUTING.md#ci-与交付)：日常 `pnpm check`／`pnpm check-ci`
  只跑 unit/mock；发布前只读 `pnpm check-release`
  保留完整测试、覆盖率与安装验证。

## 许可证

[MIT](LICENSE)

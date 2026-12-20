# 命令与应用开发参考

本文收录 IPAB 的 16 顶层入口命令参考、应用开发、Bundle 协议与本机运维说明。
首次使用请先阅读 [README](../README.md)；
参与 IPAB 本身的开发请阅读 [贡献指南](../CONTRIBUTING.md)。

## 四层 OS 命令总览与全局选项规则

IPAB CLI 将所有能力收敛为
**4 大层级、16 个顶层入口**（所有命令组均为单数名词，所有删除动词统一为 `rm`）：

| 层级                                           | 顶层入口                                                                                          | 叶子命令                                                                                                                                                                                                                                                                                                           |
| :--------------------------------------------- | :------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1 共享文件系统**                            | `fs`                                                                                              | `ls`、`stat`、`cat`、`get`、`search`、`set`、`rm`                                                                                                                                                                                                                                                                  |
| **L2 进程与会话**                              | `open`、`exec`、`session`、`mcp`                                                                  | `session list\|show\|note get\|set\|clear\|history\|view\|call\|close\|kill\|rm`                                                                                                                                                                                                                                   |
| **L3 共享域**                                  | `swarm`                                                                                           | `list`、`use`、`join`、`connect`、`rm`、`status`、`sync`、`member list\|set\|rm`、`request list\|approve\|reject`、`authority update`                                                                                                                                                                              |
| **L4 应用、绑定、模板、Skill、打包与本机运维** | `app`、`binding`、`template`、`skill`、`bundle`、`store`、`profile`、`config`、`doctor`、`daemon` | `app list\|inspect\|set\|rm`、`binding list\|inspect\|resolve\|set\|rm`、`template list\|show\|publish\|rm\|render`、`skill list\|resolve\|set\|rm\|sync`、`bundle build\|assemble\|inspect\|import`、`store usage\|gc`、`profile show\|set`、`config get\|set\|reset`、`daemon start\|stop\|restart\|run\|status` |

### 顶层选项与命令级选项规则

顶层全局选项包括 `-h/--help`、`--version`、`--state-dir PATH` 与
`--store-data-dir PATH`（`--state-dir` 与 `--store-data-dir`
也支持放在子命令之后，`exec` 须放在 `APP` 之前；亦可通过环境变量
`IPAB_STATE_DIR` / `IPAB_STORE_DIR` 隔离本机状态与 Content
Store）。`--swarm URL_OR_ALIAS` 与 `--json` 为命令级选项，放在子命令之后（例如
`ipab fs ls --swarm work --json`）。只读上游 Gateway 通过
`ipab config set store.gateway <URL>` 或环境变量 `IPAB_STORE_GATEWAY`
配置（不再提供 `--store-gateway` CLI
选项）：

- **命令级选项位置**：`--swarm` 与 `--json` 必须放在子命令之后，不再放在顶层
  `ipab` 紧后。
- **`exec` 例外**：`ipab exec` 在遇到第一个位置参数 `APP`
  后立即停止解析 IPAB 选项，并将后续全部参数（包括
  `--json`、`--swarm`、`--help`）原样透传给 App；IPAB 自身选项（如
  `--no-browser`、`--swarm`、`--json`、`--state-dir`）必须放在 `exec` 之后、
  `APP` 之前（例如 `ipab exec --no-browser --swarm work --json APP ...`）。
- **多域 `--swarm`**：仅 `binding set` 与 `binding rm` 允许重复传入多个
  `--swarm`；其他单域命令重复传入会返回退出码 `2`。
- **URI 与 `--swarm` 冲突**：当 `ipab://<swarm>/<path>` 的 Swarm 与显式
  `--swarm` 指向不同 Swarm 时，直接报参数冲突（退出码 `2`）。
- **`--json` 契约**：`fs cat`、`mcp`、`daemon run` 将 `stdout`
  保留给原始字节流或 MCP JSON-RPC，不支持 `--json`。其他命令在 `--json`
  模式下发生任何错误时均向 `stdout` 输出结构化 JSON 错误信封（含
  `code`、`error`、`exitCode`、`phase` 及冲突明细）。
- **内置 Schema URI**：`builtin://` 严格限定为随包分发的内核 Schema
  （`builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`）。
  任何 `builtin://<app>` 引用（含历史 `builtin://console`）均明确拒绝并返回
  `INVALID_BUILTIN_URI`；已安装 App 请使用裸短名 `<name>`（对应
  `ipab/apps/<name>`）、`ipab://` URI、精确 CID 或显式本地路径。
- **退出码契约**：`0` 成功，`1` 运行时错误（含 `daemon status`/`stop`
  未运行、`session call` 返回工具错误），`2` 参数/语法/用法错误，`3`
  全部 409 冲突（含
  `PATH_CONFLICT`、`NOTE_VERSION_CONFLICT`、`ALIAS_CONFLICT`），`130`/`143`
  信号中断。

## 使用

### 环境诊断（`ipab doctor`）

`ipab doctor` 只读检查本机状态、身份、Swarm 登记、随包 IPAB Skill 与可选的
`system-console`（核对 `local` Swarm 的 `ipab/apps/console` 安装状态、本地
`console.cid` 特权信任锚一致性与根块可用性），不修改文件也不启动 Daemon：

- **WAL 快照校验与隔离回放**：读取 `state.sqlite`（及 Retention / Diagnostics
  SQLite）前，在未由 SQLite 打开源文件的前提下对稳定捕获的缓冲
  区逐帧校验主库页大小、WAL 头魔数（`0x377f0682`／`0x377f0683`）、版本与
  滚动校验和、帧盐值／校验和与提交页数边界；仅忽略已验证提交之后经证明的
  旧世代回收尾帧，仅将已验证已提交前缀写入临时私有副本并通过
  `PRAGMA wal_checkpoint(PASSIVE)` 与页数核验回放成功，再执行 `quick_check`
  与配置检查（绝不在源目录创建 `-shm` 或回退读取陈旧主库）。稳定损坏返回
  不可修复的 `invalid`；并发变更、非空回滚日志或无已验证提交的歧义尾帧返回
  `blocked`（`STATE_SNAPSHOT_BUSY`）；两者均以退出码 `1` 结束并将
  `system-console` 标记为 `not-checked`。
- **只读旧版未标记状态识别（不隐式收编）**：只读 `ipab doctor` 在完成与完整
  检查同等的位置、允许布局、属主与私有权限／Windows ACL 校验后，可在隔离已验
  证快照上识别同时包含规范 `identity`／`holds` 普通数据表及可读
  `config`／`swarms` 表的旧版未标记状态目录，并以显式只读旧版诊断报告最新配
  置（不写 `.ipab-state-v1` 标记、不修改权限／ACL、不缓存为受管根）。
  `ipab doctor --fix [--yes]` 始终走严格已标记校验：对已有未标记目录拒绝收编
  与其他修复，对缺失状态目录则保持经授权后的正常创建及随包 IPAB Skill
  安装／更新（来源标记为 `bundled:ipab`，不覆盖自定义内容或 Swarm 管理的
  Skill）。

```sh
pnpm link-cli
ipab --version
ipab --help
ipab doctor
ipab doctor --fix --yes
```

### Swarm 与自托管 Hub 协作（`ipab swarm` / `ipab-hub`）

自托管 Hub 服务端位于独立包 `@ipab/hub`（命令
`ipab-hub`），客户端与 Owner 远程管理统一归入 `ipab swarm`：

- **独立服务端（`@ipab/hub`）**：
  - `ipab-hub init [--dir DIR] [--name NAME] [--json]`：初始化 Hub 数据目录（默认
    `~/.ipab/hub`）。
  - `ipab-hub serve [--dir DIR] [--listen HOST:PORT] [--trust-proxy] [--join-code CODE | --no-join-requests] [--json]`：启动无头 HTTP
    API 服务（默认 `127.0.0.1:8787`，运行期绝不读取 Owner 私钥）。
- **客户端与 Owner 远程管理（`@ipab/cli`）**：
  - `ipab swarm list` / `ipab swarm use URL_OR_ALIAS` /
    `ipab swarm rm URL_OR_ALIAS`
  - `ipab swarm join HUB_URL --owner-key PUBKEY [--swarm-id ID] [--name NAME] [--note TEXT] [--join-code CODE] [--alias ALIAS]`
  - `ipab swarm connect HUB_URL --owner-key PUBKEY [--swarm-id ID] [--alias ALIAS]`（`--alias`
    或从主机名派生的默认别名均不得使用内置保留名 `local`，否则拒绝并返回
    `RESERVED_SWARM_ALIAS`、退出码 `1`）
  - `ipab swarm status [--refresh | --no-refresh]`（展示 HEAD、身份与 Meta 摘要）
  - `ipab swarm sync`（显式拉取并验证最新 Swarm HEAD）
  - `ipab swarm member list|set|rm`（Owner 管理成员权限）
  - `ipab swarm request list|approve|reject`（Owner 审核入群请求）
  - `ipab swarm authority update HUB_PUBLIC_KEY...`（Owner 授权轮换 Hub 公钥）

Hub 管理子命令（`swarm member`、`swarm request`、`swarm authority`）支持通过
`--swarm <ALIAS_OR_URL>`（或默认 Swarm）定位，或直连模式同时传入
`--hub-url <HUB_URL> --owner-key <PUBKEY>`（与 `--swarm`
互斥）。完整部署与 HTTPS 接入方案见 [自托管 Hub 指南](self-hosted-hub.md)。

个人账号资料与单域成员资料统一由 `ipab profile show [--swarm SWARM]` 与
`ipab profile set [--name NAME] [--description TEXT] [--swarm SWARM]`
管理：不传 `--swarm` 时读写账号级默认资料，传入 `--swarm <hub-alias>` 时读写该
Hub Swarm 的成员资料（单机 `local` 直接使用账号资料，不支持
`ipab profile show --swarm local` / `ipab profile set --swarm local`）。

### 共享文件系统与发布（`ipab fs`）

Swarm HEAD 直接指向 UnixFS 根目录（`dag-pb`）。`ipab fs`
统一承载原始路径操作、通用导出与搜索（内核不做 Artifact 版本链包装）：

```sh
ipab fs ls [TARGET] [--all] [--recursive] [--refresh | --no-refresh]
ipab fs stat TARGET [--refresh | --no-refresh]
ipab fs cat TARGET [--entry] [--offset N] [--bytes N] [--raw] [--refresh | --no-refresh]
ipab fs get TARGET [-o DIRECTORY] [--raw] [--refresh | --no-refresh]
ipab fs search QUERY [--all-swarms | --current] [--prefix PATH] [--kind all|bundle|dir|file] [--schema CID] [--limit N] [--offset N] [--refresh | --no-refresh]
ipab fs set PATH (CID | --source SOURCE) [--expect OLD_CID | --replace]
ipab fs rm PATH [--expect OLD_CID]
```

- **`fs ls` / `fs stat` / `fs cat`**：支持 Swarm 路径、`ipab://<swarm>/<path>`
  URI 及不可变内容直读 `ipfs://<CID>[/<subpath>]`。`fs ls` 默认在所有层级隐藏
  `.` 开头条目（如 `.bundle.yaml`、`.bundle-type.yaml`、`.hidden`）及 Swarm
  根目录受保护元数据（覆盖本地、直读 `ipfs://`、Remote Hub 在线／离线与
  `--recursive`），传入 `--all` 全部显示；显式指定隐藏目录路径时列举其可见子项。
  对 Content Bundle 路径执行 `fs cat`（或显式
  `--entry`）时，默认自动解包并流式输出
  `manifest.entry` 正文（传入 `--raw` 且不带 `--entry` 时保留原始视图）；同时
  支持 `--offset N`、`--bytes N`（1..67108864）与 `--raw`（允许向 TTY
  输出二进制及读取原始 IPLD 块），不支持 `--json`（退出码
  `2`）。`fs stat --json` 对 Bundle 目标额外返回 `entryFile` 与 `title`。
- **`fs get`**：通用导出本地副本，支持普通 UnixFS 文件/目录（如
  `runs/.../output`）、Content Bundle、`ipfs://` CID 与
  `builtin://schema/<name>`。省略 `-o` / `--output`
  时创建独立临时目录，默认文本输出为
  `Exported <kind> (<N> file(s), <size>) to <path>`（缺少统计时输出目标路径）；
  `--json` 返回 `{ cid, targetCid, destination, entryFile?, title?, ... }`
  （Bundle 目标附带 `entryFile` 与 `title`；脚本解析路径请使用 `destination`；
  迭代时保留 `targetCid` 作为 `--expect` 基线）。
- **`fs search`**：按关键字检索当前 Swarm（`--all-swarms` 检索所有已登记
  Swarm，不能与 `--swarm` 或 `--current` 同用）。`QUERY` 须为 1..256 个字符且
  不含控制字符（非法 `QUERY` 在连接 Daemon 前即以退出码 `2`／`INVALID_ARGUMENT`
  拒绝）；支持 `--prefix`、`--kind`、`--schema`（含
  `builtin://schema/<name>`）、`--limit`（1..100）、`--offset` 及 `--refresh` /
  `--no-refresh`。
- **`fs set`**：直接绑定原始 CID 或 `--source`（本地文件／目录／CAR，或
  `ipab://<swarm>/<path>` 命名目标，如
  `ipab fs set notes/copy --source ipab://local/notes/a`；命名来源按解析当下
  CID 复制为不可变快照，源路径后续变更不影响副本，不接受 `ipfs://` 作为
  `--source`）；覆盖已有不同路径须 `--expect OLD_CID` 或
  `--replace`（否则退出码 `3`）。
- **`fs rm`**：移除路径并自动裁剪空父目录（永不删除 `/`
  或受保护的根元数据文件）；传 `--expect OLD_CID` 时校验当前 CID 匹配。

### 应用目录、类型绑定与运行（`ipab app` / `ipab binding` / `ipab open` / `ipab exec`）

```sh
# 登记、查询与移除 Swarm 应用目录（ipab/apps/<name>）
ipab app list [-q TEXT] [--refresh | --no-refresh] --swarm work
ipab app inspect md-editor [--refresh | --no-refresh] --json
ipab app set md-editor ./dist/app.car [--replace | --expect OLD_CID] --swarm work
ipab app rm md-editor [--expect OLD_CID] --swarm work

# 类型视角浏览、渐进披露详查与默认绑定（ipab/bindings/<schemaCid>）
ipab binding list [-q TEXT] [--all] [--refresh | --no-refresh] --swarm work
ipab binding inspect builtin://schema/node-app.v1 --json
ipab binding resolve builtin://schema/node-app.v1
ipab binding resolve ipab://work/notes/hello --json
ipab binding set <schema-cid> md-editor --swarm work --replace
ipab binding set <schema-cid> <app-cid> --swarm work --swarm team
ipab binding rm <schema-cid> --swarm work

ipab open ipab://work/notes/hello [--app APP] [--new] [--wait] [--browser | --no-browser] [--log] [--raw]
ipab open notes/hello --swarm work --no-browser
ipab open ipfs://<CID> --no-browser
ipab app set console ./app.console.car --swarm local
ipab config set console.cid <CID>   # 可选：授予精确 CID 本地宿主控制面特权
ipab exec [--wait] [--browser | --no-browser] [--log] console
ipab exec --no-browser --wait ./dist/app.car --help
```

- `app` 管理 Swarm 的 `ipab/apps/<name>` 应用目录（直连经校验的 `node-app.v1`
  App Bundle
  CID），提供按 App 视角的 N:M 支持类型与静态发现元数据查询；移除 App 时绝不静默删除默认绑定，并在存在引用时输出明确
  `Warning`。
- **`open` 文档目标解析顺序**（适用于
  `ipab open CONTENT`、`POST /v1/sessions/open`
  与 MCP `session_open(target)`，与 App 短名解析相互独立）：
  1. 先识别无歧义显式形态：`ipab://` URI（保留权威与路径校验，允许规范化单个尾
     `/`；`name:` 拒绝）、`builtin:` URI（仅允许随包 Schema）、`ipfs://<CID>`
     （大小写不敏感，仅接受 Bundle 根 CID，拒绝子路径／尾 `/`／query／fragment，
     规范化为与裸 CID 等价的 CIDv1）与精确裸 CID；
  2. 显式本地路径（`.`、`..`、`./`、`../`、`.\`、`..\`、盘符、UNC、绝对路径与
     `*.car`）始终按调用方本地快照解析，即使显式传入 `--swarm` 且本地缺失也绝不
     重解释为 Swarm 路径；
  3. 单个前导 `/` 路径保留“已存在本地路径优先”语义；仅在本地真实缺失
     （`ENOENT`，不含权限错误、常规非 `.car` 文件、符号链接或无效 Bundle）且显式
     传入 `--swarm` / `swarm` 时按 Swarm 路径解析；
  4. 普通安全相对路径（如 `notes/a`）：显式传入 `--swarm` / `swarm` 时**先按目标
     Swarm 路径规范化解析**（绝不探测当前目录同名 decoy，也不跨 Swarm 回退），与
     `ipab://<swarm>/<path>` 归一化到同一 Session 复用键与回写 URI；未显式传入
     `--swarm` / `swarm`
     时（即使已配置默认 Swarm）仍按调用方当前工作目录本地快照
     解析，缺失报 `1/ENOENT`。
- **统一 App 引用解析顺序**（适用于全量 8 个 App 引用入口：`ipab exec`、
  `session_exec`、`ipab open --app`、`session_open(app)`、`ipab app inspect`、
  `app_inspect`、`ipab binding set`、`binding_set`）：
  1. 先识别无歧义显式形态：`ipab://`
     URI、`ipfs://<CID>`、精确 CID、显式本地路径（`.`、`..`、`./`、`../`、绝对路径、含路径分隔符或
     `*.car`）；任何 `builtin://<app>` 立即拒绝并返回 `INVALID_BUILTIN_URI`；
  2. 合法裸 App 短名 `<name>`：**优先解析
     `ipab/apps/<name>`**（即使 CLI 当前工作目录存在同名文件夹也绝不提前 `lstat`
     劫持）；
  3. 未命中时的回退边界：目录／绑定管理入口（`ipab app inspect`、`app_inspect`、`ipab binding set`、`binding_set`）严格限定在指定或当前默认 Swarm，绝不跨 Swarm 也绝不回退 CLI
     cwd 本地目录（如需本地目录或 `.car` 请显式传 `./name`、绝对路径或
     `*.car`；MCP `app_*`/`binding_*` 工具省略 `swarm` 时遵循当前有效
     `swarm.default`）；启动入口（`ipab exec`、`session_exec`、`ipab open --app`、`session_open(app)`）仅在**未显式传入
     `--swarm` / `swarm`** 时允许回退：若主目标 Swarm 非 `local` 且不含
     `ipab/apps/<name>`，先回退查询 `local` Swarm 的
     `ipab/apps/<name>`，CLI 仍未命中再回退当前工作目录中存在的同名本地目录（MCP 永不回退 cwd；显式
     `--swarm` / `swarm` 时直接失败返回 `1/NOT_FOUND`）。
- `binding` 管理 Swarm 中的 Schema → App 默认绑定（省略 `--swarm`
  使用默认 Swarm，`set`/`rm` 可重复 `--swarm`）。`binding list`
  默认仅列已绑定类型，传 `--all` 展示候选 App 声明的全部未绑定类型，支持
  `-q`/`--query` 离线多词元 AND 过滤；`binding inspect` 渐进披露完整 JSON
  Schema、默认 App、候选 App 与 Type Skill 摘要。`SCHEMA` 接受规范 CID 或
  `builtin://schema/<name>`；`APP` 按上述统一 App 引用解析顺序解析（显式
  `ipab://` / `ipfs://<CID>` / CID / 显式本地 `.car` 或目录路径优先，合法裸
  `<name>` 优先解析 `ipab/apps/<name>`，不接受
  `builtin://<app>`）。`binding resolve`
  预检 Schema 或 Bundle 会解析到哪个 Swarm 绑定 App 及候选／Skill 元数据。
- **Bundle Type Schema 推荐规范**：建议新建类型在 JSON Schema 顶层填写可读
  `title` 与 `description`，以便目录聚合器用于人机展示与 `-q`/`--query`
  检索；存量无标题 Schema 保持完全兼容，无需迁移。
- `open` 与 `exec` 默认由 Daemon 托管后台 Session 并在浏览器打开 UI（默认
  `--browser`，传 `--no-browser` 抑制弹浏览器，传 `--wait` 等待退出，传
  `--log` 记录 stdout/stderr 日志）。`open`
  接受 Swarm 路径、URI、CID 或本地 Bundle 目录/`.car` 快照。`exec` 在 `APP`
  之后的所有参数原样透传给 App。App 可在 `ipab.yaml` 声明
  `session: { singleton: true }`；同一 Daemon 下，相同规范 App CID（含显式
  CID／`ipfs://<CID>`、解析到同一 CID 的 `ipab://`
  URI 或裸短名）共用活跃或 detached
  会话，并发启动只创建一个实例。无论是否触发单例复用（包括直接传入本地 `.car`
  或目录快照的 `exec` 与 `open`），只要 App Bundle 中包含
  `resources/ipab-session.v1.json`，运行时在加载与写入入口前都会强制校验其规范
  v1 字节，格式不合法时直接拒绝并返回 `APP_SESSION_INVALID`（退出码
  `1`、`validation` 阶段），绝不执行应用代码。System
  Console 自声明此行为，通过普通 App 流程安装至 `ipab/apps/console` 并以
  `ipab exec console` 启动；`console.cid`（或环境变量
  `IPAB_CONSOLE_CID`）**仅**作为精确规范 CID 级本地宿主控制面特权信任锚（仅当启动的规范 CID 精确匹配时才授予
  `daemon.observe`、`session.close`、`session.note.edit` 与 `privileged-console`
  `session.embed`），`ipab/apps/console` 名称或路径本身绝不授予特权。MCP
  `session_exec` 与 CLI `--json` 返回
  `reused`；关闭后可重新启动。
  未传 App 参数时复用已有实例；再次传不同的非空参数会明确报错，须先显式关闭
  原会话，避免静默丢弃参数。普通 exec App 保持每次独立启动。已有重复实例不会
  自动关闭：优先复用活跃实例（否则优先最早打开的 detached 实例）。

### 模板管理（`ipab template`）

```sh
ipab template list --no-refresh --swarm work
ipab template show node --refresh --swarm work --json
ipab template publish team/node ./template.car --expect OLD_TARGET_CID --swarm work
ipab template rm team/node --expect OLD_TARGET_CID --swarm work
ipab template render node hello [-o|--output DIR] [--description TEXT] [--param KEY=VALUE]...
```

`template` 通过所选 Swarm（含本地 `local` 与 Remote Hub Swarm）根配置的
`templatePath` 解析与维护模板。Remote Hub 上支持原子 `publish` / `rm`（单次
`/v1/fs/mutate` 路径 CAS）以及在线／已验证离线缓存读取（`--refresh` 强制联机
校验，`--no-refresh` 复用已预热快照不推进 HEAD，默认联机并在断网时只读回退已
验证缓存，离线禁止写入）。`template render TEMPLATE NAME [-o|--output DIR]`
支持本地与 Remote Hub 模板选择器及 `ipab://` URI，省略 `-o`/`--output` 时输出
到 `./NAME`（须为新目录或空目录），校验参数与默认值并仅渲染 `project/`，不执
行 hooks 或安装依赖。

### 本地 Store 空间、GC 与上游 Gateway

```sh
ipab config set store.gateway http://127.0.0.1:8080
ipab store usage
ipab store gc
```

IPAB 始终使用本地 `@ipab/ipfs-store`，**无需安装 Kubo**。`store.gateway`
为可选只读上游 HTTP Gateway，本地缺块时校验拉取并缓存；通过
`ipab config set store.gateway <URL>` 或 `ipab config reset store.gateway`
修改后**免重启生效于下一次本地缺块读取**（不触发探测请求，在途读取优雅排干，
已缓存内容离线继续可用，且保持 `IPAB_STORE_GATEWAY` > 用户配置 > 公共配置
优先级）。内容保留由 UnixFS 树与 GC Roots（`local`
树、Session 输出挂载、App `source.cid`
依赖、Swarm 同步缓存）统一保障；`store gc`
执行 mark-and-sweep 回收未引用块，不自动触发。

## App 开发（上层 Node profile）

Node App 的旧 `ipab.resolvePin` 和对应 IPC 操作已移除；按准确 CID 读取，
共享引用使用现有 `inspectBundle`。Viewer 单参数只接受目录或准确 CID，
不会通过本机别名解析；目录仍优先，CID 内容不自动更新。

`ipab.readBlock(cid, { signal, maxBytes })` 读取准确 canonical CID 的原始
block，不解析 Bundle、不执行内容或建立 pin。默认和最大返回值均为 65536
字节；调用者可指定更小的正整数上限，超限或取消明确失败。Swarm Explorer
用它校验公开 HEAD 引用的 publication，再通过 `inspectBundle` 读取 State。

`template render TEMPLATE NAME [-o|--output DIR]` 通过通用 Template
Bundle 创建任意项目或内容，必须显式选择模板；
项目 `pnpm run build` 负责编译和打包；通用 `ipab bundle assemble` 本身不编译。
使用已安装的 `ipab`：

```powershell
ipab template render node hello
Set-Location .\hello
pnpm install
pnpm run build
ipab exec <app-cid>
# 修改后重新构建已有产物：
pnpm run build
# 只生成 CAR，不写 Store：
pnpm run build --no-import
# 已有 CAR 也可单独导入：
ipab bundle import .\dist\app.car
```

`template render node NAME [-o|--output DIR]` 创建普通 private TypeScript npm
package；所有 Template
Bundle 均使用自身声明的参数规则，不再有内置模板专用的 npm 包名校验。
生成需要安装的 Node／Web App 项目时，应自行选择合法 npm 包名。
省略 `-o`/`--output` 时创建 NAME 目录。目标必须不存在或为空，没有覆盖
源码的 force 选项。默认 Node 模板生成 `package.json`、严格
`tsconfig.json`、`src/main.ts`、
`ipab.yaml`、`pnpm-workspace.yaml`、源码 manifest `.bundle.yaml`、纯类型
`.bundle-type.yaml` 和
`.gitignore`；**不安装依赖**。脚本为普通
`tsc --noEmit` 与项目准备后调用通用打包器的 `build`。
项目开发依赖包含已发布的 `@ipab/cli` `0.1.0-rc.5`、TypeScript `6.0.3`、
`@types/node` `26.6.6` 和 esbuild `0.28.2`；执行 `pnpm install` 后即可
`pnpm build`，无需全局 CLI 或手动链接开发依赖。
`pnpm-workspace.yaml` 仅通过 `allowBuilds` 允许 esbuild 安装脚本，
无需交互执行 `pnpm approve-builds`，不全局开放其他依赖的生命周期脚本。
项目声明 `packageManager: pnpm@12.29.0`，避免旧 pnpm 忽略 `allowBuilds`。
开发未发布 CLI 时仍可显式将项目中的 CLI 依赖替换为本地链接。

### 模板与扩展

`template render TEMPLATE NAME [-o|--output DIR] [--description TEXT] [--param KEY=VALUE]...`
选择数据模板，
不选择或执行 App：

```powershell
ipab template render node hello
ipab template render web-app my-web-app --param webAppDependency=0.1.0-rc.2
ipab template render .\my-template custom-app
ipab template render .\template.car custom-app --description "My project"
ipab template render ipab://work/templates/custom custom-app --param enabled=true
```

模板是 **Content Bundle 数据**，不是可执行 App Bundle。`node` 是默认短选择器，
通过所选 Swarm 根 State Bundle entry 声明的 templatePath 解析；
旧 v2/v3/v4 State 仍使用准确类型 Meta Name `ipab`，不隐式迁移。
创建 Swarm 的首个 HEAD 包含全部仓库默认模板（`node`、`web-app`、`mcp-app`、`open-app`），包内 CAR 仅用于初始化，
不是运行时 builtin lookup 或 fallback。目录、自足单根 CAR、可用准确 CID
无需 Swarm；IPAB URI 沿用显式域优先规则。
缺失／无效 Meta 对依赖操作报错，升级不自动改写已有 Swarm。
准确 Meta 类型与安全迁移见 [Swarm Meta](swarm-meta.md)。
init 从不执行 hooks、安装依赖、构建、运行 App 或自动 pin。
成功 JSON 的 `templateCid` 是所选模板的准确内容 CID，kind 为 `project-init`。
不返回生成内容的 `schemaCid`：通用模板的输出不一定是 App 或 Bundle。
未固化目录由同一确定性 Builder 计算身份，不写 CAR 或 Store。

专用纯类型 `.bundle-type.yaml` 定义由 `template-definition.ts` 的
`templateSchema`
唯一确定，入口由 manifest.entry 指定（通常为
`template.yaml`）。其准确类型 CID 为
`bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u`；
离线类型快捷名为
`builtin://schema/project-template.v1`，不是可执行 App／模板内容选择器。
创建模板时复制完整模板类型定义，自行编写 `template.yaml` 与 `project/` 数据树。
类型定义不包含默认入口，不能从 Schema 自动生成项目：

```powershell
# 以仓库 Node 模板为起点；安装后的 CLI 不依赖这些源码目录：
Copy-Item -Recurse .\templates\node .\my-template
# 修改 template.yaml 和 project 下的模板文件，再构建／导入（不执行模板）：
ipab bundle build .\my-template --no-import
ipab template render .\my-template\dist\bundle.car demo
```

`template.yaml` 完整 v1 结构如下；不支持其他 root、suffix 或 render 选项：

```yaml
version: 1
root: project
render:
  suffix: .liquid
parameters:
  name:
    type: string
    required: true
  description:
    type: string
    default: ""
  enabled:
    type: boolean
    default: false
```

`name` 必须是 required string，由 `template render TEMPLATE NAME`
的 NAME 提供且不能用 `--param name=...`
覆盖；`description` 必须声明 string 和空字符串默认值。可额外声明最多 64 个参数，
类型仅 `string`／`number`／`boolean`／`json`，允许 `required` 和 `default`。
由于参数声明随所选模板存放，CLI 需先通过 Daemon 解析目标模板再校验调用方传入值；
未知参数、重复／保留参数名、非法 `KEY=VALUE` 赋值、非法 JSON／类型、输入总计超过
64 KiB 或缺少必填参数均在渲染前以参数错误退出码 `2`（`INVALID_ARGUMENT`，
`phase: "arguments"`）拒绝。模板本身声明无效、模板不可用、目标目录不安全／非空及
文件树／IO 上限等仍保持运行期错误（退出码 `1`）。字符串值原样接受，其他类型必须
是合法 JSON（number 必须有限）；不接受函数、特殊原型键或深度超过 32 的 JSON。
可选且无默认值的参数为 null。

`project/` 就是输出目录布局；不渲染文件名。`*.liquid` 使用真实 **LiquidJS**
渲染后去掉一个 `.liquid` 后缀，如 `project/package.json.liquid` →
`package.json`。文本不做 HTML 自动转义；生成 JSON 请显式使用
`{{ name | json }}`。
支持条件、循环、赋值、capture、case、comment、raw 等数据标签和固定文本／数值／
数组 filters；未知标签或 filter 失败，include/render/layout/tablerow、文件 IO、
date 及任意自定义 JavaScript filter 不支持。未带后缀的普通文件原字节复制，
包括二进制与 dotfiles；控制定义和入口不输出。
拒绝穿越、符号链接、Windows 保留名和不分大小写的文件／目录／后缀碰撞；
不输出 `.git`／`node_modules`／`dist` 路径。项目最多 256 个路径、深度 32，
单文件 1 MiB、输入与渲染输出总计 8 MiB。Liquid 每文件限制 10000 个渲染步骤、
1 MiB 分配与累计输出，以及 1 秒渲染时间；定期让出事件循环检查取消，
失败或取消不留下已创建项目文件。

模板源码分别位于 [templates/node](../templates/node)、
[templates/web-app](../templates/web-app)、
[templates/mcp-app](../templates/mcp-app) 和
[templates/open-app](../templates/open-app)。`web-app` 是真实 Liquid Template
Bundle，包含 Vite + 原生 TypeScript 前端、自包含 Node 后端和
`ipab.yaml`；`mcp-app` 与 `open-app` 分别是基于 `@ipab/mcp-apps-sdk` 与
`@ipab/open-sdk` 的零端口单轨 MCP App / Open App 模板。`node`／`web-app`／
`mcp-app`／`open-app` 是所选 Swarm 模板前缀下的普通 Names。
短选择器与目录／CAR／CID 使用相同校验及展开协议，
`templateCid` 报告准确内容身份。
四套官方模板均在 `template.yaml` 中内置与 `apps/cli/template-sdk-versions.json`
和 `@ipab/cli` 版本同步的默认 SDK / `cliDependency` 参数，支持直接运行
`ipab template render open-app my-open-app` 开箱即用；需要指定其他版本或本地
`file:...` 路径时仍可通过 `--param` 显式覆盖：

```powershell
ipab template render web-app dashboard
ipab template render web-app dashboard --param 'webAppDependency=<version>'
ipab bundle build .\templates\web-app --no-import
ipab template render .\templates\web-app\dist\bundle.car dashboard
```

模板 CAR 只包含模板数据和项目文件，不包含构建后的 Web App、框架依赖或自己的
`dist/` 输出。使用本地框架时先构建框架，再在生成项目内显式安装依赖。

所有本地目录、CAR 与远端模板均严格要求完整的 Template Bundle 结构
（`.bundle.yaml`、`template.yaml`、`.bundle-type.yaml` 与 `project/`）；早期的
`ipab-template.json` v1 文件映射格式已退役并不再支持。

### 项目 `ipab-prebuild` 策略

默认 Node 项目仍由 IPAB 执行严格 tsc 和内建 esbuild，不运行 npm hooks。
需要自定义构建时，在 `ipab.yaml`（或旧 `ipab.json`）**显式**选择另一种互斥策略：

```json
{
  "entry": "app.cjs",
  "resources": ["web"],
  "build": {
    "strategy": "ipab-prebuild",
    "typecheck": [
      { "config": "tsconfig.server.json", "entry": "src/server/main.ts" },
      { "config": "tsconfig.web.json", "entry": "src/web/main.ts" }
    ]
  },
  "app": {}
}
```

```json
{
  "scripts": {
    "build": "node scripts/prepare.mjs && node node_modules/@ipab/cli/dist/main.js bundle assemble dist/prepared-app --output dist/app.car --replace",
    "ipab-prebuild": "node scripts/ipab-prebuild.mjs"
  }
}
```

流程为项目 `pnpm run build` → 准备工具执行严格类型检查及指定的 `ipab-prebuild` →
`ipab bundle assemble` 校验与组装 → 按选项导入 Store。
直接 `ipab bundle assemble` 不执行项目脚本。
**这是执行可信项目代码的模式**，与默认只编译源码不同；脚本和工具插件不是沙箱。
IPAB 不加载 Vite／esbuild 配置、不安装工具，不通过是否存在脚本来猜测策略。
钩子可自由使用 Vite、esbuild 或其他工具；模板预置的 Vite 为 `8.3.8`。

IPAB 使用项目声明的准确 npm/pnpm `packageManager`；未声明时沿用启动
`npm run build`／`pnpm run build`／`exec` 的 npm/pnpm，
直接调用且没有包管理器上下文时使用 npm。
不支持的声明、版本不匹配或工具不存在明确失败，不自动安装或切换版本。
只执行已安装包管理器自身的 CLI，不执行可能联网查询或下载版本的 Corepack shim；
若 PATH 中只有 shim，请通过已配置的 `pnpm exec ipab build` 传入实际 CLI。
通过 npm 执行时使用 `--ignore-scripts`，通过 pnpm 执行时关闭
`enable-pre-post-scripts` 和 `manage-package-manager-versions`；
只执行指定脚本，不隐式运行其前后置生命周期 hooks，也不让 pnpm 自动下载版本。
直接调用无法定位 pnpm CLI 时，可用已配置的 `pnpm exec ipab build`。
钩子 stdout/stderr 均作为诊断进入宿主 stderr，不污染 `--json` 输出。

钩子通过环境变量 `IPAB_BUILD_DIR` 获得本次全新绝对输出目录：

```text
IPAB_BUILD_DIR/
  app.cjs
  web/
    index.html
    assets/...
```

此模式的 `entry`／`resources` 相对此目录，而非源码目录；resources 可明确选取
文件或目录，目录按安全文件树递归收集。Node 程序原始字节保留为
`resources/app.cjs`，资源进入 `resources/<选取路径>`。不重复编译钩子程序；
esbuild 只静态分析其自包含性，拒绝动态加载、外部 npm 依赖和额外本地模块。
入口必须是有效 UTF-8 的 Node CommonJS 源码；IPAB 仅解析、不执行它，
不会将 ESM `import`／`export` 转换后再打包原文件。允许 CommonJS shebang；
无论配置的入口位于哪个子目录，Bundle 中唯一程序路径仍是 `resources/app.cjs`。
入口仍最多 8 MiB，资源单文件 16 MiB，路径总量最多 4096，并受 Bundle 总预算约束。
类型检查数组必须非空，每个配置执行项目本地严格 tsc，所选 TS／TSX 源入口必须实际参与检查；
后端和前端配置应分别声明 Node 与 DOM 环境，并包含共享代码及适用测试。

钩子失败、取消、缺产物或产物不合法均停止，不打包旧文件；已有 CAR 保持不变。
stdout／stderr 流失败或诊断接收器抛错同样失败，先停止自有钩子进程树，
等待进程关闭后才清理本次目录；跨数据块的 UTF-8 诊断字符不被拆坏。
`IPAB_BUILD_CHAIN` 用于同项目递归诊断，钩子不得清除标记或再次调用自身
`ipab build`。
取消仅终止本次钩子进程树；不清空源码、旧 dist 或共享 Store。
输出交接目录及 Bundle staging 均由本次构建拥有，结束后清理。

### Web App

模板同时支持 npm 和 pnpm；使用 pnpm 时可执行 `pnpm install`、
`pnpm typecheck`、`pnpm build`。生成的 `pnpm-workspace.yaml` 仅允许
esbuild 必需的安装脚本，不全局开放第三方生命周期脚本。
与 Node 模板相同，项目声明 `packageManager: pnpm@12.29.0` 和
`@ipab/cli@0.2.0-rc.0` 开发依赖，安装后无需手动 approve 或链接 CLI 即可构建。

```powershell
ipab template render web-app my-web-app --param webAppDependency=0.1.0-rc.2
Set-Location .\my-web-app
npm install
npm run build -- --no-import
ipab bundle import .\dist\app.car
ipab exec <返回的App CID>
# 只返回 webUrl，不自动打开浏览器：
ipab exec --no-browser <返回的App CID>
```

Web App 模板关闭 SDK 自建浏览器行为（`openBrowser: false`），在回环监听器就绪后
通过一次性 `ipab.web/v1` 通道向宿主报告监听端口并关闭通道句柄；宿主仅构造规范的
`http://127.0.0.1:<port>/` 作为会话 `webUrl`（并拒绝与 Daemon 端口冲突）。
浏览器打开归属 IPAB 宿主统一管理：`ipab exec` 默认仅打开一次返回的 `webUrl`，
`--no-browser` 关闭自动打开（适用于 SSH／无桌面环境），MCP/HTTP 仅在显式传入
`openBrowser: true` 时打开；打开失败明确发出警告并保留活跃会话，可手动访问返回的
`webUrl` 或通过 `ipab session view <sessionId>` 查看。
前端 Vite 产物与 Node 后端在同一 App Bundle，
运行不需要 Vite dev server 或 node_modules。前端与后端分开构建、通过框架通信；
IPAB 仍只执行 Node 入口，不新增 Browser profile。框架不解释 Viewer／Task 业务。
框架 API、请求校验及页面生命周期见
[Web App SDK](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/web-app-sdk/README.md)。

项目准备工具默认使用当前项目，
默认 Node 策略读取以下数据配置，不加载 JS 配置、npm lifecycle hooks 或用户插件；
显式 `ipab-prebuild` 策略则使用上面的可信项目编译契约：

```yaml
entry: src/main.ts
resources: []
supportedSchemas: []
build:
  includeSource: true
app:
  name: hello
  version: "0.0.0"
  description: ""
  # icon: resources/assets/icon.png
  # i18n:
  #   zh-CN:
  #     name: 你好应用
  #     description: 应用描述
```

脚手架注释展示 author/license 覆盖、icon 放置、name/description
i18n 与类型源文件。
可选功能默认关闭，不生成虚构 icon／Schema 或空目录占位文件。启用 icon 时创建
`assets/icon.png`，将 resources 的 `[]` 替换为 `[assets/icon.png]`，再取消 icon
行的注释。启用类型时创建纯类型对象
`schemas/note.json`（仅 contentType/schema），将 supportedSchemas
的 `[]` 替换为 `[schemas/note.json]`。已有 `ipab.json` 仍支持；迁移时转换为
`ipab.yaml` 并删除旧文件。只允许这两种配置且必须恰好存在一个，拒绝二者并存。
两种格式使用严格数据解析，拒绝重复键、未知字段／非法类型；注释和格式不参与
App 身份。不加载 JS 配置、不执行 hooks。

- 可选顶层 `discovery` 用于声明 App 静态发现提示（不改变 `app.json` 或
  `node-app.v1` Schema
  CID），支持字段：`mode`（`"viewer" | "editor" | "tool"`）、`capabilities`（`["read", "edit", "create", "export", "collaborate"]`
  子集）、`tags`（最多 16 项小写标识符）与 `summary`（≤
  280 字符）。构建时确定性输出为 `resources/ipab-discovery.v1.json`（含
  `version: 1`），`config.resources`
  不得与该路径冲突。缺失或损坏时聚合器平滑降级，不阻断发现。
- `ipab.yaml` 顶层不再接受 `capabilities` 字段；普通 App
  在活跃运行期间默认开放受限子会话嵌入（`ipab.embed/v1`、`scoped-app`），
  无需静态声明或宿主白名单配置，见
  [嵌入子会话](open-app.md#embedding-child-sessions)。
- 可选独立顶层 `session: { singleton: true }` 声明 exec 单例，`false` 或省略
  保持独立；构建写入规范 `resources/ipab-session.v1.json`，不是权限。无论是否
  参与单例复用（含直接加载本地 `.car` 或目录的 `exec` / `open`），只要 Bundle
  存在 `resources/ipab-session.v1.json`，加载阶段均强制校验其为精确规范 v1
  字节（`{"version":1,"singleton":true}\n` 或
  `{"version":1,"singleton":false}\n`），畸形声明在执行应用代码前以
  `APP_SESSION_INVALID` 拒绝。
  默认 Node 与 `ipab-prebuild` 策略都经 `@ipab/cli/devtools` 的 `prepareApp`
  生成声明，再执行
  `ipab bundle assemble dist/prepared-app --output dist/app.car`。
  `ipab bundle build SOURCE` 面向已展开的 Bundle 目录，不编译 `ipab.yaml`。
- 入口必须是 `src/` 下的 `.ts` 文件，并实际包含于项目 `tsconfig.json`。
  显式执行项目 `node_modules/typescript/bin/tsc`，强制严格检查与 noEmit，
  不允许 noCheck 跳过检查；缺依赖时失败并提示显式安装，不回退全局 tsc。
- 检查成功后 esbuild bundling=true/platform=node/format=cjs，生成唯一
  `resources/app.cjs`（最多 8 MiB），静态 npm 依赖纳入程序，只允许 Node
  builtins 外置；动态／间接 require/import、不兼容的 top-level
  await 等明确失败。
  程序不在构建时执行。
- resources 默认为空，只接受 `assets/` 下明确列出的非隐藏普通文件，
  无 glob、目录扫描或符号链接。资源在 App Bundle 内为
  `resources/assets/message.txt`。App 本体不打包源码、node_modules、配置、
  `.env` 或未选中的资源；可信 prebuild 的目录资源允许嵌套 Bundle 的
  `.bundle.yaml` 与 `.bundle-type.yaml`
  文件，其他隐藏文件与目录仍拒绝。应用通过自己的 App CID 和 Space
  context 读取资源，
  不依赖 materialized 程序旁的本地文件。
- supportedSchemas 默认为 `[]`，旧源配置省略也按空处理。只接受 `schemas/`
  下显式、唯一、非隐藏 `.json` 普通文件，无 glob、扫描、目录或符号链接。
  每个文件是**完整 Bundle 定义**（name、可选 description、entry 的
  必填 path/contentType、可选 schema），不是裸 JSON Schema；例如：

  ```json
  {
    "name": "Note",
    "entry": {
      "path": "note.json",
      "schema": { "type": "string" },
      "contentType": "application/json"
    }
  }
  ```

  严格解析并复用 Bundle
  runtime 校验完整类型定义、归一化和编码，按实际 CID 去重，
  roots 和 block records 按 CID 排序；改变源文件列表顺序不改变产物。
  非空列表生成单个 `resources/supported-schemas.car` 并自动写入 app.json
  supportedSchemas 路径；空列表不生成文件或字段。坏／缺源定义使整次构建失败，
  保留旧 CAR，仅清理本次自有数据。

- 每次使用全新唯一自有 staging，写入实例 `.bundle.yaml`、内置
  `.bundle-type.yaml` 和默认 `app.json`，
  再复用 Bundle Builder 固化 CAR／CID。失败不打包旧程序或旧资源，
  只清理本次 staging，不清空 `dist`、旧 staging 或 Store。
- 默认 `dist/app.car`；沿用 `bundle.outputDir` 配置及其环境覆盖，
  但 App 输出必须在项目 `dist/` 内或项目外且扩展名为 `.car`，不得穿过符号链接。
  `--output` 相对当前工作目录解析。已有普通 CAR 需 `--replace`，
  类型检查／编译／资源失败保留原产物；不能用 replace 覆盖源码。
- `--json` 输出单个含 kind=`app-bundle`、cid、schemaCid、output、bytes 的结果，
  另有 imported 布尔值；启用源码时另含 source 对象，见下节。诊断／进度在 stderr。默认把 App
  CAR 的原始 block 写入
  当前 Store，**不 pin／retain**；`--no-import` 仅生成 CAR，不访问 Store。
  写入失败命令非零、保留已生成 CAR，可用 `bundle import FILE.car` 重试。
  没有自动执行、pin、watch 或另一个任务系统；未 pin 内容可能被外部 GC 回收。

### App CAR 中的源码

`build.includeSource` 默认为 `true`，默认 Node 与 `ipab-prebuild` 策略均适用。
项目工具的 `prepareApp(directory, { includeSource })` 调用可覆盖配置。
项目脚本执行准备和打包；通用 `ipab bundle assemble` 不执行准备脚本。

```powershell
pnpm run build
ipab fs set apps/hello --source .\dist\app.car
```

启用时生成独立 Content Bundle CAR：默认 `dist/app.source.car`，显式输出
`release.car` 时为同目录 `release.source.car`。源码完整类型定义放在项目根
`.bundle.yaml` 引用 `.bundle-type.yaml`；内置 Node/Web 模板生成
`IPAB App Source` 实例，以 `package.json`
为 JSON object 入口，其余项目文件为资源。没有 manifest 的项目会在源码快照中生成
新拆分协议的默认 manifest／类型文件，不修改项目目录。已有 manifest 必须严格通过
通用 Bundle 校验；旧 profile 或缺失引用类型文件不补全、不降级。
根 manifest、类型文件、入口及明确选择的构建输入被忽略时失败，提示修正规则或禁用源码包。

源码来自当前工作目录内容，包含未提交、未跟踪且未忽略的文件，不是 Git HEAD。
使用项目根及子目录的 `.gitignore`，支持目录剪枝、否定和子目录覆盖；
不依赖 Git 命令、仓库外祖先规则、`.git/info/exclude` 或机器全局配置。
不管忽略规则如何，都排除 `.git`、`node_modules`、根 `dist/`、活跃默认输出目录、
本次两个输出路径、根 `.ipab-app-*` staging 和 `.bundle-ignore` 控制文件。
源码选择不读取 `.bundle-ignore` 中的规则。符号链接和非普通文件拒绝；
字节、路径数量和深度受 Bundle 预算限制。**Gitignore 不是敏感信息扫描器**，
分发前须检查规则；模板默认忽略 `.env` 和 `.env.*`。

App 的 `app.json` 记录原源码 Bundle 的身份：

```json
{ "source": { "cid": "<源码 Content Bundle 的准确 CID>" } }
```

该字段由准备工具生成，不允许 `app` 元数据覆盖。新构建将这个 CID 对应的
UnixFS 子树挂在 `source/`，**不是**把 `.car` 文件嵌套成单个资源。
只导入或发布 App CAR 就包含源码 DAG；即使离线，也可 `ipab fs get <源码CID>`。
旧 App 若只有弱关联，仍需另行提供源码。关闭源码时不生成源码包、不挂入子树、不写关联；
不会删除以前生成的源码 CAR。

构建前冻结所选文件，构建后重新核对文件集合和字节，发现变化则失败，
不以构建后的源码冒充输入。编译／校验失败保留旧产物；两个 CAR 分别原子提交，
不是跨文件事务，最终 App 提交失败时已完成的独立源码 CAR 可能保留。
源码 CID 提供可校验的溯源，不保证可获取或任意环境下字节级复现：
锁文件、准确工具链、外部依赖及 hooks 的环境／网络输入仍需项目自行控制。
启用源码时，配置注释等原始字节的变化也会经由源码 CID 改变最终 App CID。

### App 元数据与内置类型

`app.json` 的 `name`、`version`、`entry` 必填；description 缺省为 `""`。
App 名称不为空白，版本使用准确 SemVer 2.0（支持 prerelease/build，不接受范围或
数字标识的多余前导零）。可选 author 为 `{name, email?}`，name 不为空白，
email 使用简单 `name@domain.tld` 检查；可选 license 是非空白声明文本，
**不控制读取、复制或执行，不提供 DRM**。
icon 是 Bundle 根相对的 `resources/` 普通文件路径，loader 验证安全路径和存在性，
不承诺 MIME／图像解码。默认 Node build 的 icon 必须引用已选中的
`resources/assets/` 文件；`ipab-prebuild` 可引用所选产物文件或目录中的资源文件。

可选 i18n 是由 Node Intl 接受的 BCP47 locale tag 到 `{name?, description?}`
的映射，拒绝无效或规范化重复的语言 tag、未知字段与非字符串翻译；
翻译名也不得为空白。语义为选中语言的字段分别覆盖 base name/description，
缺少翻译／字段回退 base，不实现语言选择 UI，也不隐式按前缀选择其他语言。
name／author
name／email／license／icon／version／supportedSchemas 路径的文本上限为 1024 字符。

构建从普通 `package.json`
的 name/version/description/author/license 复制元数据，
`ipab.yaml.app`（或旧 `ipab.json.app`）可覆盖这些字段并添加 icon/i18n；
不可覆盖生成的 entry、supportedSchemas 或 source。脚手架显式展示 name/version/description，
删除某个覆盖字段即可继承 package.json，描述未提供时为空。`.bundle.yaml`
的 title/description 描述单个 App 实例，`.bundle-type.yaml` 定义共享纯类型；
单个 App 元数据变化会改变内容根 CID，
不会改变共享类型 CID。

离线 URI `builtin://schema/node-app.v1` 对应完整定义和 canonical DAG-CBOR CID：
`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`。
可用于 `bundle inspect` 与 `binding set/rm/resolve`；状态只保存 CID。
这是有意的未发布协议迁移：旧 App 类型 CID 不再执行，app.json 的冗余
profile/runtime 字段仍被拒绝。本次实例／纯类型拆分改变了共享类型身份，
旧 App CID 不被静默接受；旧包应重建并显式更新 pin/register，不自动迁移。
Node 执行契约由完整类型 CID 唯一确定，不由 license 或 metadata 开关选择。

app.json 的可选 supportedSchemas 是安全的 `resources/` 普通文件路径，必须存在，
不可碰撞程序入口或控制文件；外部手工构建的 App 也须遵守。loader 在任何执行
（包括 exec）前验证此嵌套 CAR。它是非空、多根 Schema collection：每个 root
都必须为纯类型对象的 CIDv1/DAG-CBOR/SHA-256，单 block 最多
1 MiB；必须含所有 roots，拒绝重复 roots／block records、额外 block、坏 hash、
非 canonical 定义或非法 Schema。复用现有文件数、字节、深度和聚合
work 预算，拒绝空的已声明 CAR。该声明不解析或改写 argv，exec 不做输入类型匹配。
嵌套 CAR 永不自动导入 Store、注册、pin 或 retain 其 roots；外层 App 保留的是
嵌套文件字节，不承诺其中 Schema blocks 可以全局按 CID 读取。
通用 Bundle Builder／import 对该资源保持不透明；
register 仅在所选 Swarm 登记共享关联，
显式 `--swarm` 才读写共享注册表。

## Bundle 开发（底层）

目录根 `.bundle.yaml` 是实例 manifest，只允许必填非空 `title`、
可选 `description`（缺省空串）和必填安全相对文件路径字符串 `entry`、`type`。
引用的类型文件通常为 `.bundle-type.yaml`，只允许必填合法 MIME `contentType`
与可选标准 JSON Schema Draft 2020-12 `schema`；缺省 `$schema` 即该版本，
显式声明仅接受 `https://json-schema.org/draft/2020-12/schema`。
Schema 字面值保留，不注入 `$schema`、不应用 `default` 或删除字段；
省略 schema 和显式 true 的类型身份不同。旧嵌套 entry、name 和 defaultValue 被拒绝。
纯类型对象的 canonical DAG-CBOR / SHA-256 / CIDv1 用于注册；
title、description、entry/type 路径与实际数据修改均不改变类型 CID。
全部原始文件字节仍参与 UnixFS 内容根。

`contentType` 接受合法 MIME（含合法参数），不根据扩展名推测格式。
`application/json`、`application/yaml`、`application/jsonl` 和 `text/markdown`
提供结构化解码；其他 MIME 的入口只进行字节／完整性检查。
即使声明 schema，也只检查 Schema 本身，不声称已校验不支持解码的入口。
当前解析器忽略 MIME 大小写，但不剥离参数；带参数 MIME 合法，入口报告 unsupported。
省略 schema 不约束解码值；有 schema 时验证实际入口，不生成数据。
Markdown 的纯类型 `schema` 只约束文件开头 YAML frontmatter
对象，不约束正文。准确 `---` 行包围 frontmatter，支持 LF／CRLF；
缺省或空 frontmatter 视为 `{}`，能否通过由 Schema 决定。
未闭合 frontmatter、重复键、非对象数据及非法 YAML 明确失败。
整个入口（包括正文）仍须符合 UTF-8 和字节预算，正文与链接不触发业务解析或读取。
正文和资源由作者或通用 Template Bundle 提供，不从 Schema 推导初始数据。
Schema meta 校验使用 Ajv2020，数据使用 TypeBox Check 解释器，不生成验证代码。
format 仅作 annotation；支持文档内指针／anchor 与嵌套 $id，不加载外部 Schema。
共享 work／depth 限制约束遍历与求值访问，不提供 ECMA regex 的硬 CPU／时间限制，
不是不可信 Schema 的沙箱。
完整语义见
[Bundle runtime](../packages/bundle/README.md)。

从仓库根体验以下离线闭环（`ipab` 也可以替换为
`node .\apps\cli\dist\main.js`）：

```powershell
ipab bundle build .\examples\note-type\.bundle-type.yaml --schema-only --no-import
Copy-Item -Recurse .\examples\note-type .\my-note
ipab bundle build .\my-note --no-import
ipab bundle inspect .\my-note\dist\bundle.car --json
```

- `bundle build SOURCE` 校验实际入口，产出默认 `dist/bundle.car`；
  `--schema-only` 只读取并校验完整类型定义，产出单 block `dist/schema.car`
  和准确类型 CID，不要求实际入口存在。SOURCE 此时也可为定义文件。
  两种构建默认把结果写入当前 Store、不 pin／retain；`--no-import` 关闭写入，
  保留纯离线构建。`--json` 的 imported 表示是否已写入；写入失败保留 CAR，
  命令非零且不输出成功结果，可通过 `bundle import FILE.car` 重试。
  JSON `validation` 为入口 `{status, contentType}`；`--schema-only` 为 null，
  不把类型定义有效误报为入口数据已验证。
- `bundle init` 与根 `init` 已移除。使用
  `ipab template render TEMPLATE NAME [-o|--output DIR]`
  和通用 Template Bundle 创建内容，或手工编写完整定义与实际入口；
  类型 CID／类型 CAR 不是模板，不会自动生成数据。
- `bundle inspect SOURCE` 接受目录、定义文件、`.car` 或 CID；
  全部适用校验通过才报告成功。未固化目录的 JSON `cid` 为 `null`，
  不把它冒充已构建根。CAR 必须单根且自足，本地缺块不隐式联网补齐。
  JSON `validation` 分别报告 definition=`valid`、storage=`verified` 或
  `not-applicable`，以及 entry 的 `{status, contentType}`（独立类型为 null）。
  entry.status 为 `validated`、`schema-absent` 或 `unsupported`；
  后两者不表示数据已通过 Schema 校验。
- 本地初始化／检查及 `build --no-import` 不需要 Store。默认构建导入和 CID 读取
  复用已有 Store 配置；不自动启动 daemon、执行 App 或 pin。
- `bundle import FILE.car` 是显式的 CAR → Store 入口，接受 App／Content Bundle
  或类型 CAR。输入必须为普通 `.car` 文件、单根且自足；先验证全部 block 的
  SHA-256、完整 DAG 和 Bundle／类型定义，缺块不从 Store 或网络补齐，
  验证失败不写入 Store。始终导入当前本地 Store，无需安装 Kubo；
  上游 Gateway 不参与导入写入，不上传到上游。
  使用 Store put 保存原始 block 和准确 CID，不 pin／retain，重复导入安全；
  不保证外部 GC 后仍可用。
  不执行 App、不创建 pin／register／执行历史，也不执行 GC。失败停止后续
  写入，不删除共享 block 或已有保留，部分 block 可能已写入；存储／关闭失败不报告成功，
  可重试同一 CAR。`--json` 输出 kind=`bundle-import`、cid、schemaCid、
  source（输入绝对路径）、blocks（唯一 block 数）、bytes（CAR 文件字节数）
  和 validation（入口 `{status, contentType}`，独立类型为 null）；
  人类输出给出根 CID，诊断／进度进入 stderr。
- `--output FILE`／`-o FILE` 覆盖具体产物位置，相对当前目录；
  `--replace` 仅授权原子替换普通产物文件，不能覆盖定义或入口。没有二进制
  stdout／stdin 模式；`--json` 输出单个结果对象，诊断与进度进入 stderr。
- 默认输出目录是源目录的 `dist`，可通过 `bundle.outputDir` 或
  `IPAB_BUNDLE_OUTPUT_DIR` 设置共同目录；相对配置在构建时相对源目录解析。
  不自动重写项目忽略规则。
- 根 `.bundle-ignore` 使用 gitignore 风格规则，初始化写入 `/dist/`，
  不默认忽略所有 CAR。控制文件本身不打包；忽略定义或实际入口明确失败。
  活跃默认输出目录（位于源目录内时）及本次输出文件不进入本次构建，
  因此无 ignore 文件时重复默认构建也不会把自己的产物带入。
- 构建先完整校验／消费输入，再提交完整 CAR；失败／取消清理本次临时文件，
  不清空源目录、`dist` 或共享 Store。再次构建已有产物需显式 `--replace`。

### Agent Skill Bundle

当前源码构建的 CLI 交付 IPAB Skill，源码在
[skills/ipab](../skills/ipab)，构建时生成经过校验的
`dist/builtins/skill.ipab.car`。
它使用下面同一份 Agent Skill 类型契约，以 `SKILL.md` 为入口，
附带 `references/USAGE.md`；frontmatter 介绍用途与 Swarm，简短正文说明信息共享、
成果贡献和协作迭代。doctor 只读检查检测到的 Agents 是否已安装此随包版本；
`doctor --fix` 经授权后调用固定官方安装器全局安装／更新，不需要 Swarm。
来源在同一受保护 ledger 中标为 `bundled:ipab`；不覆盖自定义内容、本地编辑或
Swarm 来源的安装，也不静默转换归属。未检测到 Agent 时明确报告未检查。
创建新 Swarm 时也读取 CAR，将普通 `ipab/skills/global/ipab`
与根 State Bundle 配置、四模板放入首个 HEAD（五个普通 Names，没有 bootstrap Meta
Name）；不读取仓库 Skill 目录，不自动修改已有 Swarm。

Swarm 在 `skillPath`（默认 `ipab/skills`）下分为
`<skillPath>/global/<skill-name>`
与 `<skillPath>/types/<schemaCid>` 两个扁平子目录：

- `skill list` 同时展示 Global Skills（共享 Name、准确 payload CID、frontmatter
  安装名和本机状态）与 Type Skills（`TYPE CID` → `SKILL NAME` / `SKILL CID`）；
  `--json` 返回结构化信息（含 `typeSkills` 与 `description`）。
- `skill resolve SCHEMA_OR_CONTENT` 按类型 CID、内容 Bundle CID、Swarm
  URI 或本地
  `.car`/目录查询关联的 Type Skill；未关联退出码 `1`（`SKILL_NOT_FOUND`）。
- `skill set SKILL [--global] [--schema SCHEMA]... [--replace]` 与
  `skill rm [NAME] [--schema SCHEMA]...` 在本地 Swarm 与 Remote Hub Swarm 均
  通过单次原子 HEAD / `/v1/fs/mutate` 路径 CAS 写入或移除全局与类型 Skill 关
  联（绝不触发 `skills@1.9.1` 门禁或隐式安装；Remote Hub 上混合更新同样对已
  匹配链接加 CAS 预期保护，任一缺失目标在 `skill rm` 中整批拒绝）。
- `skill sync [NAMES...]` 仅扫描 `<skillPath>/global/*`（支持本地与 Remote Hub
  Swarm；`swarm sync` 仅同步远端已验证缓存，绝不隐式安装全局 Skills）：无 Name
  同步所有发现的 Global Skills；指定 `ipab code-review` 等 frontmatter 安装名
  或完整共享 Name（`ipab/skills/global/ipab`）时，从同一已验证快照选择子集；
  重复身份错误，缺失选择器按普通名称缓存规则刷新一次。重复 `--agent AGENT`
  选择目标；省略时仅安装到 universal（`~/.agents/skills`），
  不自动按检测结果扩展。doctor 的随包引导安装则显式选择检测到的全局 Agents，
  不启用覆盖。一次只操作 `--swarm` 或保存默认值选出的一个 Swarm，
  无 `--all`。Remote Hub 上 `--refresh` 强制联机验证，`--no-refresh` 复用已预
  热已验证快照不推进 HEAD，默认联机并在断网时只读回退已验证缓存（不覆盖上次
  成功同步时间戳）。

```sh
ipab skill list --swarm work
ipab skill sync --dry-run --json
ipab skill sync ipab --agent github-copilot --yes
ipab skill sync ipab --replace --yes
```

Skills 子命令需要 Node >=22.20.0；其他 CLI 命令最低环境不变。
真实安装调用精确固定的
`npx --yes --package skills@1.9.1 skills add LOCAL --global --agent AGENT --skill NAME --copy --yes --json`；
不自行安装、不假设 canonical 目录对所有 Agents 有效。确认前显示源、准确版本、CID、文件变更与目标目录；`skill list`
与
`skill sync --dry-run` 为纯只读操作：不创建 HOME 下 `.ipab/skills` 目录或锁文件
（`operation.sqlite`）、不落盘暂存目录、不调用 npx、不写入归属账本，也不改
动全局 Skills（若已有受保护账本则以只读方式校验并读取，缺失视为空、损坏或不
安全权限则报错）。真实安装仅在授权应用阶段获取 HOME 锁并重新校验后再执行。
非交互安装需要 `--yes`，仅跳过 IPAB 确认，不隐含覆盖授权。
`skill sync --replace` 可显式覆盖选中目录的非托管内容和本地编辑；
跨来源归属、未选目录、预览后的并发修改及 symlink／junction 仍受保护。
来源移除不会自动删除本地安装。
HOME 下受保护 `.ipab/skills` 保存来源配置 URL／Name／CID、文件指纹、
实际路径／Agents 与 pending 恢复信息；部分失败逐项报告并非零，可重试：
安装器收到中断退出码（`130`／`143`）时以 `ABORTED` 立即停止后续 Agent 并保留
pending 归属与源内容；其他非零退出优先保留真实退出码、移除控制字符／凭据／含令牌
URL 且限长 1000 字符的 stderr 尾部与可重试提示（不会先解析 stdout 回执或被空
stdout 的 JSON 解析错误掩盖，也不信任非零退出时看似成功的 stdout）；仅退出码为
`0` 时才解析并校验单条 `installed` 回执及目标目录文件指纹后再提交账本，已成功
Agent 保留提交状态，重试同一 `skill sync` 仅恢复或补装失败项。
不会执行 Skill hooks／scripts；明确授权的第三方 installer 有用户权限，
并非沙箱。子进程设置官方 `DISABLE_TELEMETRY=1`／`DO_NOT_TRACK=1`
禁用遥测和远程审计，并禁用 npm 生命周期脚本与审计。

旧准确 State／Meta 类型的 templatePath／registryPath 功能保留，但缺少 skillPath
会明确阻止 Skills 操作。旧 v5 根配置没有就地迁移命令：必须新建已播种 Swarm，
显式重发审查后的 Names；发布用户 Name ipab 不改变根配置。仅旧 v2/v3/v4 的
standalone Meta 可显式发布新类型并核对 `--expect`。按
[分类型迁移](swarm-meta.md#existing-swarms-and-migration)
操作，不使用硬编码 fallback。
Bundle 的安装与 Agent 正文加载是独立步骤，没有通用
`default: true` frontmatter 或安装后自动修改 Agent 配置的行为。

[示例目录](../examples/agent-skill)提供可复用的完整
[类型定义](../examples/agent-skill/.bundle-type.yaml)，示例 manifest 选择
`SKILL.md`、
`contentType: text/markdown`，遵循
[Agent Skills 字段规范](https://agentskills.io/specification)：

- 必填 `name`、`description`，均为字符串。name 长度 1–64，
  仅 ASCII 小写字母、数字与单个连字符，不能以连字符开头／结尾；
  description 长度 1–1024。
- 可选 `license`、`compatibility`、`allowed-tools`，均为字符串；
  compatibility 提供时长度为 1–500。
- 可选 `metadata`，为字符串值映射。
- 拒绝未知 frontmatter 字段；自定义元数据放在 `metadata` 中。

示例以标准 minLength／maxLength／pattern 校验上述字段约束，
不声称完成 Agent Skills 的全部语义校验：解包目录名与 skill name
一致性及描述质量等由消费端另行检查。正文是 Skill 指令，资源仍为不透明文件。
`allowed-tools` 是声明，不授予权限；构建／初始化／导入／校验不执行 Skill
或脚本，也不安装依赖、自动读取引用、注册 builtin 或加载到 Agent。
Skill 的发现、渐进加载和执行仍由 Agent 适配层负责。

从仓库根构建及检查示例：

```powershell
ipab bundle build .\examples\agent-skill --no-import
ipab bundle inspect .\examples\agent-skill\dist\bundle.car --json
ipab bundle build .\examples\agent-skill\.bundle-type.yaml --schema-only --no-import
```

类型 CAR 可以单独共享，但不是生成数据的模板。复制示例或通过通用 Template
Bundle 生成实际 SKILL.md，自行补充指令和可选
`scripts/`、`references/`、`assets/`。
复用类型时保持纯类型定义不变，实例可选择其他安全入口／类型文件路径，只修改实际
`SKILL.md` 的元数据、正文和资源。
当前 Bundle 仍要求完整 `entry`；无入口资源类型尚未引入。

## 本机 Daemon 生命周期

CLI 常规命令按需在后台拉起当前 `state-dir` 的单实例 IPAB Daemon，并等待受保护的
`127.0.0.1` 回环 API 就绪。回环 JSON API 请求体上限为 **16 MiB**
（`16,777,216` 字节）：超过上限的标准 JSON 请求在路由分派前拒绝并返回 HTTP
`413`（载荷保留
`code: "PAYLOAD_TOO_LARGE"`、`exitCode: 2`、`phase: "daemon"`）；
协商为 `application/x-ndjson` 的流式请求保持现有带内错误帧语义。也可显式控制
Daemon 生命周期：

```sh
ipab daemon start    # 后台启动（幂等）
ipab daemon status   # 查看 PID、stateDir、活跃会话数（不自动拉起；未运行退出码 1）
ipab daemon restart  # 停止（未运行时忽略）并重新后台启动
ipab daemon stop     # 优雅排干并停止后台 Daemon（未运行退出码 1）
ipab daemon run      # 前台运行（不支持 --json）
```

裸 `ipab daemon`
仅显示帮助。系统控制台（查看 runs、sessions、connections、storage
与 diagnostics）作为普通 App 安装至 `local` Swarm（
`ipab app set console ./app.console.car --swarm local`），可选通过
`ipab config set console.cid <CID>`（或 `IPAB_CONSOLE_CID`）为该精确规范 CID
授予本地宿主控制面特权（`daemon.observe`、`session.close`、
`session.note.edit` 与 `privileged-console` `session.embed`；`ipab/apps/console`
本身绝不授予特权），然后通过 `ipab exec console` 打开（MCP 宿主中通过
`session_exec({ app: "console", openBrowser: false })` 打开）。

## Store、配置与结果

读写及保留使用本地 `@ipab/ipfs-store`；Content Bundle 校验使用本地
`@ipab/bundle`。
`store.gateway` 为可选只读 HTTP(S) Gateway URL（`IPAB_STORE_GATEWAY` / 用户配置
`ipab config set store.gateway <URL>`），仅用于本地缺块时校验拉取；在运行中
Daemon 内修改或重置后**免重启即刻生效于下一次本地缺块**（受环境变量遮蔽时仅保存
用户配置不切换活跃源，重置回退至公共配置或无上游源）。

| 配置键                                | 默认      | 值域／环境变量                                                                                                                                                                                |
| ------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `console.cid`                         | `null`    | 本地宿主控制面特权信任锚（仅当启动的规范 App CID 精确匹配时授予 System Console 控制面与 `privileged-console` `session.embed` 特权；`ipab/apps/console` 本身绝不授予特权）；`IPAB_CONSOLE_CID` |
| `embed.maxPerParent`                  | `4`       | 单父会话最大并发嵌入数（非负安全整数，`0` 或 `unlimited` 关闭上限，`default` 恢复默认，修改后免重启生效）；`IPAB_EMBED_MAX_PER_PARENT`                                                        |
| `session.maxManaged`                  | `8`       | 普通托管会话并发配额上限（正安全整数 `>= 1`，修改后免重启生效）；`IPAB_MAX_MANAGED_SESSIONS`                                                                                                  |
| `session.idleTimeoutMs`               | `600000`  | 脱离前台后的空闲协商超时毫秒数（`>= 0`，`0` 关闭，跳过已保留会话）；`IPAB_SESSION_IDLE_TIMEOUT_MS`                                                                                            |
| `session.viewportIdleTtlMs`           | `300000`  | 单会话 MCP Viewport 附着空闲 TTL 毫秒数（`>= 0`，`0` 关闭，到期仅解除该会话附着不杀传输）；`IPAB_SESSION_VIEWPORT_IDLE_TTL_MS`                                                                |
| `session.memoryLimitMb`               | `null`    | 托管会话总内存预算（正整数 MB，默认 Opt-in 关闭）；`IPAB_SESSION_MEMORY_LIMIT_MB`                                                                                                             |
| `session.memoryPressureHighPercent`   | `null`    | 宿主机内存高压水位百分比（`50..99`，默认 Opt-in 关闭）；`IPAB_SESSION_MEMORY_PRESSURE_HIGH_PERCENT`                                                                                           |
| `session.memoryPressureLowPercent`    | `80`      | 宿主机内存退出高压滞回水位百分比（`40..98`，`< high`）；`IPAB_SESSION_MEMORY_PRESSURE_LOW_PERCENT`                                                                                            |
| `session.memorySampleIntervalMs`      | `30000`   | 内存压力后台采样周期毫秒数（`0` 关闭或 `5000..300000`）；`IPAB_SESSION_MEMORY_SAMPLE_INTERVAL_MS`                                                                                             |
| `session.reclaimNegotiationTimeoutMs` | `3000`    | `resource_pressure` 协商等待毫秒数（`500..30000`）；`IPAB_SESSION_RECLAIM_NEGOTIATION_TIMEOUT_MS`                                                                                             |
| `session.reclaimExitGraceMs`          | `2000`    | 协商接受后的退出宽限毫秒数（`500..30000`）；`IPAB_SESSION_RECLAIM_EXIT_GRACE_MS`                                                                                                              |
| `session.retentionDefaultTtlSeconds`  | `1800`    | 后台保留租约默认 TTL 秒数（`1..86400`）；`IPAB_SESSION_RETENTION_DEFAULT_TTL_SECONDS`                                                                                                         |
| `session.retentionMaxTtlSeconds`      | `86400`   | 后台保留租约上限 TTL 秒数（`60..604800`）；`IPAB_SESSION_RETENTION_MAX_TTL_SECONDS`                                                                                                           |
| `session.reclaimRetainedOnCritical`   | `false`   | 极端内存压力且无普通可回收候选时是否允许回收 `background_retained` 会话；`IPAB_SESSION_RECLAIM_RETAINED_ON_CRITICAL`                                                                          |
| `swarm.default`                       | `local`   | 默认 Swarm 选择器（`local`、已注册别名、规范 URL 或 `default`，持久化为规范 URL；如 `ipab config set swarm.default local` 保存用户覆盖，`ipab config reset swarm.default` 移除覆盖）          |
| `swarm.syncInterval`                  | `60`      | 同步间隔秒数，1–86400；`IPAB_SWARM_SYNC_INTERVAL`                                                                                                                                             |
| `store.gateway`                       | `null`    | 只读 HTTP(S) Gateway URL 或 `default`（修改／重置后免重启生效于下一次本地缺块，不发起网络探测）；`IPAB_STORE_GATEWAY`                                                                         |
| `history.enabled`                     | `true`    | `true/false`；`IPAB_HISTORY_ENABLED`                                                                                                                                                          |
| `history.limit`                       | `20`      | 正的安全整数；`IPAB_HISTORY_LIMIT`                                                                                                                                                            |
| `output.retention`                    | `history` | `history/none`；`IPAB_OUTPUT_RETENTION`                                                                                                                                                       |
| `bundle.outputDir`                    | `dist`    | 非空目录路径；`IPAB_BUNDLE_OUTPUT_DIR`                                                                                                                                                        |

`config get [KEY]` 显示有效值与 `flag/env/user/default`
来源；`config set KEY VALUE`
保存用户层配置；`config reset KEY` 移除单键用户覆盖。优先级为
`flag > env > user > default`。
状态目录由 `--state-dir` / `IPAB_STATE_DIR` 引导；Content Store 数据目录由
`--store-data-dir` / `IPAB_STORE_DIR` 引导（用于沙箱隔离，无需依赖未公开的
`TASK_CONTENT_CONFIG`）。常规 CLI 命令（含冷启动与已预热 Daemon 复用）在探活或
拉起 Daemon 之前及独立 `State` 打开路径中，均会对已存在的状态根目录执行只读、有
界、逐名先判定的顶层布局准入检查（仅放行受管文件／子目录名，并对并发 Hub 登记
写入产生的精确瞬态 `hub-swarms.json.lock` 与 `hub-swarms.json.<uuid>.tmp` 做
有界复检后要求恢复干净列表，绝不放行通配 `.tmp` 或遗留文件）；遇到未知或保留名
称（如 `unknown-child`、`NUL`）立即以退出码 `1` 与 `UNSAFE_STATE_STORAGE` 拒
绝，不接触目标子项、不拉起 Daemon、不自动修复或收编。完整跨条目属主／ACL、SQLite
快照及环境健康诊断仍由 `ipab doctor`
承担。同一客户端实例内的并发冷启动请求共享单次端点解析与
Daemon 拉起（避免重复启动或矛盾诊断）；Daemon 首次自启提示严格输出到 `stderr`
（绝不污染 `--json` 标准输出）。冷启动就绪轮询采用单调时钟与 30 秒上限（并在
截止时刻执行末次已认证 `/health` 校验）；启动各阶段耗时与失败时的脱敏启动摘要
（分支、PID、耗时与最后探活分类）均记录于受保护
`<state-dir>/swarm-daemon/daemon.log`，并在启动失败时附带末尾脱敏诊断行。

## 会话、运行历史与隐私

`ipab session` 统一管理活跃运行态会话与已归档历史记录（8 种 SessionStatus
状态：`starting`、`active`、`detached`、`disconnected`、`closing`、`finished`、
`interrupted`、`crashed`）。新建 Session 直接沿用所属 Run 的规范 UUID
（`sessionId === runId`）；运行期、历史视图、CLI、Daemon HTTP、MCP、
系统控制台与浏览器链接全程共享同一 UUID。

```sh
ipab session list [--all] [--status STATUS] [--app APP] [--since RFC3339] [--until RFC3339] [--limit N] [--before ID]
ipab session show SESSION_ID
ipab session note get SESSION_ID
ipab session note set SESSION_ID NOTE_TEXT [--expect-version N]
ipab session note clear SESSION_ID [--expect-version N]
ipab session note history SESSION_ID [--limit N] [--order asc|desc] [--before-seq SEQ | --after-seq SEQ]
ipab session view SESSION_ID [--view-uri URI] [--browser | --no-browser]
ipab session call SESSION_ID TOOL [--args JSON | --args-file PATH]
ipab session close SESSION_ID [--publish TARGET]
ipab session kill SESSION_ID
ipab session retain SESSION_ID --reason TEXT [--ttl SECONDS]
ipab session unretain SESSION_ID
ipab session pressure [--refresh]
ipab session rm (SESSION_ID... | FILTERS) [--delete-output] [--yes]
```

- `session list` 默认列出非终态及未清理的 `disconnected`/`interrupted`/`crashed`
  会话；传 `--all` 包含已归档 `finished` 历史记录。表格包含 `NOTE`
  摘要列（无便签显示 `-`），`--json` 均附带 `note`、`noteUpdatedAt` 与
  `noteVersion`。
- `session show`
  展示活跃会话的状态、views 与工具 Schema，或终态会话的退出码、耗时、日志路径与输出挂载，并在独立区域展示当前便签
  `note`、`noteUpdatedAt` 与 `noteVersion`（与 `status`、`endedAt`
  及运行产物清晰区分）。
- `session note` 读取、更新、清空或查看会话便签的只追加变更历史：
  - `session note get SESSION_ID` 读取当前便签、更新时间与版本号；
  - `session note set SESSION_ID NOTE_TEXT [--expect-version N]` 更新便签，或
    `session note clear SESSION_ID [--expect-version N]` 清空（置为
    `null`）；支持 `--expect-version N`
    显式乐观锁（未传时 CLI 先读取当前版本再提交 CAS，防并发静默覆盖）；
  - `session note history SESSION_ID` 查看按确定序号 `seq` 排序的变更事件（支持
    `--limit N` 1..200 默认 50、`--order asc|desc` 默认
    `desc`、`--before-seq SEQ`
    与 `--after-seq SEQ` 游标分页）。
- `session view` 打开或获取活跃会话的浏览器 UI URL（默认 `--browser`，传
  `--no-browser` 仅输出 URL）。
- `session call` 调用活跃会话暴露的领域工具（工具返回 `isError: true` 时退出码
  `1`）。
- `session close` 发起协商优雅关闭（不接受 `--save` /
  `--discard`，可编辑会话需要保存时应先调用 App 的 `save` 工具，支持可选
  `--publish TARGET` 将已确认产出发布到目标路径）。超时返回
  `SESSION_CLOSE_TIMEOUT`（永不自动强杀）并区分三个 `timeoutPhase`：
  - `negotiation_response`：应用未在协商宽限期内回复（`canForceKill: true`）；
  - `process_exit`：应用已接受关闭但子进程未在退出宽限期内退出（`canForceKill: true`）；
  - `run_finalization`：子进程已退出但宿主仍在完成日志、存储与历史收尾（`processExited: true`、`canForceKill: false`，无需强杀，查询状态或重试
    `session close` 即可）。
- `session kill` 跨平台强制终止会话进程树（不保存、不等待优雅退出，终态归因为
  `interrupted`）。
- `session retain` / `session unretain` 为 Daemon 托管会话声明、续期或撤销有界
  Operator 后台保留租约（`--reason TEXT` 必填，`--ttl SECONDS` 受
  `session.retentionMaxTtlSeconds` 约束；亦可经
  `PUT/DELETE /v1/sessions/:id/retention`
  或 MCP `session_retention_set` 调用）。
- `session pressure`
  查询当前槽位占用、三态分级计数、宿主机与托管会话内存、回收候选排序与最近回收事件（`--refresh`
  绕过 5 秒采样缓存；对应 HTTP `GET /v1/sessions/pressure`，并增量聚合至
  `GET /v1/daemon/status` 与 MCP `daemon_status`）。
- **OS 风格后台回收与 Console 预留管理槽位**：活跃托管会话按三态运行期分级
  （`foreground`、`background_retained`、`background_reclaimable`）管理。配额满额或开启内存压力阈值触发回收时，系统按可释放内存优先 +
  LRU 顺序仅对后台可回收候选发起有界 `resource_pressure`
  协商，超时或拒绝经二次复核升级为受控强杀（终态 `resource_pressure` /
  `resource_pressure_killed`，保留历史与便签，不代写 Swarm；`user_close`
  始终隔离永不强杀）。已配置的 `console.cid` 在普通配额之外享有 **1 个**
  专用管理槽位，确保配额满额时仍可打开 System Console。
- `session rm` 删除已结束/中断/崩溃记录（支持指定 ID 或按
  `--app`/`--status`/`--since`/`--until` 筛选，非 TTY 需
  `--yes`），并在同事务清理对应便签与变更历史。
  `exec` 与 `open` 产生的输出自动挂载到
  `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`；
  `session rm` 默认保留输出挂载，显式传入 `--delete-output`
  时在防覆盖误删守卫通过后连带卸载对应路径。
- `exec --log APP` / `open --log CONTENT`
  要求历史开启，将 stdout/stderr 分流保存至状态目录 `logs/<runId>/`，
  日志可能包含敏感信息，仅在调试时开启；参数中请勿直接传递秘密。

### 会话便签契约（HTTP / MCP / Console / SQLite）

- **全生命周期可编辑与严格解耦**：只要对应 Session / Run 记录仍被保留（涵盖
  `starting`、`active`、`detached`、`disconnected`、`closing`、`finished`、
  `interrupted`、`crashed`
  及纯历史 Run 记录），人和 Agent 均可读取、更新或清空便签；不存在或已显式删除的记录返回
  `404 SESSION_NOT_FOUND`
  且绝不重建记录。修改便签不启动、不重连、不复活已结束会话，不激活
  `detached`
  会话，不改变运行状态、`endedAt`、闲置计时、关闭协商、未保存修改保护或复用匹配。
- **Daemon HTTP API**：
  - `GET /v1/sessions/:id/note`：返回
    `{ sessionId, note, noteUpdatedAt, noteVersion }`；
  - `PUT /v1/sessions/:id/note`：请求体
    `{ note: string | null, expectedNoteVersion: number }`，同值幂等不追加事件；版本不匹配返回
    `409 NOTE_VERSION_CONFLICT`（`details` 含最新便签、更新时间与版本号）；
  - `GET /v1/sessions/:id/note/history`：支持
    `limit`（1..200，默认 50）、`order`（`desc`|`asc`）、`beforeSeq`、`afterSeq`
    查询参数，返回当前快照、`totalEvents`、事件列表（含
    `seq`、`createdAt`、`previousNote`、`nextNote`）与 `nextCursorSeq`。
- **Daemon MCP 工具**：静态暴露 `session_note_set`（入参
  `sessionId`、`note`、必填乐观锁
  `expectedNoteVersion`）与 `session_note_history`（入参 `sessionId`
  及可选分页参数）；`session_list`
  与 `session_inspect` 同步返回
  `note`、`noteUpdatedAt`、`noteVersion`。系统控制台（`ipab exec console`）亦提供一致的便签展示、编辑与历史查看入口。
- **本地 SQLite 持久化**：当前值与只追加变更事件原子写入 Daemon 本地
  `state.sqlite`（`session_notes` 与 `session_note_events`
  表），重启不丢失，不因关闭或结束自动删除，随显式删除记录统一清理。

## 设计概览

[IPAB Design Overview](design-overview.md) 汇总内容包、单 block DAG-CBOR
Schema、
入口类型契约、App Bundle、默认应用关联、快照及 Store 的设计方向，
并记录当前 Node profile、CLI、Space、输出保留与信任边界；
已确认 CLI 的普通 argv 语义取代早期“App 唯一输入 CID”假设。

## 协议参考

当前协议、标准 Draft 2020-12 Schema、引用边界和共享预算见
[Bundle runtime](../packages/bundle/README.md)，构建接口见
[Bundle builder](../packages/bundle-builder/README.md)。
引用的纯类型文件对象直接编码为一个 DAG-CBOR block；编码后最多
1 MiB，超限不分块。入口 Schema 支持 `$defs` 与本地 JSON Pointer `$ref`，
不接受外部引用。`encodeSchema` 的输入是纯类型对象，不是 manifest 或裸 JSON
Schema。
CAR 携带准确类型 block；保留内容根即可从定义重建类型，无需读取外部 Schema。
旧完整 `.bundle.yaml` profile 和 `entry.schemaCid`
manifest 均拒绝；类型 CID 单独读取时仍须有对应 block。
旧 Schema Bundle 目录、descriptor、builtin 注册键和专用 Builder 已移除，
旧包须重建、更新 manifest 并按新 CID 重新注册，不提供自动迁移。
`x-content-ref` 扩展和递归内容依赖校验
也已移除；含该关键字的 Schema 必须更新，并按新 CID 重新注册。

工程命令、测试与交付要求见 [贡献指南](../CONTRIBUTING.md)。

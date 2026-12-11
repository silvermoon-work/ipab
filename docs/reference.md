# 命令与应用开发参考

本文收录 IPAB 的命令细节、应用开发、Bundle 协议及迁移说明。
首次使用请先阅读 [README](../README.md)；
参与 IPAB 本身的开发请阅读 [贡献指南](../CONTRIBUTING.md)。

**MVP 有意迁移：** 根 `ipab build` 已改为通用 `ipab.build.yaml` 配方组装；
旧 App 编译／prebuild／源码生成由显式项目工具完成，不再是 CLI build 行为。
新增 swarm/publish/get、共享 Name/Artifact 解析和完整迁移说明见
[MVP 实现与决策](mvp-implementation.md)。下文旧 App 构建章节保留为
`@ipab/cli/devtools` 项目工具的配置背景，不可把旧命令直接当作新 root
build 使用。

共享 Name 引用使用
`ipab://<完整编码的配置 URL 或本机别名>/<path>`，URI 内的 swarm
优先；`ipab:///<path>` 按 `--swarm`、保存的 `swarm.default` 选择。
`exec`、`open`、`get` 均支持此格式，也接受准确 CID；本机内容别名已移除。
空 Name 是保留的根引用：`ipab:///` 使用所选 Swarm，
`ipab://ALIAS/` 或编码配置 URL 的根 URI 显式选择域。它恒定解析为同一已验证
HEAD 快照的准确 root State CID，不是 publication CID，也不在 Names 表中。
不能 publish 覆盖或删除这条根绑定；非空 Name 仍禁止空路径段和尾斜杠。
`ipab open ipab:///` 通过该 State 的准确类型查找同域 Registry；
`ipab get ipab:///` 导出快照，`ipab pin ipab:///` 跟随根 State，
相关 HEAD 同步后才更新保留版本，`unpin` 只释放本机订阅，不修改根绑定。
缓存 TTL、`--refresh`、授权和内容缺失时的惰性获取规则与普通 Name 相同；
旧 v2/v3/v4 的非 Bundle State 不会因此自动转成可打开的 Bundle。
旧 `name:<path>` 已移除；`IPAB_SWARM`
被完全忽略，不参与选择，也不会因其存在而报错。
选择 Swarm 请使用 `--swarm` 或 `ipab swarm use`。`ipab search`
的普通输出优先使用本机别名，
无别名时使用配置 URL；跨设备分享请复制 `ipab --json search` 中的 `reference`。
手写时须对整个配置 URL 做百分号编码，不能写成 `ipab://https://…`；
Name 中的空格、`#` 等按路径段编码，段间保留 `/`，不能用
`%2F`，不支持 query／fragment。
本机别名区分大小写，可用 `ipab swarm list` 核对；旧 Swarm CID 不能替代配置 URL。

`ipab search QUERY` 默认仅检索当前 Swarm（显式 `--swarm` 优先，否则使用保存的
`swarm.default`）；未选择时明确报错。`--all` 显式检索所有已登记 Swarm，
不能与 `--swarm` 或 `--current` 同用。`--current` 保留为默认范围的显式写法。
对于 **v7 UnixFS Swarm**，支持 `--prefix PATH`、`--kind all|bundle|dir|file`、
`--schema CID`、`--limit N`（1..100，默认 20）与 `--offset N`（默认 0），
按路径及 Bundle 的 `title`/`description` 匹配：活跃 Pivot 且本地索引就绪时直接
查询本地增量 SQLite 索引，否则通过统一 Pivot Kubo P2P stream
`/x/ipab-pivot/1.0.0`（`GET /v1/search`）向健康 Pivot 节点查询并自动故障切换；
无可用 Pivot 时显式报错，
不静默回退到局部遍历。对于旧 **v2–v6 Swarm**，仍沿用本地投影仅匹配共享名称。
有效缓存不联网；过期或 `--refresh` 刷新只读取必要公开配置与 HEAD，缺失内容才触发
私网接入，包括 Name pin 同步所需的缺失内容。

`ipab --swarm work swarm replicate [--pivot MEMBER]`
为冷启动／灾备提供显式复制兜底：
任意完整持有当前 HEAD 的已批准成员可主动拨通 Pivot，无需公布本机地址或成为
Pivot。命令先查询就绪状态，再向未就绪 Pivot 发成员签名的 replicate 请求；
目标验证当前 HEAD、递归 Pin、Store 保留及索引完成后才确认；确认一个即停止。
`--pivot` 按准确成员名、公钥或 PeerID 指定单个目标，不要求其他 Pivot 可达。
不改写 HEAD，
不绕过 Receipt。daemon 周期自动执行同样的点灯逻辑。
进度与错误写 stderr；`--json` 输出 `{headCid, results}`，至少一个 Pivot
确认当前 HEAD 就绪才返回成功。对端须升级到支持新端点的版本并重启 daemon。
`swarm status`
独立展示连接与复制 READINESS（ready/not-ready/unreachable/unknown），
只使用 daemon 观测，不因检查而拨号。详见[复制机制](swarm-networking.md#cold-start-and-disaster-recovery)。

IPAB 以普通 Node 子进程执行 App Bundle，保留应用的 argv 与 stdin/stdout/stderr，
通过独立 IPC 提供 IPFS 文件流及可写输出 Space。**它不是沙箱**：应用拥有
当前用户的 Node、文件系统、网络和环境权限；只执行你信任的应用。
根 workspace 保持 private；五个 npm 包均已发布 `0.1.0-rc.1`。
Bundle、Builder、CLI 已发布 `0.1.0-rc.3`，Web App 保持 rc.1；本轮包括自动
Swarm 接入与节点管理，Store 继续复用 rc.2。

## 使用

`ipab doctor` 固定只读检查全部本机状态／配置、受管 Kubo、HOME 身份、本机
Swarm 登记与兼容更新，不创建目录、锁、数据库、身份或缓存，不启动节点。
`ipab doctor --fix` 在检查后仅为实际安全动作询问确认；非交互修复需
`--fix --yes`，单独 `--yes` 是参数错误。已有健康组件复用，不覆盖坏安装或身份，
不采用 PATH 中的 IPFS，也不接触现有 daemon、迁移 repo 或更改远端授权。
兼容范围 `^0.43.2` 只选择有可信官方平台归档与 SHA-256 的最新非草稿稳定版本；
正常按需安装也使用该选择；已有安装不会仅为了选择安装目标查询或升级。
SemVer build metadata 不影响版本先后，不能仅因 build metadata 不同而升级。
元数据不可达明确报告更新未检查，不盲目安装。有效官方归档自动缓存于
`STATE_DIR/kubo-cache/`，按版本与平台区分；无缓存才下载，异常缓存报错。
不再提供 `--kubo-archive`、范围 flag 或配置，旧 `setup` 返回 2 并指引 doctor。
`--json` stdout 是单个稳定 `{ready,checks,repairs}`
对象；进度、提示与错误仅 stderr。
检查状态为
`ok/missing/invalid/blocked/not-checked/update-available/warning`，每项包含
`id,capability,required,status,message,repairable,guidance`；修复包含
`id,action,status`
（`completed/failed/skipped`）。缺少可选 Swarm 不单独导致失败；基础缺失、
已有配置异常、修复失败或拒绝所需修复退出 1，参数错误退出 2，取消为 130／143。
已有受保护 receipt 的本机 hash 比较不等于官方来源证明：基线需匹配随包批准摘要的
已有归档，新版还需官方元数据确认摘要。检查只把已有验证归档的程序字节读到内存比较，
不下载或解包到文件系统。来源未确认时明确报告 `not-checked`
检查不下载任何归档。`--fix`
可明确授权下载／缓存**同版本**官方归档来比较已有程序，
不是重装：提示包含具体版本与“不重装／不停止节点”，一致则复用，不一致则报错、
绝不覆盖。基线随包批准摘要与固定官方 URL 可提供同版本验证证据，不据此声称最新；
新版必须另有可信官方同版本元数据。验证后复查，再执行已授权的依赖身份修复或兼容升级。
运行中的节点不阻止只缓存／比较的验证，但仍阻止程序切换。未授权或验证失败时仍阻止依赖修复；
有其他修复成功也不会掩盖该阻塞。
SQLite 检查将数据库和 WAL 复制到受保护的独立临时目录，确认两次读取一致后，
在副本上读取已提交数据；不会修改原数据库、checkpoint 原 WAL 或创建原 SHM，
检查后清理副本。WAL 存在不代表有进程占用，也不会单凭存在就阻塞。
复制期间持续变化、每文件超过 256 MiB 诊断预算或非空 rollback journal 时明确
报告无法取得安全快照；保留 sidecar，不要删除日志。
中断后可重试修复；只回收安装日志所指的自有暂存目录，详见
[设备准备](onboarding.md#device-journey)。

```sh
pnpm build
node apps/cli/dist/main.js --help
```

以下示例的 `ipab` 指构建后的 `apps/cli/dist/main.js`（也可用 Node 直接运行）。
CID 占位符应替换为真实的 CID：

```sh
ipab pin <app-cid>
ipab exec <app-cid> --cid <content-cid>
ipab register set <schema-cid> <app-cid> --swarm work
ipab open <content-cid> --swarm work
ipab --json history list --status succeeded
ipab history remove --status failed --until 2026-11-01T00:00:00Z --yes
```

### 自托管 Hub 与 Owner 远程管理

自托管 Hub 服务端已拆分为独立包 `@ipab/hub`（可执行命令 `ipab-hub`），与
`@ipab/cli`（`ipab`）的职责分界如下：

- **独立服务端（`@ipab/hub`）**：
  - `ipab-hub init [--dir DIR] [--name NAME] [--json]`：初始化新 Hub 数据目录（默认
    `~/.ipab/hub`）。
  - `ipab-hub serve [--dir DIR] [--listen HOST:PORT] [--trust-proxy] [--join-code CODE | --no-join-requests] [--json]`：启动纯无头 HTTP
    API 服务（默认 `127.0.0.1:8787`，永不挂载 Web
    UI，运行期绝不读取 Owner 私钥）。
- **Owner 远程管理（保留在 `@ipab/cli`）**：
  - `ipab hub request list|review`、`ipab hub member list|add|remove`、`ipab hub authority update`、`ipab hub ui [HUB_URL]`。
  - 原 `ipab hub init` 与 `ipab hub serve` 已从 `@ipab/cli`
    移除，执行时返回退出码 `2` 并提示迁移至 `ipab-hub init` / `ipab-hub serve`。

完整部署、HTTPS 接入（Cloudflare Tunnel / Tailscale / Caddy /
Nginx）与环境变量说明见 [自托管 Hub 指南](self-hosted-hub.md)。

### 模板管理

```sh
ipab --swarm work templates list --no-refresh
ipab --swarm work --json templates show node --refresh
ipab --swarm work templates set team/node ./explicit-template-directory
ipab --swarm work templates set team/node ./template.car --expect OLD_TARGET_CID
ipab --swarm work templates remove team/node --expect OLD_TARGET_CID
```

裸 `templates` 显示帮助。只操作一个 Swarm／一个模板；`list` 返回该 Swarm Meta 的
`templatePath` 下的模板。全局 `--swarm`（不可重复）与 `--json`
必须在命令前；省略 Swarm 时只用保存的默认值，无选择则报错，不回退其他 Swarm
或 builtin。`list`／`show` 的 `--refresh`／`--no-refresh` 放在命令后，
沿用 HEAD TTL、缺失 Name 刷新一次与缺块时的懒接入规则。

`show`
普通输出按位置、创建示例、参数、输出文件树和版本分节；示例保留选定 Swarm，
使用显式 IPAB URI，避免同名本机路径或 CAR 覆盖模板选择，
包含无默认值的必填参数，并按 PowerShell／POSIX shell 转义。文件树仅预览
`project/` 的真实输出路径，去掉文件的 `.liquid` 后缀，不渲染文件、不执行 hooks。
预览最多 64 项、深度 8、路径文字 16 KiB、512 次源读取与 2 MiB 源字节；
超限明确标记截断，真实源错误和路径碰撞仍报错。JSON 形状与技术字段不变，
不会为 JSON 或其他管理命令额外遍历文件树。

`templates render TEMPLATE NAME [DIR]` 要求显式 TEMPLATE 在前，无默认 node。
目录／CAR／可用准确 CID 可离线且无需选定 Swarm；共享选择器和 URI 沿用域解析规则。
`--description TEXT` 设置 description，重复 `--param KEY=VALUE` 设置其他参数，
重复设置同一参数报错。`get` 导出整个原始 Bundle；`render` 校验参数与默认值，
只渲染 `project/` 到新建／空目录，不覆盖已有文件、不安装依赖、不运行 hooks。
旧根 `init` 与 `--template` 已移除；render JSON 保持原 `project-init` 返回形状。

`NAME` 是安全相对模板名，可嵌套；拼接 Meta 实际路径后仍须符合完整 Name
的 256 字符限制。`set` 仅接受准确 Template Bundle CID、自足单根 CAR、
或显式 `.bundle.yaml` 目录，校验准确模板类型与参数声明语义，不接受 URI、
不执行构建／hooks／安装。正常发布生成 Artifact；覆盖必须提供准确旧
Name target CID，而非解包后的 Template CID。`remove` 必须带 `--expect`，
缺失时报错，仅移除 Name，不 unpin、不 GC、不删内容／历史。
Meta 与 Names 从同一验证快照读取，写入时按实际变更快照解析 Meta，
并发路径变更明确冲突。

JSON `list` 为 `{items:[...]}`；`show`／`set` 返回模板项，包含 `selector`、
完整 `name`、稳定 `reference`、`swarm`、`metaCid`、`templatePath`、
`targetCid`、`templateCid`、`typeCid`、`title`、`description`、
`definition` 与 `parameters`。`remove` 为 `{removed:{...}}`，
携带已移除 Name 的位置与 target 标识。完整契约见
[Swarm Meta](swarm-meta.md#managing-templates)。

### 获取 Bundle 与命令组合

`swarm list` 用 `*` 标记本次有效 Swarm，默认不重复显示保存值和有效值。
仅当 `--swarm` 覆盖保存的默认值时，补充本次选择与保存默认的区别；
JSON 仍包含 `savedCurrent`、`effectiveCurrent` 和 `source`。
Scope 与 Variable ID 各为 16 个小写 hex 字符（各 64 bit），旧长 ID URL 不兼容。

`swarm request` 报别名冲突时，先核对错误中的现有配置 URL。要保留两个 Swarm，
请换一个 `--alias` 重试。只在确认要替换本机登记时执行
`ipab swarm remove <alias>`
再重试；这会清除与之匹配的默认选择，不删除证书、内容或远端成员资格。

`ipab get REF` 验证并解包 Bundle，不执行入口或附带脚本。省略 `--output`
时，每次在系统临时目录中创建一个独立导出目录，不再默认写入当前目录下的 CID
文件夹。需要固定位置时显式指定 `--output DIRECTORY`，目标仍须为新目录或空目录。

普通 stdout 只输出导出目录的绝对路径，指定 `--output` 时也相同；提示和错误写入
stderr。失败退出非零，不输出成功路径。使用 `ipab --json get REF` 获取完整
`cid`、`targetCid` 和 `directory` 信息，其中 `targetCid` 保留原始编辑基线。
普通输出不再包含 `CID:`、`Target CID:` 或 `Directory:` 标签。

临时导出成功后不会在进程退出时删除，也不会被 IPAB 自动清理；调用方使用完毕后
负责清理自己的导出目录。系统可能清理临时文件，因此需持久保留时使用 `--output`
或复制到持久目录，不要建立依赖临时导出目录的符号链接。

例如，在 Bash 中获取标准 Skill Bundle 后交给 Skills CLI 安装：

```bash
folder=$(ipab get <skill-bundle-cid>) &&
  npx skills add "$folder" --global --agent github-copilot --copy
```

赋值命令保留 `ipab get` 的退出码，`&&` 在获取失败时阻止安装；引号保留路径中的
空格。不能用未检查状态的反引号或 `npx skills add "$(ipab get ...)"` 代替。
`--copy` 避免安装结果依赖临时目录。Bundle 必须包含 Skills CLI 可发现的标准
`SKILL.md`；`get` 不改写任意入口文件名，也不负责安装或信任 Skill。

Swarm 内的普通 Skill／模板通过共享 Name 导出；准确 CID 已在本机缓存时可离线获取，
不再提供运行时 builtin Skill／模板来源：

```sh
ipab get ipab://work/ipab/skills/global/ipab
ipab get ipab://work/ipab/templates/node --output node-template
```

### 本机命令与上游 Gateway

CLI 包名为 `@ipab/cli`，命令为 `ipab`；当前已发布 `0.1.0-rc.3`。
在仓库根目录构建并将本地包链接到全局（支持 macOS、Linux 和 Windows）：

```sh
pnpm link-cli
ipab --version
```

`link-cli` 先构建全部 workspace 依赖，成功后使用当前项目的 pnpm entry
执行本地全局链接，不发布 npm 包，也不切换 pnpm 版本。
链接后修改源码需重新 `pnpm build`，无需重新发布或安装包。
macOS／Linux 构建成功后自动为 CLI 入口添加执行权限，已有链接同样生效，
无需手动 `chmod`。
全局 bin 目录需在 PATH 中；未配置时先运行 `pnpm setup` 并重启终端。

可将局域网 Kubo 的 HTTP Gateway 或其他兼容 Gateway 配置为上游：

```powershell
ipab config set store.gateway http://127.0.0.1:8080
ipab config get store.gateway
```

这是只读 Gateway，不是 Kubo RPC API。IPAB 始终使用本地 Store；本地缺块才
从上游获取，校验后原子落盘。输出、pin、统计与 GC 不访问上游管理接口，
不上传 block、不启动 daemon。pin 完整获取 DAG 后可离线使用；
未 pin 的缓存经本地 GC 删除后，重新获取仍需要可用上游。
Open 固定将内容 CID 作为唯一参数。旧关联 argv／`-- TEMPLATE...` 明确报错；
需要其他参数时使用 `ipab exec APP_CID ARGS`，不能静默丢弃旧模板。

- 全局 `--state-dir PATH`、`--store-gateway URL`、`--json` 必须在子命令之前。
  `--json` 适用于管理／开发命令的结果元数据，不能包装 exec/open 的应用 stdout。
- 多列列表（包括 `swarm list`、`search`、pin、关联、模板、Skills、成员和配置）
  的普通输出按终端显示宽度对齐，支持中文和 emoji，保留完整 URL／CID。
  `swarm list` 保留当前项的 `*`，`search` 保留每项的获取命令；
  自动化请使用 `--json`，其结果结构不受对齐影响。
- `exec APP` 后的所有参数原样传入，包括 `--help`、`--json` 和 `--`。
  `APP` 接受 App CID、Swarm IPAB URI、本地 App `.car` 文件或已组装的 App
  Bundle 目录（不自动编译源码、不自动 pin、不修改源目录）。
  `exec --help` 是宿主帮助；`exec APP --help` 是应用参数。
  可用 `exec --log APP [APP_ARGS...]` 或 `open --log CONTENT` 按次记录
  stdout／stderr；exec 的宿主 `--log` 必须在 APP 之前。
- `open CONTENT`
  接受 Bundle CID、既有 builtin 引用、Swarm IPAB URI，或本地 Content Bundle
  目录／`.car`
  文件（`ipab open .`、`ipab open .\dist\bundle.car`、加引号的相对／绝对路径）。本地目录必须包含有效的
  `.bundle.yaml`、类型定义和入口，沿用 `.bundle-ignore` 与 Bundle 编码器校验，
  将不可变快照导入本地 Store 后再打开；纯 Schema
  CAR、普通文件、无效目录或缺失路径明确报错，
  不猜测类型或回退解析。不会编译、在源目录生成 CAR、发布、自动 pin 或回写源目录。
  临时保留保护导入与执行，结束后按既有执行／历史规则释放。
  `--raw` 不改变本地快照；刷新选项仍作用于 Swarm 注册表查询。
  校验存储完整性、路径、纯类型定义和入口数据，从 `.bundle.yaml` 引用的类型文件
  计算准确类型 CID，使用保存的
  Meta.registryPath 下准确 Schema CID → App CID 的 Names 映射。
  没有 `--app` 或临时模板覆盖，也不自动选择应用。
  只查询所选 Swarm 注册表，不查询本机 User 关联。
  目标 URI 的 Swarm 优先于 `--swarm` 和保存的默认 Swarm；本地目录及裸 CID 使用
  后两者，没有所选 Swarm 时明确报错，需传入 `--swarm URL_OR_ALIAS` 或执行
  `ipab swarm use URL_OR_ALIAS`；直接选择 App 使用 `exec`。
  关联无法获取、不兼容或运行失败都明确报错，不会改用其他 App。注册表缺项时，有效缓存会刷新 HEAD 一次；
  不跨其他 Swarm 搜索或猜测 App。
  启动子进程前还要求所选 App 的 supportedSchemas CAR roots 包含输入的准确
  类型 CID；省略声明意味着不支持任何 open 类型，不是通配符。关联本身不证明支持。
  不匹配须重建 App 并显式更新 pin/register，或使用普通 `exec`；不会成功回退。
  Open 固定仅传一个内容 CID 参数，不接受自定义关联 argv。
  其他资源与子 Bundle 不接受宿主的业务校验，
  引用格式、依赖读取与验证由 App 自行处理。
- `register set` 的 Schema 必须是 CIDv1/DAG-CBOR/SHA-256 block CID；
  也接受离线内置类型 alias
  `builtin:node-app.v1`，set/remove 都解析并保存准确 CID。
  不接受 UnixFS 目录 CID 或旧 builtin 注册键；builtin 不是 App 执行目标。
  `APP` 接受 App CID、Swarm IPAB URI，或本地 App `.car` 文件／已组装的 App
  Bundle 目录；本地输入仅快照导入一次并由临时保留保护，在校验为合法 App Bundle
  后发布到所选 Swarm 注册表，不编译、不自动 pin、不修改源目录。
- `register list/set/remove` 仅操作 Swarm 注册表；省略显式 `--swarm` 时使用
  保存的 `swarm.default`。无选择则明确报错，需传入 `--swarm` 或执行
  `ipab swarm use`。
  显式 `--swarm URL_OR_ALIAS` 操作该 Swarm
  注册表，可放在命令前或叶子参数中。
  `register list` 只查询当前或单个指定 Swarm，重复 `--swarm` 即报错，
  不查询其他已登记 Swarm；普通输出显示本机别名、配置 URL、关联数量和
  类型 CID／App CID 表，空列表提供登记指引，不再显示 ARGV 列。
  `set/remove` 仍可重复指定多个 Swarm（相同配置 URL 去重）。
  Swarm ID 使用当前稳定配置 URL，不接受旧 descriptor CID。
  共享 set 的 App 还接受 IPAB URI；`ipab:///apps/reader` 在每个目标 Swarm
  独立解析并保存准确 App CID，不保存设备别名或动态 Name 引用。
  共享 set/remove 需要 HEAD 写权限；不验证 App 声明，Open 执行前仍严格校验。
  多个 Swarm 逐个执行，没有跨 Swarm 原子事务，失败返回非零并在 stderr
  报告失败目标和已完成目标。
  共享 JSON 使用 `{swarms:[{configUrl,items}]}`（list）、
  `{swarms:[{configUrl,association}]}`（set）、
  `{swarms:[{configUrl,removed}]}`（remove）；默认 Swarm 也使用此形状，不再提供本机注册表输出。
  例如：

  ```sh
  ipab register set TYPE_CID ipab:///apps/reader --swarm work --swarm team
  ipab --json register list --swarm work
  ipab register remove TYPE_CID --swarm work
  ```

- 旧 User 注册表不再生效。打开状态数据库时将旧 `registrations` 表原样改名为
  `legacy_user_registrations`（`schema_cid`／`value` 列保持不变），不自动上传、
  删除条目或解除内容保留。存在条目时，`register`／`open`
  在 stderr 提示归档位置，
  stdout 的 JSON 不受影响。停止使用该数据库的 CLI 后，通过 SQLite 工具只读查询
  `SELECT schema_cid, value FROM legacy_user_registrations ORDER BY schema_cid;`。
  审查旧 App CID、argv 及共享权限后，显式运行
  `ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS`，
  仅发布需要成为 Swarm 公共消费语义的条目；归档仍保留。若两个表同时存在，
  CLI 拒绝迁移，需备份并手动处理表名冲突，不会合并或覆盖用户数据。

- Swarm Names 是唯一可修改命名权威；模板是 Swarm 普通 Bundle，
  不再有本机短名或 builtin 模板 pin。
  `register list/set/remove` 保存解析后的准确 CID。改变已有关联需要
  `--replace`；
  相同值幂等成功。pin 的释放不影响关联或历史保存的准确 CID。
- 根及分组无参数显示帮助；所有节点支持 `-h/--help`。缺少叶子参数退出 2，
  不交互补参。管理操作成功 0、操作失败 1、语法失败 2；应用非零退出码保留。
- 帮助按命令分层：根及分组只提供导航，不展示示例；叶子命令只展示自身的参数、
  选项、示例和必要提醒。全局选项见 `ipab --help`，操作细节见
  `ipab COMMAND --help`（分组命令继续指定子命令）。

### 本地 Store 空间与 GC

```sh
ipab store usage
ipab --json store usage
ipab store gc
ipab --json store gc
```

人类可读输出使用十进制 KB／MB／GB 等单位（1 KB = 1,000 bytes），最多两位小数，
括号显示带千位逗号的精确 bytes；小于 1 KB 时直接显示 bytes。
GC 回收空间沿用相同格式，`--json` 保持数值型精确字节数。

`store usage` 返回 `{cachedBytes, pinnedBytes}`：前者为当前 Store 内所有
canonical CID block 文件的字节数，后者为所有持久递归 pin（含其他参与者的
pin）的完整 DAG block 字节并集。直接、间接子节点和跨根共享节点均按
CIDv1 去重；不计算 SQLite 元数据、暂存文件或文件系统分配开销。
内置 pin 内容在安装包内，只有实际进入当前 Store 并建立保留责任才计入。

`store gc` 返回 `{removedBlocks, reclaimedBytes}`，显式对整个当前本地
Store 做 mark-and-sweep，不仅清理当前 CLI 的内容。它不解除 pin、不删除历史，
保留全部参与者的 owner 引用、未完成保留操作和活跃导入的暂存 block。
完整验证所有受保护 DAG 后才开始删除；缺块、损坏、预算超限和协调失败均报错，
不通过 gateway 补块，也不以进程内缓存冒充磁盘数据。
中途取消或删除失败可能已有部分回收，失败不会返回成功结果，可再次执行。
不触碰未知文件或其他进程的临时文件，不自动触发清理。

与 Kubo 对齐的是仓库级递归 pin／显式 GC 行为，而非 `repo/stat` 的
RepoSize 统计口径。配置 Gateway 不改变本地统计／GC，不查询或回收上游仓库。
共享同一本地 dataDir 的参与者必须使用同一持久
coordinationDir；不同 registry 或不参与协调的外部写入者不受此锁保护。
未 pin／retain 的普通读写不获得 GC 保留责任；并发写入不承诺事务式统计快照，
GC 仅处理本轮开始时已枚举的 block。

### pin 与共享名称

Swarm Names 是唯一可修改的用户内容命名权威。本机没有内容别名：
`pin add/delete/rename` 和按本机短名执行／查询均已移除。

```sh
ipab pin APP_CID
ipab exec APP_CID
ipab pin ipab://work/apps/reader
ipab pin list
ipab pin show ipab://work/apps/reader
ipab unpin ipab://work/apps/reader
ipab unpin APP_CID
ipab pin show ipab://work/ipab/skills/global/ipab
```

`pin REF` 获取、校验完整 Bundle 并建立本机持久保留，不执行 App。
准确 CID 优先本机读取；只有真正缺块时才按所选 Swarm 接入私网源重试，
内容已在本机时不会因设置了 Swarm 就启动节点。损坏／校验失败不触发该回退。
准确 CID 固定保留该不可变版本；Artifact 的字符串 value 与 App source 也会保留，
但不会因为 previous 字符串而任意保留全部历史。
共享 `ipab://SWARM/NAME` 保存在 `content_pins`
中，存的是规范配置 URL 和准确 Name，
而非本机 Swarm 别名。URI authority 优先，否则按 `--swarm`／保存默认选择。
更换／移除本机 Swarm 别名不会改变已有订阅的身份。

订阅在相关 Swarm 的正常 HEAD 读取／同步时刷新，包括已有 daemon 的定时 HEAD
刷新；不为每个订阅单独启动监视进程。
HEAD 缓存 TTL 和 `--refresh` 规则不变；即使复用缓存，也比较保存的准确 target
CID。
仅当新内容下载、完整校验、retain 与 confirm 都成功后，才减少该订阅旧版本的
保留责任。失败返回非零，保存 `stale` 和错误，仍保护最后成功版本；
Name 被删除时保存 `missing`，保留最后版本而不自动删除。
订阅只保留当前版本；独立 CID pin、历史、发布历史及其他参与者仍各有责任。
过程只同步内容，绝不执行 App。

`unpin REF` 幂等地释放该记录在**原 Store**中保存的实际 roots，不重新解析 Name，
因此未同步的新版本不会被误释放。它不修改共享 Name／注册表／运行历史，不删除
block，不自动 GC，也不解除其他 owner 或私网 Kubo 的可用性 pin。
不存在的有效引用返回成功，无效 CID／URI 明确报错。
`pin list` 和 `pin show REF`
只读本机记录，展示 pending／deleting、current／stale／missing，
及错误与实际 roots。JSON list 返回 `items`、`builtins`、`archived`；旧 `--type`
已移除。

旧 `named_pins` 表原样归档为 `legacy_named_pins`，不再提供活动别名；
identity、历史、原后端、稳定 owner 和恢复 roots 不改、不上传、不丢弃。
list 显示归档名字和准确 CID，并在 stderr 提示迁移。
审查后用 `unpin EXACT_CID`
释放该 CID 的归档 owner（包括旧非 Bundle／pending 记录）。
旧 Kubo RPC owner 不自动转换或释放；保留归档并明确报告，旧 daemon
pin 仍须独立管理。
旧 User 注册表也继续原样保存在 `legacy_user_registrations`。

安装包中的 Skill／模板 CAR 仅是创建 seed，不提供运行时 builtin pin。
`builtin:skill.ipab` 已移除；准确 CID 的普通离线读取不变。

### 发布内容

```sh
ipab --swarm work publish apps/reader app.car
ipab --swarm work publish apps/reader NEXT_APP_CID --expect OLD_APP_CID
ipab --swarm work publish notes/readme ./README.md
ipab --swarm work publish source/project ./project
```

`publish NAME SOURCE` 表达 Artifact 版本意图，NAME 和 SOURCE 都必填；
原始路径绑定是独立的 `fs set`，没有匿名 publish 或额外版本 opt-in。
SOURCE 接受准确 Bundle CID、自足单根 CAR、普通文件或目录。
有 `.bundle.yaml` 的目录按其入口／类型严格构建标准 Bundle，使用
`.bundle-ignore`，
排除默认 dist；无 manifest 的普通项目采用既有 package.json 源码快照默认，
遵循项目
`.gitignore`，不修改原目录。缺少入口／类型、旧 manifest 或符号链接失败。
独立 `.json`、`.yaml`、`.yml`、`.md`、`.txt` 文件使用文件名作为 title／entry，
按后缀设置标准 MIME，类型文件不虚构 Schema；其他类型或隐藏文件入口不猜测，
须提供明确 manifest／类型目录。不会执行编译器、项目 hooks、安装依赖或 App。

发布先建立等价 `pin CONTENT_CID`
的本机保护，再确认私网 Kubo 提供内容，最后提交 HEAD。
普通 stdout 仅返回新 Artifact CID；所有有效 Content Bundle（包括 App／Meta）
均创建 Artifact，JSON 固定为 `{cid:ARTIFACT_CID,contentCid:CONTENT_CID}`，
stderr 明示实际受保护 payload CID 及相应 unpin 命令；两者不可混淆。
`unpin CONTENT_CID` 只解除普通 CID pin owner，不能保证发布内容可被 GC。
默认 Artifact 的 value／previous 是字符串 CID，不是递归 DAG 链接；
发布元数据 owner 不因当前 Artifact 的 value 字符串重复保留当前 payload，
但显式提供的旧 Artifact／payload 历史闭包仍保留。
新 Publication 只包含 `{v:1,state:STATE_CID}`，不再通过 previous 链接旧
Publication；普通发布／模板／Registry 写入无需读取旧发布快照。
已有 previous 的旧 Publication 仍可读取，显式保留旧根仍遵循其原始 DAG。
Artifact 自身的 previous 版本链不变。
occupied Name 必须显式 `--expect EXACT_OLD_CID`（原始 Artifact 或有效 direct
Bundle target，不是解包后的 payload）。仅产生一个新 Artifact，
`previous=EXACT_OLD_CID`；旧 direct Bundle 是原样链尾，不伪造基线／旧时间。
相同 payload 仍迭代。raw／非 Bundle 旧目标不可纳入版本历史，使用 FS 管理。
一次请求的候选及 timestamp 在最多八次 HEAD CAS 重试中固定；
响应未知时返回 HEAD_UNCONFIRMED，须 stat/get --raw 观察，不能凭相同 payload
冒认成功。
`--snapshot`（CLI 任意发布参数位置或 API 字段）一律早期 INVALID_ARGUMENT／
退出 2，指引 `ipab fs set NAME --source SOURCE [--expect OLD_CID]`。
FS 的 same-target no-op 不等同于旧 snapshot 的 initial-only。
App／Meta 新 Publish 有意改变 target，stderr 给出上述 direct 迁移命令；
已有数据、协议和根配置不改。旧 v2–v4 direct Meta 消费不能用 Artifact 维护，
须显式新建 v7 Swarm 并审查后逐路径转移。Template set 仍版本化，Registry／
Type Skill set 仍直接绑定。当前 payload 仅由普通 pin 保护，previous 的准确
历史闭包通过独立 owner 保留，local 同样经 GC／重开保持。旧 owners 不自动释放。
同名冲突返回 exit
3，不自动选择替换基线。发布成功后相关 Name 订阅同步；同步失败会报告非零和 stale，
即使 HEAD 已经提交，也不能把订阅失败误报成 HEAD 未提交。

### Swarm UnixFS 路径操作（`ipab fs`）

自 State v7 起，Swarm HEAD 直接指向 UnixFS 根目录（`dag-pb`）。`ipab fs`
提供面向路径的基础树操作，均支持全局 `--swarm`（默认当前 Swarm）与 `--json`：

```sh
ipab fs ls [TARGET] [--all] [--recursive] [--refresh | --no-refresh]
ipab fs stat TARGET [--refresh | --no-refresh]
ipab fs cat TARGET [--offset N] [--limit N] [--raw] [--refresh | --no-refresh]
ipab fs set PATH CID [--expect OLD_CID | --replace]
ipab fs set PATH --source SOURCE [--expect OLD_CID | --replace]
ipab fs rm PATH [--expect OLD_CID]
```

- **`fs ls` / `fs stat` / `fs cat` 统一寻址**：`TARGET` 支持 Swarm 路径、
  `ipab://<swarm>/<path>` URI 以及不可变内容直读 `ipfs://<CID>[/<subpath>]`
  （直接按 CID 读取须带 `ipfs://` 前缀，不接受裸 CID）。当 `ipab://` URI 与全局
  `--swarm` 指向不同 Swarm 时直接报参数冲突（退出码 `2`）。
- **`fs ls [TARGET]`**：列举目录直接子项（默认不拉取子块，`kind` 为
  `"unknown"`）；
  根目录默认隐藏受保护的 v7 根元数据文件，传 `--all` 时显示并标注
  `protected: true`；传 `--recursive` 按有界深度／节点数递归遍历（不因
  `.bundle.yaml` 折叠目录），截断或跳过不可达子树时在 `stderr` 提示而不污染
  `stdout`。
- **`fs stat TARGET`**：查看单路径元数据（`CID`、`Kind`、`Size`，目录额外提供
  `Bundle` 与 `Entries`）。
- **`fs cat TARGET`**：将文件或原始 IPLD 块字节流式输出到 `stdout`。支持
  `--offset N`（非负字节偏移，默认 `0`）、`--limit N`（最多读取字节数）与
  `--raw`（允许向终端输出二进制内容，并允许读取 `dag-cbor` 等非 UnixFS 原始
  块）。`fs cat` 不支持 `--json`（退出码 `2`）；当 `stdout` 为 TTY 且内容判定为
  二进制时默认拒绝写入（`BINARY_OUTPUT`，退出码 `1`），需重定向、管道或传
  `--raw`。MCP 侧对应 `fs_cat` 工具（普通文件/原始块）与 `fs_get`（Bundle 结构
  检查）。
- **`fs set PATH CID`**：将本地 `IpfsStore` 中已存在的规范 CID 挂载到路径
  `PATH`（不自动打包本地文件，本地缺块返回
  `CONTENT_NOT_FOUND`）；目标路径已有不同
  CID 且未传 `--expect` 或 `--replace` 时返回退出码 `3`（`EDIT_CONFLICT`）；目标
  CID 与当前一致时幂等返回 `changed: false`（`Unchanged`）。
- **`fs set PATH --source SOURCE`**：显式准备上述有效 Bundle 来源并直接绑定
  内容 CID；与位置 CID 恰好选择一种。来源／Artifact／新路径块在一次 Daemon
  session 内 stage 和确认，durable ownership 接管后才释放临时持有，不是
  CLI import→set。准备好的当前内容有普通 CID pin；裸 CID FS 不额外建立该 pin。
  裸 CID 可为 raw、file、directory、cbor 或 Artifact，永不解包／包装。
  FS JSON 保持
  `swarm,path,cid,previousCid,headCid,previousHeadCid,rootCid, previousRootCid,changed`。`--expect`
  比较原 target，与 `--replace` 互斥；
  缺路径加 expect 冲突，`--yes` 不提供覆盖权限。
- **`fs rm PATH`**：删除路径并自动裁剪空父目录（永不删除根目录 `/`）；传
  `--expect OLD_CID` 时要求当前 CID 匹配，不匹配或缺失均返回退出码 `3`。
- **根元数据保护**：v7 根下的 `.bundle.yaml`、`typeFile`（默认
  `.bundle-type.yaml`）与 `entryFile`（默认
  `swarm-root.json`）及其一级前缀禁止通过
  `fs set`/`fs rm` 改写或删除（`PROTECTED_PATH`，退出码 `1`）。
- **旧版 Swarm（v2–v6）边界**：`fs ls` 与 `fs stat` 基于 `snapshot.names`
  提供只读虚拟视图（`virtual: true, readOnly: true, snapshotVersion: "legacy"`）；
  `fs set` 与 `fs rm` 明确报错拒绝（`UNSUPPORTED_SWARM_VERSION`，退出码
  `1`），不执行隐式数据迁移。

## App 开发（上层 Node profile）

Node App 的旧 `ipab.resolvePin` 和对应 IPC 操作已移除；按准确 CID 读取，
共享引用使用现有 `inspectBundle`。Viewer 单参数只接受目录或准确 CID，
不会通过本机别名解析；目录仍优先，CID 内容不自动更新。

`ipab.readBlock(cid, { signal, maxBytes })` 读取准确 canonical CID 的原始
block，不解析 Bundle、不执行内容或建立 pin。默认和最大返回值均为 65536
字节；调用者可指定更小的正整数上限，超限或取消明确失败。Swarm Explorer
用它校验公开 HEAD 引用的 publication，再通过 `inspectBundle` 读取 State。

`templates render TEMPLATE NAME [DIR]` 通过通用 Template
Bundle 创建任意项目或内容，必须显式选择模板；
项目 `pnpm run build` 负责编译和打包；通用 `ipab build` 本身不编译。
使用已安装的 `ipab`：

```powershell
ipab templates render node hello
Set-Location .\hello
pnpm install
pnpm run build
ipab exec <app-cid>
# 修改后重新构建已有产物：
pnpm run build
# 只生成 CAR，不写 Store：
pnpm run build --no-import
# 已有 CAR 也可单独导入（不 pin）：
ipab bundle import .\dist\app.car
```

`templates render node NAME [DIR]` 创建普通 private TypeScript npm
package；所有 Template
Bundle 均使用自身声明的参数规则，不再有内置模板专用的 npm 包名校验。
生成需要安装的 Node／Web App 项目时，应自行选择合法 npm 包名。
省略 DIR 时创建 NAME 目录。目标必须不存在或为空，没有覆盖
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

`templates render TEMPLATE NAME [DIR] [--description TEXT] [--param KEY=VALUE]...`
选择数据模板，
不选择或执行 App：

```powershell
ipab templates render node hello
ipab templates render web-app my-web-app --param webAppDependency=0.1.0-rc.2
ipab templates render .\my-template custom-app
ipab templates render .\template.car custom-app --description "My project"
ipab templates render ipab://work/templates/custom custom-app --param enabled=true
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
离线类型快捷名为 `builtin:project-template.v1`，不是可执行 App／模板内容选择器。
创建模板时复制完整模板类型定义，自行编写 `template.yaml` 与 `project/` 数据树。
类型定义不包含默认入口，不能从 Schema 自动生成项目：

```powershell
# 以仓库 Node 模板为起点；安装后的 CLI 不依赖这些源码目录：
Copy-Item -Recurse .\templates\node .\my-template
# 修改 template.yaml 和 project 下的模板文件，再构建／导入（不执行模板）：
ipab bundle build .\my-template --no-import
ipab templates render .\my-template\dist\bundle.car demo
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

`name` 必须是 required string，由 `templates render TEMPLATE NAME`
的 NAME 提供且不能用 `--param name=...`
覆盖；`description` 必须声明 string 和空字符串默认值。可额外声明最多 64 个参数，
类型仅 `string`／`number`／`boolean`／`json`，允许 `required` 和 `default`；
未知、重复、缺少必填参数或错误类型均失败。字符串值原样接受，其他类型必须是合法
JSON（number 必须有限）；不接受函数、特殊原型键或深度超过 32 的 JSON。
参数输入总计最多 64 KiB；可选且无默认值的参数为 null。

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
Web App 模板的所有来源均须显式提供 `webAppDependency`，例如已发布
`0.1.0-rc.0` 或本地开发时的 `file:...`，不隐式引用 CLI 所安装版本。

```powershell
ipab templates render web-app dashboard `
  --param 'webAppDependency=file:D:/Code/ipab/packages/web-app-sdk'
ipab bundle build .\templates\web-app --no-import
ipab templates render .\templates\web-app\dist\bundle.car dashboard `
  --param 'webAppDependency=file:D:/Code/ipab/packages/web-app-sdk'
```

模板 CAR 只包含模板数据和项目文件，不包含构建后的 Web App、框架依赖或自己的
`dist/` 输出。使用本地框架时先构建框架，再在生成项目内显式安装依赖。

无 `.bundle.yaml` 的显式本地目录仍支持独立 `ipab-template.json` v1 文件映射：
`files: [{source, target, render?}]`，`render: true` 使用 `{{name}}` 替换，
其他文件保留原始字节。它不解析 Bundle profile，不接受 `--param`，不执行脚本。
输出须包含 package.json/ipab.json，路径／大小写碰撞、符号链接与既有字节预算仍检查。
只要 `.bundle.yaml`
存在，就严格使用拆分 Bundle 协议；旧／非法 manifest 或缺失类型文件
不能降级到映射。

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
    "build": "node scripts/prepare.mjs && node node_modules/@ipab/cli/dist/main.js build dist/prepared-app --output dist/app.car --replace",
    "ipab-prebuild": "node scripts/ipab-prebuild.mjs"
  }
}
```

流程为项目 `pnpm run build` → 准备工具执行严格类型检查及指定的 `ipab-prebuild` →
`ipab build` 校验与组装 → 按选项导入 Store。
直接 `ipab build` 不执行项目脚本。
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
`@ipab/cli@0.1.0-rc.5` 开发依赖，安装后无需手动 approve 或链接 CLI 即可构建。

```powershell
ipab templates render web-app my-web-app --param webAppDependency=0.1.0-rc.2
Set-Location .\my-web-app
npm install
npm run build -- --no-import
ipab bundle import .\dist\app.car
ipab exec <返回的App CID>
# 只打印 URL，不自动打开浏览器：
ipab exec <返回的App CID> --no-open
```

运行后默认用系统浏览器打开本机 URL，也始终向 stderr 报告该 URL。
`--no-open` 关闭框架的自动打开行为，适用于 SSH／无桌面环境；
打开失败明确报告并保留服务，可手动访问 URL。
前端 Vite 产物与 Node 后端在同一 App Bundle，
运行不需要 Vite dev server 或 node_modules。前端与后端分开构建、通过框架通信；
IPAB 仍只执行 Node 入口，不新增 Browser profile。框架不解释 Viewer／Task 业务。
框架 API、请求校验及页面生命周期见
[Web App SDK](../packages/web-app-sdk/README.md)。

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
项目脚本执行准备和打包；通用 `ipab build` 不执行准备脚本。

```powershell
pnpm run build
ipab publish apps/hello .\dist\app.car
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
只导入或发布 App CAR 就包含源码 DAG；即使离线，也可 `ipab get <源码CID>`。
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

离线 alias `builtin:node-app.v1` 对应完整定义和 canonical DAG-CBOR CID：
`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`。
alias 可用于 bundle inspect 与 register set/remove；状态只保存 CID。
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
ipab --json bundle inspect .\my-note\dist\bundle.car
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
  `ipab templates render TEMPLATE NAME [DIR]`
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

- `skills list` 同时展示 Global Skills（共享 Name、准确 payload CID、frontmatter
  安装名和本机状态）与 Type Skills（`TYPE CID` → `SKILL NAME` / `SKILL CID`）；
  全局 `--json` 返回结构化信息（含 `typeSkills` 与 `description`）。
- `skills show SCHEMA_OR_CONTENT` 按类型 CID、内容 Bundle CID、Swarm URI 或本地
  `.car`/目录查询关联的 Type Skill；未关联退出码 `1`（`SKILL_NOT_FOUND`）。
- `skills set SKILL [--global] [--type SCHEMA]... [--replace]` 与
  `skills remove [--global NAME] [--type SCHEMA]...` 在单次 HEAD
  CAS 中原子写入/移除
  全局与类型 Skill 关联（不触发 `skills@1.9.1` 门禁）。
- `skills sync [NAMES...]` 仅扫描 `<skillPath>/global/*`：无 Name 同步所有发现的
  Global Skills；指定 `ipab code-review` 等 frontmatter 安装名或完整共享 Name
  （`ipab/skills/global/ipab`）时，从同一已验证快照选择子集；重复身份错误，缺失选择器按普通名称缓存规则刷新一次。
  重复 `--agent AGENT`
  选择目标；省略时仅安装到 universal（`~/.agents/skills`），
  不自动按检测结果扩展。doctor 的随包引导安装则显式选择检测到的全局 Agents，
  不启用覆盖。一次只操作 `--swarm` 或保存默认值选出的一个 Swarm，
  无默认时错误，无 `--all`。`--refresh`／`--no-refresh` 沿用名称缓存规则。

```sh
ipab --swarm work skills list
ipab --json skills sync --dry-run
ipab skills sync ipab --agent github-copilot --yes
```

Skills 子命令需要 Node >=22.20.0；其他 CLI 命令最低环境不变。
真实安装调用精确固定的
`npx --yes --package skills@1.9.1 skills add LOCAL --global --agent AGENT --skill NAME --copy --yes --json`；
不自行安装、不假设 canonical 目录对所有 Agents 有效。确认前显示源、准确版本、
CID、文件变更与目标目录；`--dry-run` 不调用 npx、不改全局 Skills。
非交互安装需要 `--yes`，仅跳过 IPAB 确认，不隐含覆盖授权。
`skills sync --override-existing` 可显式覆盖选中目录的非托管内容和本地编辑；
跨来源归属、未选目录、预览后的并发修改及 symlink／junction 仍受保护。
来源移除不会自动删除本地安装。
HOME 下受保护 `.ipab/skills` 保存来源配置 URL／Name／CID、文件指纹、
实际路径／Agents 与 pending 恢复信息；部分失败逐项报告并非零，可重试。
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
ipab --json bundle inspect .\examples\agent-skill\dist\bundle.car
ipab bundle build .\examples\agent-skill\.bundle-type.yaml --schema-only --no-import
```

类型 CAR 可以单独共享，但不是生成数据的模板。复制示例或通过通用 Template
Bundle 生成实际 SKILL.md，自行补充指令和可选
`scripts/`、`references/`、`assets/`。
复用类型时保持纯类型定义不变，实例可选择其他安全入口／类型文件路径，只修改实际
`SKILL.md` 的元数据、正文和资源。
当前 Bundle 仍要求完整 `entry`；无入口资源类型尚未引入。

## 前台私网管理 daemon

实际激活 Swarm 私网节点／获取缺失内容时，CLI 按需在后台拉起 IPAB daemon，
每个 state-dir 单例，串行化并发拉起并等待受保护的回环鉴权就绪响应。
启动失败明确报错，日志在状态目录
`swarm-daemon/daemon.log`；父命令退出后继续运行。
不配置系统服务或登录自启；设备重启后要等首次网络操作才能恢复在线。
help／version、doctor、本地操作及 status／members 检查不拉起 daemon。
以下前台命令仍可在没有后台管理器时显式使用；已有管理器持锁时不会启动第二个。
daemon 始终管理当前 state-dir 的全部已登记 Swarm，不接受 `--swarm`。

```sh
ipab config set swarm.pivot true
ipab daemon
```

`swarm.pivot` 默认 false，是本机自声明角色；Owner 不替成员指定 Pivot。
普通节点不自动公开接口地址；只有明确 `pivot:true` 的已批准成员进入
Bootstrap 和 StaticRelays，旧 Profile 地址不隐式升级为 relay。
`swarm profile --address MULTIADDR` 保存自己的手动提示，与当前 Pivot IPv4
快照合并（最多 16 个，手动优先）；快照改变才写 Variables，不写心跳。
修改本机角色后重新运行 daemon／激活成员，使配置生效。

Pivot 是统一骨干角色，同时提供网络接入／路由与持久 Pin 服务。
`ipab --swarm work swarm profile --pivot true` 声明当前成员在选定域的角色，
`--pivot false`
撤销声明但不解除已有 pins；未显式配置全局 swarm.pivot 时沿用该声明。
普通 `swarm approve` 只授予成员 Profile 写证书，不颁发 HEAD 写证书；Owner 通过
`swarm approve REQUEST_FILE --pivot --yes` 或
`swarm pivot grant MEMBER_PUBLIC_KEY --yes` 授予 Pivot 签发 HEAD Receipt 的权限
（撤销需 `swarm exclude` 轮换 epoch）。
普通发布经私网 libp2p（统一协议 `/x/ipab-pivot/1.0.0`，不暴露公网 HTTP 端口，
同时提供 `POST /v1/receipt` 与 v7 `GET /v1/search`）向独立授权 Pivot 请求
`ScopeWriteReceipt`：Pivot 验成员签名（v7 UnixFS 根校验 `configUrl` 并递归
pin 整棵根树，旧 `dag-cbor` publication 同时校验 `writer` 并持久 Pin 完整闭包）
后签发 Receipt；客户端凭 Receipt 直接向 Variable Service 提交
HEAD CAS（Variable Service 保持通用 2 层验证，不感知 Member；`lastWriter` 记录
Pivot 公钥，旧 `dag-cbor` publication 的 `writer` 字段记录实际提交成员）。
90 秒未获 Receipt 失败，其他 Pivot 后台补齐；无 Pivot 时普通发布失败，不降级成本机
保存，doctor 给出非致命 warning。
Pivot 互相 Peering；Tailscale 的部署与连通性由运营者管理，普通节点不必加入。
完整确认、保留及升级边界见
[Pivot 骨干](onboarding.md#pivot-backbone-and-persistent-pins)。

daemon 管理全部已登记 Swarm，不使用保存的默认选择，也不接受 `--swarm`。每个
state-dir 只允许一个管理器。核心职责为三项（运行状态快照、就绪端点与 stderr／
后台日志为其副产物）：

1. **维护成员身份和网络拓扑**：30–45 秒周期有界拨号，失败刷新成员资料，连续三次
   同址失败后本地移除候选并指数退避／抖动冷却；冷却后同址可重试。正常每两分钟
   重发现，无健康 Pivot 时每周期重发现。Variables 失败保留仍获批准成员的本地候选，
   明确报告错误，不修改远端成员资料。Ctrl-C／TERM 取消并排空操作、释放锁，但
   不停止 Kubo；可自行配置 supervisor。
2. **同步最新状态**：对每个已激活既有节点的 Swarm，启动时及每轮结束后默认等待
   60 秒强制刷新 HEAD（不复用 TTL 缓存），下载并验证 State／Names，并刷新跟随
   Name 的 pins。同一 Swarm 不重叠执行，不同 Swarm 独立处理。
   `swarm.syncInterval`／`IPAB_SWARM_SYNC_INTERVAL` 可设置 1–86400 秒间隔，
   修改后重启 daemon 生效。
3. **自动同步 Skills / Templates / Registry**：基于同一次已验证 HEAD 快照，独立
   同步三项资产（单项失败记日志并下轮重试，不阻塞其余项）：
   - **Skills**：相当于
     `skills sync --yes`，固定官方安装器、只安装到 universal，
     不启用 `--override-existing`，不覆盖本地编辑、自定义内容、跨来源归属或
     symlink/junction，不执行 Skill scripts/hooks，不自动卸载已删除的来源。
   - **Templates**：校验 `templatePath` 下的全部模板 Bundle 并在本地 Store 保留
     其完整 DAG，移除的模板由 reconcile 释放本 owner 保留。
   - **Registry**：校验 `registryPath` 下的全部注册 App
     Bundle 并在本地 Store 保留
     其完整 DAG，取消注册的 App 由 reconcile 释放本 owner 保留。
     旧 State 缺少 skillPath 时 HEAD、Templates 与 Registry 仍同步，但 Skills 同步
     明确报错，不隐式迁移根配置。没有既有 managed node 的登记项不自动初始化。

`swarm members` 与 `swarm status` 默认优先读取受保护检查缓存与既有 daemon 观测，
无缓存自动拉取公开 Variables；从不访问 HOME 身份或启动节点。
两者的 `--refresh` 重新验证公开 Config／Scope／Member／Profile／HEAD，
复核成员绑定后才原子保存完整检查快照；失败非零并保留旧缓存。
`--no-refresh` 显式选择默认缓存行为，`--local` 为弃用的 no-op。
JSON `cache` 显示 source、updatedAt、freshness；过期不自动获取。
成员保留完整公钥与 Profile updatedAt；`pivot`
声明同时表示持久 Pin 职责，不保证在线。
PIVOT 列为普通成员显示 `-`，
为声明的 Pivot 显示 `selected`／`cooldown`／`unknown`／`self`／`candidate`。
`selected` 是已成功应用到 Bootstrap／StaticRelays 的本机选择，不是连接成功；
普通成员始终 `-`。JSON `pivot` 为 boolean、`localStatus` 为 string 或 null。
`swarm status` 默认显示 daemon 状态／新鲜度、
Pivot 选择、最近探测结果／时间／错误／失败计数／冷却重试时间，以及独立的
direct／relay／disconnected 连接观测。连接来自 daemon 既有管理周期内对自己
受控节点的只读鉴权采样，不由检查命令实时 RPC。刷新 Variables 不刷新连接。
State 内容不下载／验证，明确为 unavailable；获取内容使用 `get ipab:///`。
即使刷新也不写远程 Profile、探测、激活、重启或改变拓扑；
不再声称旧激活模式的实时本机 peerId／addresses。快照不可用／过期显示 unknown，不推断离线。
完整 JSON 与过期规则见
[本机 Pivot 可见性](swarm-networking.md#local-pivot-visibility)。

刷新选项规范名统一为 `--refresh`／`--no-refresh`（get／exec／open／search／
templates／skills／pin）；旧 `--force`／`--no-force`
保留兼容，正反混用同样互斥。
`swarm.forceRefresh`／`IPAB_SWARM_FORCE_REFRESH` 不改名，仍作用于其他命令；
members/status 忽略其默认刷新要求，缓存缺失或显式要求时拉取。
其他命令原 TTL、缓存 miss／过期获取策略不变；exec 的选项必须在 APP 前，
APP 后所有参数（包括新旧刷新拼写）都原样交给 App。

角色、DHT 和 relay 候选改变须验证本机 PeerID 后重启同一 repo，
不是仅调用 config RPC 假设热加载；不变的轮询不重启。私网仍由 swarm.key
隔离，不使用公共 bootstrap／HTTP routing。只有 Pivot 提供 relay service／DHT
server。
内部 public/private reachability 是角色声明，不是公网可达证明。
Kubo
0.43.2 不自动广告非公网 Pivot 的 circuit 地址，且 Bitswap 不保证有限中继流，
内容可靠传输仍需直接路径或成功打洞升级。详见
[网络边界](onboarding.md#stock-kubo-relay-boundary)。

## Store、配置与结果

读写及保留使用本地 `@ipab/ipfs-store`；Content Bundle
校验使用本地 `@ipab/bundle`，均通过 `workspace:*` 依赖并按顺序构建。
两包的源码、测试和 MIT 许可证已迁入，尚未在新 scope 发布；
原发布包和源仓库不受影响。Store 的 ipfs-access/ipfs-payload 基础包仍使用
`@silvermoon-work` 发布依赖，不将它们冒充已迁移成员。
默认通过 Store 的 `/node` 配置 helper 读取 `TASK_CONTENT_CONFIG`／平台
TaskContent 配置，缺省使用 `~/.silvermoon.work/content` 的本地可写 Store。
不是虚构的默认 RPC 服务，也不是只读 gateway。

`store.gateway` 缺省为 `null`，表示沿用上述公共配置的可选 Gateway。
显式 HTTP(S) URL（`--store-gateway`／`IPAB_STORE_GATEWAY`／用户配置）
仅覆盖只读上游，不改变本地 dataDir、limits 或 coordinationDir。
URL 禁止凭据、查询和 fragment。默认 Store 配置中的 URL 同样检查。
连接或配置失败不会静默换来源。

Store RPC 已移除。`--store-rpc`／`IPAB_STORE_RPC` 明确报错；
旧用户键需执行 `ipab config reset store.rpc` 移除，再设置 store.gateway。
公共配置中的 backend:kubo／apiUrl／timeoutMs 不再支持，须显式替换成
backend:local、dataDir 和可选 gateway，不能将旧 Kubo coordinationDir
直接当作本地保留目录。旧 pin／历史记录保留原配置，既不自动迁移也不解除
daemon pin，相关恢复／删除明确失败且保留元数据。请用新名称重新建立
本地 pin，再独立管理旧 daemon 上的 pin；没有自动全量迁移命令。

| 配置键               | 默认      | 值域／环境变量                                                                                          |
| -------------------- | --------- | ------------------------------------------------------------------------------------------------------- |
| `swarm.listen`       | `lan`     | `lan/loopback`；`IPAB_SWARM_LISTEN`                                                                     |
| `swarm.pivot`        | `false`   | 本机自声明 Pivot；`IPAB_SWARM_PIVOT=true/false`；不由 Owner 指派                                        |
| `swarm.syncInterval` | `60`      | HEAD 及 Skills／Templates／Registry 同步间隔秒数，1–86400；`IPAB_SWARM_SYNC_INTERVAL`；重启 daemon 生效 |
| `store.gateway`      | `null`    | 公共 HTTP(S) Gateway URL 或 `default`；`IPAB_STORE_GATEWAY`                                             |
| `history.enabled`    | `true`    | `true/false`；`IPAB_HISTORY_ENABLED`                                                                    |
| `history.limit`      | `20`      | 正的安全整数；`IPAB_HISTORY_LIMIT`，只用于查询，不清理记录                                              |
| `output.retention`   | `history` | `history/none`；`IPAB_OUTPUT_RETENTION`                                                                 |
| `bundle.outputDir`   | `dist`    | 非空目录路径；`IPAB_BUNDLE_OUTPUT_DIR`                                                                  |
| `pointers.service`   | `null`    | HTTPS 服务 origin；仅本地开发允许 HTTP loopback；`IPAB_POINTERS_SERVICE`                                |
| `pointers.apiKey`    | `null`    | 32 字节随机 key 的无填充 base64url 编码；`IPAB_POINTERS_API_KEY`                                        |

`config get [KEY]` 显示有效值与 flag/env/user/default 来源；
`config set KEY VALUE` 只保存用户层，遇到更高优先级覆盖时提示；
`config reset KEY` 只移除单键用户覆盖，不清理历史或 pins。
坏配置明确报错。优先级为 flag > env > user > default。
状态目录由 `--state-dir`／`IPAB_STATE_DIR` 引导；默认 Windows
`%LOCALAPPDATA%\ipab`，其他平台 `$XDG_DATA_HOME/ipab` 或
`~/.local/share/ipab`，不存为自定位配置键。
请选择只供 IPAB 使用的新目录，不要指定 HOME、项目、共享目录或链接路径。
首次初始化和显式 `ipab doctor` 检查状态目录的账号、路径类型及专用范围；
安全可识别的旧状态会保留登记和历史并收紧权限，不递归改写其他文件。
新建 POSIX 状态与 runtime 目录为 `0700`，数据库及其 WAL／SHM／journal
为 `0600`；Windows 初始化私有可继承的当前账号 ACL，而非模拟 mode 位。
普通命令复用已初始化状态，不扫描整个状态目录，不重新检查或修复已有文件的
ACL／mode；身份与凭据按需读取，由操作系统的实际读写权限决定是否成功。
仍校验必要的文件类型、数据格式、签名、CID 和节点身份，读写失败明确报错。
初始化和 Setup 检查不允许未知顶层文件或目录，包括手动保存的数据库备份；
遇到它们会明确显示 `Unexpected entry` 和准确名称。将备份移到状态目录之外
保留即可，不必因此迁移数据库、删除 Swarm 或重置权限。普通命令不进行此全目录检查。
若被拒绝，请停止使用该状态的 IPAB 进程并做好完整备份。用
`ipab --state-dir NEW config get state-dir` 初始化不存在的专用目录，退出后将
确认属于 IPAB 的数据库及配套文件一致地迁入，保留新目录的私有权限。
不要丢弃未 checkpoint 的 WAL，也不要对共享目录递归 chmod／重置 ACL。

Pointers API key 通过 `config set pointers.apiKey -` 从标准输入保存，
不接受秘密作为配置命令的 VALUE 参数。例如在 PowerShell 中：

```powershell
ipab config set pointers.service https://pointers.example.com
Get-Content -Raw .keys\api-key.txt | ipab config set pointers.apiKey -
```

配置查询与保存确认的文本和 JSON 均隐藏 key。
读取已存 key 和写入非空 key 不额外启动 ACL 检查；实际操作失败直接报错。
新建凭据仍设置私有权限；显式 `ipab doctor` 检查状态、HOME 身份和 Kubo
安装权限。普通命令不检测已有凭据是否被放宽为其他账号可读，需要检查时运行 doctor。
服务 key 只用于创建 Scope，也不赋予 owner/member 资格。私钥、Swarm Key 与
证书明文不会进入公开组织配置；成员获得 Owner 签署的加密授权包。
完整的新 Swarm 创建、Request/审批、懒接入、同步与成员移除恢复已经接入，
流程和明确限制见 [Onboarding](onboarding.md)；
服务运维工具使用显式参数、`IPAB_POINTERS_*` 环境变量或受保护的平面 JSON
cfg，不直接读取 IPAB 的 SQLite 配置。具体配置输入见
[variables-worker](../bundles/variables-worker/README.md)，HTTP 契约见
[Scope / Variable service API](pointers-service.md)。
Scope／Variable 的公开 GET 遇暂态网络错误或 HTTP 502/503/504 时最多尝试三次，
每次含响应体最多 8 秒，同一 GET 总预算 30 秒。确认是指针服务连接故障后，
检查该服务的可达性，不要因此更改 Kubo 节点或全局 IPv4 配置。客户端不会重放
签名写入；若响应丢失，先核实操作状态，再按原操作恢复。

成功执行（包括空输出）固化整个输出 UnixFS 目录根；输出不要求 `.bundle.yaml`
或 Schema。执行失败／取消或固化前发生错误时，不固化部分输出，记录
`outputCid: null`；
若输出已固化后才发生历史保存／清理错误，保留真实输出 CID，但整体仍失败。
应用退出 0 但输出提交／清理失败仍非零。输出 CID 及执行 ID 只提示到 stderr，
绝不追加到应用 stdout。详细 Node App profile 与流接口见
[设计概览](design-overview.md#node-app-profile-v1)。

## 历史与隐私

历史默认开启，保存 appCid、**实际 argv**、outputCid、起止时间、状态、
实际应用退出值或 null、错误阶段及记录自有保留信息；不设 contentCid，
默认不记录 stdio。参数可能有秘密：使用受保护的 stdin 或关闭历史，
不能依赖自动识别任意 App 参数中的秘密。

`history list` 与 `history remove` 共用 AND 筛选：`--app`、`--status`
（succeeded/failed/cancelled）、`--since`、`--until`。时间必须为明确时区
RFC3339，最多三位小数秒，按 endedAt 的 `[since,until)` 匹配；更高精度明确报错，
不截断边界。排序 endedAt DESC、ID DESC。
`list` 的 `--limit`／`--before RUN_ID` 只是分页；JSON 为 items/nextBefore，
下一游标是本页最后 ID。`show RUN_ID` 成功读取失败记录也退出 0。
这些查询不要求在线 Store。

`history list` 显示完整 RUN ID；翻页提示使用至少 8 字符的唯一前缀，
有冲突时自动加长，唯一性检查覆盖全部历史，不仅是当前页。`history show/remove` 和
`--before`
接受完整 ID 或至少 8 字符的唯一前缀，精确 ID 优先，歧义明确报错；
删除在确认前解析并固定完整目标 ID。持久 ID、JSON 和详情中的 ID 不变。
list 与 show 的 Started／Ended 使用类似 `git log --date=iso` 的本地时间格式：
`YYYY-MM-DD HH:mm:ss +0800`，包含对应日期的时区偏移，不显示毫秒或相对时间。
原始完整时间继续保存在 JSON 中，筛选和排序不变。

人类可读的 list 使用类似 git log 的逐条记录布局：首行显示完整 Run ID，
后续行以 Status、Started、Ended、Duration 标签显示状态、起止时间与耗时，
再显示完整 App CID、Output CID 和 argv，不截断。
Duration 为 endedAt -
startedAt 的经过整秒数，舍去不足一秒的部分，不表示 CPU 占用时间；
非法时间或结束早于开始时明确报错。JSON 字段保持不变。
匹配的可用 pin 短名只附加在 CID 后；多个 pin 时取按名称排序的第一个。
无输出显示 `none`；argv 使用 `join(' ')`，无参数显示为空，控制字符转义。
窄终端自然换行，不为保持一行压缩信息。
这是阅读用的展示，不保留参数边界，也不保证能直接交给 shell 重放。
`--json history list` 和 `history show` 保留完整 CID 和实际 argv；
显示 pin 名称不修改历史记录中的准确 CID。

`exec --log APP`／`open --log CONTENT` 要求历史开启，默认不开日志。
宿主将原始 stdout／stderr 分流至终端及状态目录
`logs/<完整 Execution ID>/stdout.log`、`stderr.log`；stdin 继续继承，永不记录。
不开日志时保留 stdio inherit；开启时 stdout／stderr 是 pipe，App 的 isTTY、
颜色和交互行为可能不同，不提供 PTY 或沙箱。
流式写入遵守背压，退出前排空输出；日志创建／写入／关闭失败明确报错且执行非零，
记录标记为 `incomplete`，成功记录为 `complete`，不承诺两个流的全局先后顺序。
show 展示现存日志的路径而不直接输出日志内容；记录日志的 JSON show 增加
`log` 状态和 `logs: { stdout, stderr }`，手工删除的文件对应路径为 `null`。
旧记录及未开启日志的记录兼容现有 JSON；list JSON 结构不变。
日志可能包含秘密且无自动容量限制，仅在需要调试时开启。
日志与历史共同管理：删除历史时删除对应两个日志文件及空目录；手工删掉日志
不影响历史。日志清理失败保留历史供重试，不递归删除未知文件、不执行 Store GC。

删除必须显式 ID 或筛选，两种方式互斥，无隐含全选，不支持分页选项；
删除全部匹配已结束记录，不限 20。确认之前固定目标集合；TTY 展示数量和保留
后果并确认，非 TTY 要求 `--yes`。部分失败明确报告已完成／剩余 ID。

`exec` 与 `open` 产生的输出会自动挂载到
`ipab://local/runs/<YYYY-MM-DD>/<runId>/output`
（执行结束提示 `Mounted:`，`history list` / `history show` 展示 `Mount:`，MCP
`fs_history` 返回 `outputPath`），便于直接通过 `ipab fs ls|stat|cat`
浏览和读取。日期按执行设备本地时区的开始日期计算，跨午夜仍归开始当天；
历史时间戳仍为 UTC。旧的 `runs/<runId>/output` 挂载不迁移，仍可访问与清理。
仅调整目录组织，不自动清理输出，也不改变 Run ID 或输出 CID。
`history remove` 默认仅删除历史记录并保留 `local` Swarm 上的输出挂载；显式传入
`--delete-output` 时才按历史记录的 `outputPath` 连带卸载对应路径，且带防覆盖误删
守卫（仅当挂载路径当前指向的 CID 仍等于该 Run 的 `outputCid` 时才卸载，避免误删
用户手工改写后的内容）。

`output.retention=history` 且历史开启时，每条记录以独立 durable Store owner
保留输出；先 retain，再提交记录，再 confirmRetained。删除只释放该记录的
责任；共享根及活跃执行由其他 owner 继续保护。原后端和协调配置保存在所有权
元数据中，改变当前配置不会在错误后端 unpin。释放失败保留可重试信息。
只回收确认 idle 的遗留 owner，不恢复活跃 owner。
`none` 或关闭历史时，运行结束后没有历史自有保留；CID 仍是实际已生成根，
但后端可能回收它。Local unpin 不删除 blocks；不执行 shared daemon GC。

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

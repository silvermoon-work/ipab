# Project Guidelines

2026-12-17 发布分支门禁策略（`release/*` 专用发布）：本仓库所有 npm 发布
**仅从专用 `release/*` 分支（如
`release/0.1.1`、`release/0.2.0`）执行，绝不直接从
`main` 发布**。`release/*` 分支不合并回 `main`；发布分支上的缺陷修复按需选择性
`cherry-pick` 回 `main`。`.github/workflows/ci.yaml` 对 `main` 与 `release/*`
的 `push` / `pull_request` 均触发；`.github/workflows/release-validation.yaml`
与 `.github/workflows/publish-npm.yaml` 仅接受 `release/*`（显式拒绝 `main`
及其他非发布分支）。全部 7 个交付包（`@ipab/app-protocol`、`@ipab/ipfs-store`、
`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol`、`@ipab/hub`、
`@ipab/cli`）的 `prepublishOnly` 统一为
`node ../../scripts/lib/publish-gate.mjs check --workflow ci.yaml --workflow release-validation.yaml`，
强制校验干净工作区、准确 SHA、`origin/release/*` 祖先关系、同 SHA 最新
`ci.yaml`（`release/*` `push`）与 `release-validation.yaml`（`release/*`）
整体 `completed/success`、npm Trusted Publishing OIDC（禁止保存 npm token）、
fail-closed registry 缺失与内部依赖可用性。此条优先于下文所有早期基于 `main`
发布的说明与历史记录。

2026-12-17 App 可通过 `ipab.yaml` 的 `session: { singleton: true }` 自声明
exec 单例；构建写入规范 `resources/ipab-session.v1.json`，与授权
`capabilities` 独立。核心 Daemon SessionRegistry 按规范 App
CID 复用活跃／detached
实例并对启动中的并发请求去重；普通未声明 exec 保持独立。已有重复实例不强杀，
按活跃优先、同状态最早打开的顺序选取；显式不同的非空 App 参数报冲突，
避免静默丢弃。`console.cid` 只负责信任与别名；Console 在 App 仓自声明。

2026-12-16 会话级静态资源登记与流式代理（`ipab.static` +
`/ui/s/`）：新增面向所有
MCP/Open App 的通用会话级只读静态资源托管机制（详见
[docs/static-content-proxy.md](static-content-proxy.md)），采用“登记制、非提权”
设计，与 `session.embed` 完全解耦。App 通过 ABI v1
`context.openChannel("ipab.static")`
登记 `assets`（纯静态媒体/文件，保持 `frame-src 'none'`）或
`document`（沙箱 HTML
整站，`sandbox allow-scripts allow-forms` 无 `allow-same-origin`、`ACAO: null`）
两档挂载，经 `IpfsStore.read` 原生偏移流式输出并支持 HTTP `Range` 206/416 与
0 字节边界；登记时自动通过当前 run 的 `Ownership` 保留 CID 防 GC，并通过扩展
`?viewGrant` 精确联动 `/ui/r/` 视图 CSP（`no-store`，同时兼容 `localhost` 与
`127.0.0.1`），通道关闭或会话结束时立即回收。常量与协议类型拆分在
`apps/cli/src/daemon-static-content-constants.ts`，保持 `daemon.ts` 与
`swarm-list` 轻量模块边界。

2026-12-15 Protocol 契约提取：本核心仓交付 **7 包**，新增零运行期依赖
`@ipab/app-protocol`（初始候选 `0.1.0-rc.0`），统一维护 ABI 类型、常量、
唯一 `IpabAbiError`、IPC 帧和校验。CLI／Daemon 生产依赖协议，不依赖
App SDK；旧 `@ipab/app-sdk@0.1.0-rc.1` 仅用于开发期兼容与真实 App 测试。
SDK 仓仍交付 5 包，App 侧 context/legacy/extension/stream 运行时留在
`app-sdk`，由新 SDK 版本依赖并兼容重导出协议，不复制错误类。
普通 registry 安装须等待协议首次发布；临时 tarball 联调不等同 registry、
冻结安装或发布门禁成功。先授权发布协议，再发布新 App SDK，按依赖需要
升级上层包和 CLI。新协议 Trusted Publisher 需新建为
`silvermoon-work/ipab`、`publish-npm.yaml`、`npm`；App SDK 仍归
`silvermoon-work/ipab-sdk`。均须准确版本/main SHA 的 CI 与完整 Release
验证和单独发布授权。本次不发布、打发布标签、改账户或合 main。
此条取代整包迁仓阶段“CLI 生产依赖 App SDK／SDK 零依赖”的约定，
优先于下文历史清单。

2026-12-16 离线构建与 System Console 解耦：核心仓 `silvermoon-work/ipab` 收敛为
**7 个内核 npm 交付包**（`@ipab/app-protocol`、`@ipab/ipfs-store`、
`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol`、`@ipab/hub`、
`@ipab/cli`），`@ipab/cli` 构建期 100% 离线、零网络拉取：`skills/ipab`
保留在核心仓
本地构建打包进 `dist/builtins/skill.ipab.car`，不再内置
`app.console.car`；System Console 由独立仓 `silvermoon-work/ipab-apps` 经 GitHub
Releases 独立交付，用户按需
导入后通过 `console.cid`（或 `IPAB_CONSOLE_CID`）显式授权信任 CID，`ipab doctor`
提供非阻塞 `system-console` 检查与安装引导；上层 App SDK npm 包迁至
`silvermoon-work/ipab-sdk`；离线 Docker Testlab 迁至
`silvermoon-work/ipab-testlab`；
`hub-ui` 与 `builtin://swarm-explorer`
正式退役。此条优先于下文旧 10 包、8 包、7 包
与 5 包交付清单的历史记录。

2026-12-11 核心仓 npm 交付包为 10 个与自托管 Hub 拆包边界：新增共享协议
与路径级 UnixFS 包 `@ipab/hub-protocol`（`packages/hub-protocol`，导出 `.` 与
`./unixfs`）以及独立无头自托管 Hub 服务端 `@ipab/hub`（`apps/hub`，可执行命令
`ipab-hub init` / `ipab-hub serve`），与 Phase 3 收敛后的 8 包共同构成核心仓
10 个 npm 交付项（见 `docs/release-roadmap.md`、`scripts/package-smoke.mjs` 与
`.github/workflows/publish-npm.yaml`）。`@ipab/cli` 运行期仅依赖
`@ipab/hub-protocol` 而不依赖 `@ipab/hub`（仅在 `devDependencies` 引用
`@ipab/hub`
用于跨包集成测试），客户端与 Owner 远程管理命令统一归入
`ipab swarm`（`swarm member|request|authority`）；`@ipab/hub` 与
`@ipab/hub-protocol` 保持最小依赖，不包含客户端/构建
宿主重依赖（`@modelcontextprotocol/sdk`、`esbuild`、`react`、`vite` 等），且
`ipab-hub serve` 运行期永不读取 Owner 私钥、不挂载 Web UI。此条优先于下文旧 8
包、7 包与 5 包交付清单的历史记录。

2026-12-10 Phase 3 SDK 分层收口与 8 包交付清单：核心仓 npm 交付包收敛为 **8
个**——内核与 CLI（`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、
`@ipab/cli`）与 App SDK（Layer 0 `@ipab/app-sdk`、Layer 1
`@ipab/mcp-apps-sdk`、Layer 2 纯单轨 `@ipab/open-sdk`、独立本地 Web App SDK
`@ipab/web-app-sdk`）。`@ipab/open-sdk` 彻底移除双轨 Web UI、回环 HTTP `/mcp`
与 `stdout OpenDescriptor`，统一经 `openChannel("ipab.mcp")` 承载；CLI
`ipab open` 通过 Daemon 本地浏览器伪 Agent Host（`daemon-browser-host.ts`）渲染
同一套 `ui://` View。下线并移除 `@ipab/bundle-viewer-sdk` 与
`templates/bundle-viewer`；`apps/cli` 内置 seed 模板包含 `node`、`web-app`、
`mcp-app`（`@ipab/mcp-apps-sdk`）与 `open-app`（`@ipab/open-sdk`）
（见 `docs/release-roadmap.md`、`scripts/package-smoke.mjs` 与
`.github/workflows/publish-npm.yaml`）。此条优先于下文历史记录。

2026-12-06 核心仓瘦身、独立生态拆仓与 `-sdk` 交付包统一：将领域扩展与上层生态
拆至 3 个独立 Public 仓库（`silvermoon-work/silvermoon` 承接 Check 生态与
Silvermoon；`silvermoon-work/ipab-slides` 承接 Slides 生态；
`silvermoon-work/ipab-incubator` 承接孵化期领域 Apps），本仓收敛为内核 + App
SDK + 系统控制面 App + 核心自测闭环（Test Lab）。`@ipab/web-app` 更名为
`@ipab/web-app-sdk`，`@ipab/bundle-viewer` 更名为 `@ipab/bundle-viewer-sdk`，
并与 `@ipab/open-sdk` 一并纳入核心 npm 交付清单（共 7 包，见
`docs/release-roadmap.md`）。`templates/check` 随 Check 生态迁出并从 CLI
内置 seed 列表移除；`apps/cli` 内置 seed 模板为 `node`、`web-app`、
`bundle-viewer`。此条优先于下文旧五包交付清单及已迁出成员的历史记录。

2026-12-05 CLI 对象语义：根 help 按六类操作对象组织全部 20 个既有入口（含
daemon/ui），不新增 host/runs/swarm 包装。单域累计重复 `--swarm` 拒绝；
仅 register set/remove 保留多目标，exec App 尾部仍 opaque。
Publish 为所有有效 Content Bundle（包括 App／Meta）建立 Artifact，
准确旧 Artifact／direct Bundle 原样作为 previous，只有一个新版本。
需要 direct 时用 `fs set PATH CID` 或互斥的 `fs set PATH --source SOURCE`；
`--snapshot` 在 CLI／API 早期 INVALID_ARGUMENT／退出 2，没有成功兼容路径。
source、Artifact、路径块通过一次 Daemon session stage，durable 接管后释放；
local 显式保留 previous 闭包，当前 payload 仍是普通 pin，裸 FS 不追踪字符串历史。
Template set 仍版本化，Registry／Type Skill set 仍 direct。
旧 v2–v6 FS 只读；旧 direct Meta 消费不能通过新版 Publish 迁移，需新建 v7
Swarm 并显式转移审查过的路径。此条优先于下文旧 snapshot／App/Meta direct
发布与旧 Meta 维护命令的历史记录；原自定义指导和已有协议／数据不改。

2026-12-05 单 Pivot 写入：普通 Name／Template／Registry 更新只要求一份授权
Pivot 的持久 Pin Receipt，不再要求独立设备。发布者本身为已声明且有 HEAD
权限的 Pivot 时，优先将成员签名请求交给既有 `handlePivotReceiptRequest`
本机处理，完整验证成员、签名、根内容、递归 Pin 与 Pin 后权限／epoch，再签发
标准 `ScopeWriteReceipt` 提交准确 `ifCid` CAS。替代旧单成员 Owner 直写特例；
普通成员仍走远端授权 Pivot，不自动提权、不绕过签名、成员与并发保护。
本机 Receipt 只确认该 Pivot 存储，不承诺独立副本；离线 Pivot 不阻塞发布，
其他 Pivot 的后台 HEAD 复制保持不变。此条取代下文普通发布须独立 Pivot 的约定。

2026-12-05 薄 CLI 包装层 + Daemon 五域回环 HTTP API + 无锁两阶段 Retention +
统一可观测性：CLI（`cli.ts` / `cli-daemon.ts`）退化为薄客户端，常规命令均经由
`127.0.0.1` 回环 HTTP API 按需拉起并复用同 `state-dir` 单实例 Daemon（不配置
系统／登录自启）；`--help`/`--version`、`doctor`、前台 `daemon`、
`config reset store.rpc`、`build --no-import` 以及纯本地 `.car` 文件的
`bundle inspect` 保持免 Daemon／无状态直跑。Daemon 提供 5 域回环 API
（`/v1/{store,swarms,runs,host,daemon}`，`daemon-api.ts` / `daemon-client.ts` /
`daemon-protocol.ts`），复用受保护 `endpoint.json` Bearer token 及
`Host`/`Origin` 校验，`/health` 返回 `{ pid, stateDir, api: "v1" }` 以在连接旧
Daemon 时明确报 `DAEMON_VERSION_MISMATCH`，长操作以 NDJSON 流式返回进度与结果。
Daemon 保持无状态，Swarm 作用域接口强制要求显式 `swarm`（缺省返回 400）。
`@ipab/ipfs-store` 的 `Retention` 改为无锁两阶段 prepare（`retention.ts`），
Daemon 内启用单进程协调以消除跨进程文件锁阻塞。统一 `DaemonTelemetry`
（`daemon-telemetry.ts`）采集 API 请求、SQL 与协调指标，并在 Daemon 只读状态
WebUI（`daemon-ui.ts` / `/api/status`）新增可观测性面板。

2026-12-03 Pivot 就绪与破冰复制：同一 `/x/ipab-pivot/1.0.0` 新增只读
`GET /v1/status` 及成员签名的幂等 `POST /v1/replicate`。仅复制当前已验证
HEAD，完成递归 Pin、Store 保留和原子索引后确认；不修改 HEAD，不放宽 Receipt。
daemon 在慢内容同步之前采样并持久化连接；完整持块的任意成员可主动点亮在线
Pivot，无需公布来源地址。手动兜底为 `swarm replicate`；status 仍只读缓存，
独立展示复制就绪观测。协议、签名与重试语义见
[组网设计](swarm-networking.md#cold-start-and-disaster-recovery)。

2026-12-02 统一 Pivot 服务架构（`/x/ipab-pivot/1.0.0`）+ State v7 UnixFS 根

- 2 层 HEAD Receipt + 增量 SQLite 搜索：不区分 P/S，也不再拆分独立协议；每个
  声明 `pivot: true` 的节点在单条 Kubo P2P Stream 协议 `/x/ipab-pivot/1.0.0`
  （依赖 Kubo `Experimental.Libp2pStreamMounting: true`，每 Swarm 一个
  `127.0.0.1:0` loopback HTTP 服务，不暴露公网 HTTP 端口）上统一提供：
  1）`POST /v1/receipt`：普通发布由客户端签名 `PivotReceiptRequest` 经 libp2p
  发给独立授权 Pivot（Owner 通过 `swarm approve --pivot --yes` 或
  `swarm pivot grant MEMBER_PUBLIC_KEY --yes` 授权，记录
  `Member.pivotAuthority`，
  `swarm exclude` 轮换保留，撤销需
  `swarm exclude`；`swarm profile --pivot true|false`
  声明成员在选定域的角色；Pivot 间按可用候选 Peering 全互联，普通节点不全互联）。
  Pivot 验成员资格与请求签名后：对 v7 UnixFS 根（`dag-pb`，`0x70`）校验其为匹配
  `configUrl` 的合法 v7 Root Bundle 并递归 `pin/add?recursive=true` 持久复制，
  对旧 `dag-cbor`（`0x71`）publication 校验 `writer === member`
  并持久 Pin 闭包；
  完成后用自有 HEAD 证书签发 `ScopeWriteReceipt` 返回，客户端再通过
  `ScopeClient.writeWithReceipt` 提交 HEAD CAS（Variable Service 保持通用两层
  `Owner → Pivot 证书 → Pivot ScopeProof` 验证，90 秒超时／未获有效 Receipt
  不提交，同域握手串行，其他 Pivot 后台补齐；无 Pivot 时普通发布明确失败，doctor
  非致命 warning）。
  2）`GET /v1/search`：Pivot `ipab daemon` 在启动和每个 `swarm.syncInterval`
  周期中，对本机为 Pivot 且 HEAD 为 v7 UnixFS 根的 Swarm 递归 pin `HEAD`
  树、在本地
  Store 以独立 owner（`daemon-pivot-root:<sha256(configUrl)>`）保留并 reconcile，
  并在受保护的状态 SQLite 中维护 `swarm_search_state` 与
  `swarm_search_entries`，
  通过 `H_old` 与 `H_new` 的 UnixFS 目录 CID diff 跳过未变化子树，单事务原子索引
  所有路径（`bundle`/`dir`/`file`，排除根级元数据文件；对含 `.bundle.yaml`
  的目录
  浅校验提取 `title`/`description`/`schemaCid`
  并继续向下索引嵌套 Bundle 与文件）。
  `GET /v1/search` 接受 `q`、`prefix`、`kind`、`schemaCid`、`limit`、`offset`，
  响应含
  `v: 1`、`headCid`、`indexedAt`、`offset`/`limit`/`total`/`hasMore`/`nextOffset`
  和 `matches`（无 `partial` 字段；未就绪 503，非法参数 400）。客户端
  `ipab search`
  对 v7 Swarm 优先本机 Pivot 本地索引，否则按观测优先级经共享
  `withPivotP2pForward`
  （`probePeer` + 临时 `/api/v0/p2p/forward` + `finally`
  `p2p/close`）向远端 Pivot
  查询并自动故障切换，所有 Pivot 不可用时显式报错，不静默回退到局部遍历。

2026-12-02 State v7 UnixFS 根目录结构（Phase 1）：新建 Swarm 的 HEAD Variable
`{ root: "<HEAD_CID>" }` 直接指向 IPFS UnixFS 根目录 CID（`dag-pb`，codec
`0x70`），不再写外层 DAG-CBOR `{ v: 1, state }` publication 块。根目录本身是
有效 Content Bundle，包含 `.bundle.yaml`、`.bundle-type.yaml`（准确 v7 类型，
`swarmRootType`/`swarmRootSchema`）及根 entry JSON（`v: 7`、`configUrl`、
`templatePath`、`registryPath`、`skillPath`，无 `names` 字段），所有用户与系统
Names 直接作为该 UnixFS 目录树下的真实路径挂载（支持嵌套 Bundle；删除路径自动
裁剪空父目录但不删除 `/`）。读写通过 CID codec 区分：`dag-pb`（`0x70`）为 v7
UnixFS 根，`dag-cbor`（`0x71`）保持旧 v2–v6 publication 兼容，不隐式迁移已有
Swarm 或旧 creation journal。`@ipab/bundle` 提供
`openBundle(..., { shallow: true })`
仅验证根 `.bundle.yaml`/type/entry 而不递归拉取兄弟子树；`@ipab/ipfs-store`
支持直接单块非递归保留/pin（`retainDirect`/`pinDirect`）并受 GC 保护；v7 发布
仅 O(depth) 更新路径目录块，向 Kubo 以 `pin-roots=false` 导入浅 CAR，再对路径
目录块调用 `pin/add?recursive=false`、对目标内容调用 `pin/add?recursive=true`。

2026-12-01 Publication 历史解耦：新 Publication 只写 `{v:1,state:CID}`，
不写 previous；普通 publish、模板和 Registry 写入只提供新 State 及本次操作
内容，不枚举／保留／提供其他当前 Name 的内容。v5/v6 State 的 CID 字符串
保持原样，无关内容离线不阻塞 Names CAS；仍以准确旧 HEAD value CID 做 CAS，
不绕过同名冲突检查。新内容及其声明依赖仍须完整可用。
读取兼容已有 previous；显式旧根／旧 creation journal／冻结恢复仍按原始 DAG
处理，不重写既有块。下文“普通发布保留历史 State targets”约定由本条取代。
Artifact 自身 value／previous 版本链及当前 payload 普通 CID pin 语义不变。
新候选 target 显式保留；publish 的当前 payload 仍只由普通 CID pin 保护。
seed／冻结恢复／显式 pin State 的完整闭包语义不变。旧 v2/v3/v4 不隐式迁移，
其原生 DAG links 仍按原格式递归保留／提供。
更新不主动解除已有 Store owners／Kubo pins，不执行 GC；切断新 HEAD 的历史
链接不代表旧独立保留已被释放。

## Scope

2026-12-02 daemon 本机只读状态 WebUI：复用 `daemon.ts` 回环 HTTP 服务（仅绑
`127.0.0.1`，绝不绑 `0.0.0.0`），默认动态端口 `0`，支持通过 `daemon.uiPort` /
`IPAB_DAEMON_UI_PORT`（0–65535）指定固定端口；`/health` 保持原有 Bearer token
鉴权不变，`/` 与 `/api/status` 仅允许 `GET`/`HEAD`、严格校验 `Host`/`Origin`
防 DNS rebinding 且不发 CORS 头，不暴露私钥、`swarm.key`、Kubo Bearer token、
`pointers.apiKey` 或 daemon token。前端零外部依赖、3 秒自动轮询（可暂停／手动
刷新），展示各已登记 Swarm 角色、Pivot Receipt RPC 监听状态、HEAD/State 及
Skills/Templates/Registry 同步状态、Pivot 探活与 cooldown、Kubo 连接和内存环形
脱敏诊断日志（200 条）。系统控制台统一通过 `ipab exec builtin://console`
打开，本机 Daemon 生命周期由 `ipab daemon start|stop|restart|run|status` 管理。

2026-12-02 daemon 全域管理与周期同步：`ipab daemon` 始终管理当前 state-dir 的
全部已登记 Swarm，不再接受 `--swarm`。核心职责三项（运行状态、就绪端点与诊断日志
为其副产物）：1）维护成员身份和网络拓扑；2）对已激活的既有 managed nodes，启动时
及每轮结束后按 swarm.syncInterval（秒，默认 60，1–86400；IPAB_SWARM_SYNC_INTERVAL，
修改配置重启生效）强制刷新 HEAD／State／Names／Name
pins；3）基于同次已验证 HEAD，
自动同步 Skills（universal）、Templates 与 Registry App Bundles 到本地 Store 并
通过独立 owner 保留与 reconcile。同域串行，不同域独立，Store 生命周期按域隔离，
单项失败明确诊断并下轮重试，不阻塞其余项。不自动初始化未激活节点，不覆盖自定义／
本地编辑／其他来源或链接，不自动卸载 Skills，不执行 Skill hooks。
此约定取代下文“不提供持续后台跟随 daemon”与 `daemon --swarm`
的旧记录，启动／系统
自启规则不变。

### Windows ACL inheritance and PowerShell

Atomic JSON saves keep exclusive temporary creation, file sync and
same-directory rename. Fresh lock files and download staging files use the same
permission inheritance path. On Windows, these exclusively created files inherit
their parent ACL instead of launching PowerShell to rewrite each file's ACL.
Before accepting inheritance, the process verifies the parent's owner and
account-only FullControl for both child files and child directories. Failed
checks are not cached or repaired. Concurrent checks share one pending
validation. Successful checks are trusted for the process lifetime;
device/inode/birth-time changes cause revalidation, and links or wrong path
types fail. Changing an existing directory's ACL from another same-account
process requires restarting its writers; the cache is not an ACL change monitor.
POSIX files retain the existing per-file mode/owner protection.

PowerShell audit (2026-12-02):

- `packages/bundle/src/pointer/protected-files.ts`: retain explicit protection
  for newly initialized private roots and files without a verified inheritance
  path, plus read-only checks for standalone secret access. Do not repair an
  untrusted existing directory as an optimization.
- `apps/cli/src/state-storage-windows.ts`: retain batched state-layout/owner/ACL
  preflight and explicit prepare/doctor repair. It is not a per-SQL or
  daemon-tick hook. Node filesystem modes alone do not configure Windows DACLs.
- `apps/cli/src/kubo-install.ts`: downloads retain exclusive staging, size/hash
  verification and final placement; only the redundant per-download ACL rewrite
  is removed. Extracted executables still receive explicit protection because
  their metadata is not assumed to be safe merely because extraction succeeded.
- `apps/cli/src/template-presentation.ts`: retain PowerShell-specific quoting in
  copyable examples. This formats text and never launches PowerShell.
- Test-only PowerShell in CLI state/runtime fixtures inspects actual Windows
  ACLs; CF Tools smoke uses CIM to identify its own child. Keep these checks,
  hide their windows, and do not replace them with platform-agnostic mocks that
  would stop testing the Windows behavior.

2026-12-01 setup 补充约定：不安装系统服务／登录自启。仅实际 Swarm 网络激活
按需启动后台 IPAB daemon，state-dir 单例，串行化并发拉起并有界验证回环鉴权就绪；
启动失败明确报错，日志在 state-dir/swarm-daemon/daemon.log。
help/version、doctor、本地命令及 status/members 检查不触发；父命令退出后继续运行，
重启后首次网络使用前不自动在线。显式前台 daemon 仍可用，但不启动第二个管理器。
包内 IPAB Skill 不再只作 seed：doctor 只读检查已检测到 Agents 的安装，
doctor --fix 经授权后复用固定官方 skills 安装器与同一 HOME
ledger 全局安装／更新，
无需 Swarm；来源为 bundled:ipab，与 Swarm 来源互斥，不覆盖非托管内容、本地编辑或
symlink/junction。未检测到 Agents 明确报告未检查。此补充优先于下文 seed-only 旧记录。

2026-12-01 检查命令约定：`swarm members/status` 默认优先使用受保护的公开检查缓存
及安全绑定的 daemon 观测；无缓存自动拉取公开 Variables 并保存完整快照，
已有过期缓存仍复用，损坏缓存明确报错；不读 HOME 身份。
`--refresh`
重新验证 Config／Scope／Member／Profile／HEAD，完整成功后原子替换缓存，
失败保留旧快照并返回非零；不激活节点、不写 Profile、不协调拓扑或拨号。
status 不下载／验证 State，明确报告 unavailable；获取内容使用 get。
daemon 在既有周期中鉴权采样自己的连接并持久化时间戳，检查端不调用 Kubo。
探测、选择与实际连接各自独立，过期或失效不证明 offline。`--local`
是弃用的 no-op。
刷新选项规范名为 `--refresh/--no-refresh`，旧 `--force/--no-force` 兼容别名；
配置／环境变量 `swarm.forceRefresh`／`IPAB_SWARM_FORCE_REFRESH` 不改名，
但不改变这两个检查命令的缓存优先、缺失时拉取默认。其他命令原 TTL／缓存策略及 exec
opaque tail 不变。

本机 Swarm 命名使用 `swarm set ALIAS CONFIG_URL [--yes]`，纯本机、
不检查身份或成员审批。相同映射幂等，每 URL 保留一个 alias；重定向已有 alias
须确认／--yes，并在事务内核对确认前目标。旧 URL 保留无 alias 登记，凭据、
缓存及保存的默认 URL 不变；首次登记仅在默认缺失时设置默认值。
`swarm request URL_OR_ALIAS [--output FILE]` 不再登记目标或修改 alias／默认值；
可直接 URL 申请，重复申请重导出同一 Request。旧 add 和 request --alias
只返回迁移指引。swarm create 的自动登记和可选 --alias 保持不变。

2026-12-01 State v6 取代新建 v5：必填 configUrl 是 canonical HTTPS（或 HTTP
loopback）
`/v1/{scopeId}/{configId}` 稳定 Config Variable URL，不是 HEAD。
共享浏览器契约位于 `@ipab/bundle/swarm-state`，提供新 v6、previous v5
（含 skillPath）、legacy v5（无 skillPath）的准确类型／Schema 和语义 parser；
`/swarm-state/contract` 提供无 top-level await 的同一 parser／类型描述。
普通写入、CAS 重试与 Owner rotation 保留根 configUrl，带 Swarm 上下文时拒绝
跨域错配；旧准确类型和 creation journals 不隐式升级。
新 journal 先以明确的 `ipab-config-reservation` 普通 Variable 预约 Config ID，
持久保存其准确 value CID；随后组装含最终 URL 的准确 seed CAR/root 并在 HEAD
分配前持久保存。首个 HEAD 直接指向最终 seed，无临时 HEAD／部分有效 Config。
依赖记录齐备后，以准确 reservation CID CAS 最后发布完整 Config；中断读明确为
initializing，最终应答丢失按准确已提交 Config CID 恢复，其他变更明确失败。
此约定不扩展 Worker API；旧 journals 保持原分配顺序和 seed 原字节。

`register list` 只读当前或单个显式选择的 Swarm，命令前后累计重复
`--swarm` 均为语法错误，不去重后批量查询。普通输出包含本机别名、配置 URL、
关联数量及 TYPE CID／APP CID，空列表提示 register set；JSON 形状不变。
`register set/remove` 的多 Swarm 写入与部分失败语义保持不变。

2026-11-30 Root State Bundle 优先于旧 Meta Name 与下文旧内置模板和双索引记录：
新建 State 根本身是普通有效 UnixFS Content Bundle，准确类型 JSON entry
为 v:5、templatePath、registryPath、skillPath、names（扁平 Name 到准确 canonical
CID 字符串）。
前缀初值 ipab/templates、ipab/registry、ipab/skills；配置与 Names 在同一验证快照中，
所有 Names CAS 写入保留根配置，普通用户 Name ipab 不覆盖根配置。
不新增 viewer App、CLI 命令或外层授权／HEAD／publication 协议。
JSON CID 字符串无原生 DAG link，seed／排除成员恢复闭包显式收集 Name、
Artifact 历史和 App source；普通发布显式保留／提供各历史 State Name targets，
保持旧原生 Names links 语义及当前 Artifact payload 仅由普通 CID pin 保护的约定。
直接 pin State Bundle 包含当前 Name 依赖闭包。
2026-11-30 Skills 与 Root State Bundle 兼容约定：准确 v5 State 类型增加必填
skillPath；显式识别旧／新两个准确类型，旧 v5 的模板／Registry 仍可用，
普通写入保留旧根配置和旧准确类型，不隐式增加 skillPath。旧 v5 的 Skills 操作
明确要求新建已播种 Swarm 并显式重发审查后的 Names；没有根配置迁移命令，
发布用户 Name ipab 不改变根配置。仅旧 v2/v3/v4 的 standalone Meta 可显式
publish 新三字段准确 Meta --expect 准确旧 target CID；旧双字段类型继续可读。
新 Swarm 首个 HEAD 同时播种普通 ipab/skills/global/ipab，完整 retain/provide 后成功；
creation journal 固定准确 CAR/root，恢复不读取新 CLI seed。
包内 Skill 是 seed-only（无运行时 builtin Skill 引用）。
`skill list/sync` 单域选择（--swarm > 保存默认值，无 --all），同验证快照发现
Meta.skillPath 下扁平、准确 Skill 类型、根 SKILL.md；frontmatter name 作为
安装身份，重复身份错误。官方 skills@1.9.1 公开 API 检测 Agents／目录，
通过精确版本 npx 全局 --copy 安装，重复 --agent，缺省仅选择 universal
（~/.agents/skills），不按检测结果扩展安装目标。--override-existing 显式允许
覆盖所选目标的非 IPAB 管理同名 Skill 和 IPAB 管理内容的本地修改；
仍保护跨来源归属、symlink/junction、未选目录和预览后的并发修改。
经用户确认，所有代码包及生成模板最低 Node 统一为 >=22.20.0，
包括普通 CLI 与 Skills；CI 和完整发布矩阵同时验证该最低版本。确认前展示来源、
准确 CID、文件变更、目标及 installer 版本；dry-run 不调用 npx，
--yes 只跳过确认，不隐含 --override-existing。HOME 级受保护 ledger 跨 state-dir 归属、
指纹及 pending 恢复；保护 canonical/Agent 目录、symlink/junction、
本地编辑和跨 Swarm 冲突，来源删除不自动卸载，部分失败返回非零。
不执行 Skill scripts/hooks；明确授权的官方 installer 不是沙箱，
子进程禁用官方 telemetry/audits 和 npm 生命周期脚本。

Names 是扁平路径，ipab 不阻挡 ipab/templates/node；禁止外域 URI 与递归 Meta。
新建首个 HEAD 包含根配置和 node/web-app/check/bundle-viewer 全部模板及 IPAB
Skill，
共五个普通 Names，没有 bootstrap Meta Name；
持久 creation journal 在分配远程 HEAD 前保存自足 seed CAR／root，重试不随
CLI 资源改变，完整保留与提供成功才返回。包内模板 CAR 仅是创建 seed，
不再有 builtin:template.* pin、运行时快捷分支或离线默认 fallback；
Skill seed-only 行为按上文 Skills 实施规则。
`templates render TEMPLATE NAME [DIR]` 的显式选择器按选定 Swarm 配置解析，
无默认模板，
目录／CAR／可用准确 CID 离线可用，显式 IPAB URI 沿用 resolver。
所有模板只使用声明参数，Web App dependency 不再由 CLI 隐式注入。
Registry 只有 `${registryPath}/${exactTypeCid}` 到 App CID 的直接 Names 映射；
register 是同一 Names CAS publication 的便利读写，Open 同一验证快照读 Meta
与映射，准确 supportedSchemas 验证后固定仅传内容 CID，拒绝旧自定义 argv。
App／Meta 的普通 publish 写直接 link，其他发布保持 Artifact；
--expect 可核对旧直接 CID 或 Artifact CID，--snapshot 仍初始-only。
旧 v2/v3/v4 内容与完整历史可读；旧 State 普通写入保持 v3／v4，不隐式转换，
仅这些旧 State 从固定 Name ipab 读取准确类型 Meta。非空旧共享 registrations
只原样保留恢复，绝不作为索引回退，并明确阻止依赖 registry 的操作；
安全迁移为明确新建 Swarm、审查并重登记预期关联，不转换／覆盖旧数据。
普通读写不依赖 Meta；已有 Names-only Swarm 可显式发布准确 Meta／模板。
SQLite 仍投影验证后的 Names，旧注册投影不作为解析权威。
完整准确类型、路径限制、迁移策略见 [Swarm Meta](swarm-meta.md)。

2026-11-30 Search 默认仅检索当前 Swarm（显式 `--swarm` > 保存的默认值），
无选择时明确报错，不自动扩大范围；`--all` 才搜索所有已登记 Swarm，
与 `--swarm`／`--current` 互斥。`--current` 保留为默认范围的显式写法。
有效缓存仍纯本地查询；过期／强制刷新先验证公开配置、成员授权与 HEAD，
不预先读取成员 Profile 或启动 Kubo；只有 State／Name pin 同步的缺失内容
才通过既有 lazy source 重新授权并接入私网。损坏、超限等非缺块错误直接传播。
搜索仍只匹配共享 Name，不包含 builtin／模板目录／Bundle metadata。

2026-11-30 内容命名／保留重设计：`publish NAME SOURCE` 是唯一共享命名动作，
NAME 和 SOURCE 必填；Swarm Names 是唯一可修改用户内容命名权威。
SOURCE 接受准确 Bundle CID、自足 CAR、普通文件或目录，复用通用 Bundle 作者工具，
不执行项目编译／hooks。显式目录严格使用 manifest／类型；普通无 manifest 项目
沿用 package.json 源码快照默认；独立 json/yaml/yml/md/txt 文件按后缀包装，
其他类型要求明确 manifest，不猜测 Schema。occupied Name 仍须
`--expect EXACT_OLD_ARTIFACT_CID`，`--snapshot` 初始-only。
`pin CID` 固定版本，`pin ipab://SWARM/NAME` 跟随规范配置 URL／准确 Name，
相关 HEAD 读取／同步（含缓存复用）比较 target，完整 retain/confirm 成功前
不减少旧版本 roots；失败 stale，删除 Name missing，保留最后成功版本。
只同步内容，不执行 App，不提供持续后台跟随 daemon。`unpin REF` 幂等释放
原 Store 中保存的实际 roots，不重新解析 Name、不修改共享状态、不自动 GC。
发布当前 payload 的本机保护复用普通 CID pin，合法旧历史／其他 holders 独立保留。
`pin list/show` 提供本机发现，JSON
list 为 items/builtins/archived，旧 --type 移除。
旧 named_pins 原样归档 legacy_named_pins，identity／历史／owner／原 Store／恢复
roots 不丢弃，按准确 CID unpin 可释放相应归档 holders，不复活本机别名。
旧 Kubo RPC owners 明确阻止自动转换／释放。旧 register 归档继续保留。
`resolvePin`
App／IPC 接口与所有本机内容短名解析移除；builtin: 仍为只读包装引用。

2026-11-29 monorepo 结构规则：新建 code workspace 按交付方式选择目录。
`private: true` 且构建交付 Bundle/CAR、供显式发布到 Swarm 的成员统一放在
`bundles/<name>`，包括 App 与 Worker。当前为 bug-app、cf-tools、check-viewer、
markdown-reader、office-opener、open-note、variables-worker；构建不自动发布或导入设备 Store。
可复用库、SDK 与开发工具保留 `packages/<name>`，即使 private 或被 Bundle
引用也不迁入 bundles；编译出 bundled JS 不等于交付 IPAB Bundle。
以 npm 包交付的可执行应用放在 `apps/<name>`，当前为 CLI。
templates、skills、examples 保持各自专用布局，不因能构建 Bundle 自动变为
code workspace。新增或移动成员须同步 pnpm workspace／锁文件 links、跨包路径、
Turbo 输入、测试夹具、clean 范围与 Markdown 文档，保留两层目录及共享
TypeScript／Vitest／lint 门禁；包名、private 和 npm 发布范围不因目录变化而改变。
详细贡献规则见 [Workspace](../CONTRIBUTING.md#workspace)。

2026-11-28 onboarding 实施协议优先于下文旧 Pointer/Swarm 记录：
组织标识是稳定 `/v1/{scope}/{configVariable}` HTTPS URL，不再是 descriptor CID。
Scope 持唯一 Owner；所有 Variable 公开读，写由 Owner 或无过期准确 ID certificate
及 subject 请求签名授权。Scope DO 原子协调内容 CID CAS（允许 ABA）与不可逆
freeze/delete，删除 ID 墓碑不复活。2026-11-30 Variable HTTP 正文直接返回 value，
内容 CID 放入 ETag，客户端校验 ETag 并保留 If-Match CAS；不返回生命周期，
freeze 后读正常／写 423，delete 返回 204。客户端与 Worker 须协调升级。
State v3 的 names／registrations 是独立 DAG-CBOR CID roots，旧 inline
v2 保持可读，
后续发布写 v3；当前仍全量读取和缓存两索引，不宣称分片或按需读取。
Config v2 只含组织资料、HEAD/epoch 和 {publicKey,memberId} 目录，成员上限
256（含 Owner）。Member Variable 保存身份／Profile ID／加密授权包，
只授 Owner 写；Profile 仍只授本人写，成员证书准确绑定 HEAD／本人 Profile。
成员资料通过公开 HTTPS 在私网接入前读取，按最多 16 并发分批，失败等在途批次完成。
旧 inline Config
v1 可读，Owner 审批／成员移除时通过持久 journal 分配成员记录并升级；
授权包生成须先持久化，再分配新记录，最后发布目录，避免重试随机密文变化或混合 epoch。
仍保留 64 KiB value 和 Scope 的 4096 次生命周期分配限制，不自动部署或提高门槛。
共享 State 的本机 SQLite 查询投影按账号与稳定配置 URL 隔离，Names 与共享
registrations 分表，并绑定已验证 State CID、HEAD、成员身份及 epoch。
State 未变化时只更新来源记录；变化时同事务替换该 Swarm 的映射与 checkpoint。
查询沿用 HEAD 缓存 TTL／强制刷新与验证规则，不成为发布写入的真值来源；
名称仍按 JavaScript 小写后的字面子串检索，不下载 Bundle metadata 或正文。
Request 是本机持久自包含签名文件，独立 X25519 key 与 Kubo PeerID 持钥绑定；
创建 Request 不要求输入或预先校验 Owner 指纹；输出指纹供用户通过第二可信渠道
核对后手工发送文件，既有 Request 仍绑定原 Owner。无 Invite/Response/Join。
`ipab doctor` 固定只读
诊断全部设备资源；`ipab doctor --fix --yes` 授权补齐缺失程序／HOME 身份及
健康 Kubo 的 `^0.43.2` 稳定兼容升级，不接触 daemon，官方归档自动缓存。
不提供 setup 兼容执行、归档来源或诊断范围配置；正常使用按 Swarm 懒接入独立节点和内容源。
Kubo
0.43.2 使用受保护 repo/key/ports、后台常驻；私网 Pivot 网络，不部署、不登录自启，
绝不管理既有共享 daemon。成员减少先 freeze，收集最终 State 和历史发布中的
Artifact value/previous、App source 字符串依赖闭包，在旧网下载/保留并持久记录，
再新 HEAD/key/epoch 与剩余包，同 URL 发布配置、删除旧 profile/HEAD 及替换的 Member 记录。
持久 Owner-only resume 在新网提供完全相同的闭包；无内容加密、Owner 恢复或旧协议
fallback；旧 HOME/Store 不自动清理。完整协议见 [onboarding.md](onboarding.md)。

2026-11-28 Bundle 协议有意拆分，无旧 profile 或迁移 fallback：
此限制只针对旧 Bundle
manifest／类型 profile；保留无 manifest 项目的新协议源码默认生成，
以及不解析 Bundle 的独立 ipab-template.json v1 映射功能。
`.bundle.yaml` 只允许必填非空 `title`、可选 `description`（缺省 `""`）、
必填安全相对文件路径字符串 `entry` 和 `type`。`type` 引用 Bundle 内纯类型文件，
通常为 `.bundle-type.yaml`，只允许必填合法 MIME `contentType` 和可选 JSON
Schema。
类型 CID 只编码纯类型对象（canonical DAG-CBOR / SHA-256 /
CIDv1），不含实例名称、
描述或任何路径；入口位置由 manifest 决定。App、Template、Check、Worker、Viewer、
源码与 supportedSchemas 均使用此拆分。重新构建旧内部内容并显式更新 pin/register；
不自动删除设备 Store、swarm 或旧保留记录。pin 元数据用实例 `title`
和准确类型 CID，
不再伪造 `typeName`。类型 block 保留 inclusive 1
MiB 硬上限、缺省 schema 与 true 区别、
原 Draft 2020-12 语义、完整性及取消预算。

2026-11-26 MVP 有意迁移（优先于下文旧行为记录）：根 `ipab build` 只做通用
配方组装，App 编译／元数据／支持类型／源码由显式项目 `prepareApp` 工具准备。
共享 Names 在单个 HEAD 的 CID-linked DAG-CBOR 快照中；账号 HOME 单一密钥，
owner 直接签名，member 使用 owner 签发且绑定 service/variable 的证书。
最新确认的
`origin/main:docs/pointers-service.md`（ab24887）覆盖早期临时管理授权：
CLI 使用 HOME 中受保护且显式绑定 origin 的 pointers.service/apiKey；
API key 仅安全 STDIN 设置、查询掩码，仅用于 POST 创建，不用于 GET/PUT。
创建使用 owner 持钥签名、服务随机 ID 和持久恢复记录；没有旧管理面 fallback。
已集成 d39cddd 的 canonical requestSigningMessage / certificateSigningMessage；
Worker 与 CLI 共用同一份编码器，成员证书 v2 绑定 service/pointerId/owner/member。Kubo
bridge 只提供／pin 内容，
不恢复 Store RPC backend，不管理部署。决定与迁移见
[mvp-implementation.md](mvp-implementation.md)。

共享 Name 引用使用
`ipab://ENCODED_CONFIG_URL_OR_ALIAS/PATH`，authority 保持大小写，
显式 URI swarm 优先；`ipab:///PATH` 按 `--swarm`、`swarm.default` 选择。
空 URI Name 保留并恒定绑定同一验证 HEAD 快照的 root State CID（不是
publication CID），支持 `ipab:///` 与显式域根 URI；不写入 Names 表，
publish 仍要求非空合法 Name。根 pin 按空 Name 持久跟随 State，复用普通
订阅的保留／刷新／unpin 语义；旧非 Bundle State 不隐式升级。
不再支持 `name:PATH`；完全忽略
`IPAB_SWARM`，不用于选择 Swarm，也不因其存在而报错。
搜索普通输出优先使用本机别名，
无别名时使用完整配置 URL；JSON reference 始终使用稳定配置 URL 和
按段编码路径的完整 URI，不使用本机别名生成跨设备引用。

本仓库是 IPAB（InterPlanetary Artifact Bench）的独立工程 workspace。
项目愿景与使用场景见 [VISION.md](../VISION.md)，不代表当前已实现能力。
当前 `apps/cli` 已实现确认的 CLI、Node 子进程 profile、独立 IPC Space context、
本地元数据及 Store owner 协调。普通 App argv/stdio 取代早期单 CID Task 输入；
关联管理叫 register，不是 apps；open 不提供临时应用覆盖。
Content Bundle 与 Store 已迁入 `packages/bundle` 和 `packages/ipfs-store`，
名称为 `@ipab/bundle` 与 `@ipab/ipfs-store`；CLI 和 Bundle 使用
`workspace:*` 引用 Store。`@ipab/bundle-builder` 同属 npm 交付项；
Schema 编码与校验仍在统一的 Bundle runtime，已移除专用 Schema Bundle Builder。
五个 code 成员显式登记 npm 交付，Bundle、Builder、CLI 已发布
`0.1.0-rc.5`；Web App 已发布 rc.2；
Store 因交付源码未变化继续复用已发布的 rc.2。`@ipab/web-app`
是本机浏览器桥接框架。
`@ipab/bundle-viewer` 为 private React 同构封装，通过 Web App 的显式
renderFrontend hook 渲染真实内容并 hydration；标准数据式模板位于
templates/bundle-viewer，当前通过目录／CAR／CID 选择，不新增内置快捷名。
一个共享 React component callback 负责视图，准确完整类型定义仍须声明；
不自动兼容旧 DOM renderer／browser Task，不迁移旧 aliases 或文件 watch CLI。
本地链接同构组件时，模板 Node prebuild 须将 react/react-dom alias 到生成项目
的同一实例，Vite 保持 resolve.dedupe；相同版本不等于同一 hooks runtime。
发布前 pnpm 安装 smoke 只验证五个交付 tarball 安装、JS 入口加载与 CLI 版本；
Viewer 的 App 构建、内容 SSR 和连接关闭由成员业务测试覆盖，不在安装 smoke 重复。
外部 devtool `@silvermoon-work/devtool.package-smoke`（托管于
`silvermoon-work/devtools`）负责通用 pnpm 打包／隔离安装／清理，
根 test-package-smoke 调用其 CLI，scripts/package-smoke.mjs 负责项目特有验证。
Store 的 ipfs-access/ipfs-payload 基础依赖仍使用原发布包，未迁入本仓库。
private `@ipab/variables-worker` 是 swarm root
pointer 服务：POST 创建服务端随机 ID，
GET／PUT 按 ID 读取和 CAS 更新 root；每个 pointer 一个 Durable Object。
API key 只允许创建，owner Ed25519 直接签名或 owner 签发的 member 证书授权
日常读写；请求绑定服务 origin、pointer ID、nonce、时间戳与 CAS／幂等参数。
旧具名变量、管理面与成员 CA 委托接口已移除；目标契约见
docs/pointers-service.md。服务尚未接入完整 CLI 入群与同步流程，不进入 npm 交付。
测试在 Node 中以内存 DurableObjectState 运行 Worker 路由与 DO，
`cloudflare:workers` 由共享 Vitest 配置别名到测试桩；不启动 workerd。
private `@ipab/check-spec` 迁入 okr-agent 的 MIT React 定义查看器；
`bundles/check-viewer` 由 bundle-viewer 模板初始化，为独立 private App。
Check 类型入口 check.yaml，instructions 为正文或显式 {path} Markdown 引用；
其他文档保持内联。Node prepareData 完成参数 Schema／唯一性检查与有界资源加载，
SSR／hydration 共用展开数据；浏览器使用构建期生成的静态 AJV 形状校验器，
不启用 unsafe-eval。examples/check-spec 是显式转换示例，不自动迁移旧文档。
Bundle Viewer 新增显式 folder 与 contentCid 互斥本地输入；
模板／Check App 接受 --folder PATH，页面约每秒请求受限 revision/chunk 方法，
有界重读并复核 .bundle.yaml／引用的类型文件／entry／被引用资源，不导入 Store、不全目录扫描。
更新复用 React，错误隐藏旧视图并自动恢复；Check App 保留有效 checkpoint ID，
删除 ID 回总览。CID 模式一次加载不变；关闭停止连接／计时／读取。
Viewer 单参数 source 接受现有目录或准确 CID，--folder 保留消歧。
private `@ipab/check-sdk` 与显式 `templates/check` 提供新 IPAB Check 作者接口；
全局 JSON Schema/typed parse、单步或有序数组、同次前序 outputOf，不迁入旧
Task Protocol。STDIN 单 JSON 值最多 1 MiB；结果固定 result.json，当前步骤、
pass 与非空 problems:{code,context}，不自动发布成功 output 或输入。
可信 prebuild 从同一份定义生成现有 Check Spec 类型的 model，作为实际
resources/check/ UnixFS 子 Bundle 内嵌，resources/check-model.json 保存准确
CID；运行先复核 model 再检查，结果 check/ 直接链接原 DAG，不计算 Markdown
闭包。业务失败正常提交，异常／取消／无效输入不提交。仅嵌套资源文件末段
.bundle.yaml 和 .bundle-type.yaml 可突破隐藏资源限制；其他隐藏文件／目录仍拒绝。
App context.resolvePin 与对应 IPC 已移除。共享引用通过现有 inspectBundle
解析为准确 CID；只有 Viewer 目录模式更新。
根 build 只生成 App/source
CAR，不导入 Store；App 源码快照排除自身 .turbo／coverage。
该 Node runtime 不是沙箱，不宣称隔离不可信程序。

## Engineering

- `bundles/testcase-template` is a private standard data-only Template Bundle
  workspace. Reuse the `templates/check` type and existing Template renderer;
  never install or run hooks while rendering. Its output is a private
  `test/<name>` source workspace, not a runnable Bundle yet. Building that
  source explicitly produces a local Test Case Content Bundle directory and CAR
  using `@ipab/testlab/case` and the shared Builder. Execution remains an
  explicit trusted Testlab operation on the directory; build/check must not
  start Docker or import assertion modules. `test/shell-smoke` is the first
  actual rendered package. Include `test/*` in workspace discovery, tooling and
  clean/cache scopes; keep source tracked and dist/reports ignored.

- `bundles/testcase-viewer` is a private read-only App Bundle for Testlab cases.
  Reuse `@ipab/testlab/case` for the exact type and semantic validation; never
  execute/import case assertion modules or shell commands while viewing them.
  Build App/source CARs without import, registration or publication. The runner
  remains a separate developer tool, not an App Bundle.

- `packages/testlab` is a private reusable devtool with ordinary Vitest APIs and
  explicitly trusted local YAML test-case Content Bundle execution. Preserve
  native per-client persistent shells separately from independent `exec`,
  bounded host assertion workers, deterministic code-based failure reports and
  scoped cleanup. Natural-language intent never overrides a failed code
  assertion. Topologies contain only declared clients and overlapping network
  memberships; scenarios own Swarm identities, authorization and Pivot
  configuration. Preserve per-client isolated service bridges,
  forwarding-disabled containers, trusted local TLS and the canonical Variables
  origin. Image preparation is the explicit online phase; lifecycle/tests never
  implicitly install or pull. Full tests require prepared Linux Docker and fail
  when unavailable; unit/mock remain the daily CI selection. Its new scripts use
  the standard same-name Node entry interface without refactoring existing
  direct-tooling members.

- 普通命令对已初始化状态和既有身份／凭据按需读写，不做全目录扫描或
  ACL／mode 权限预检；操作系统拒绝访问时明确报错。保留必要的文件类型、
  格式、签名、CID 和节点身份校验。新建状态与凭据仍设置私有权限；
  全量状态及安装权限检查由首次初始化和显式 `ipab doctor` 执行，
  不把每个子命令当作设备诊断命令。

- Standard Open App v1 is defined in [Open App](open-app.md); the optional
  private `@ipab/open-sdk` and `bundles/open-note` are not npm deliverables. App
  → Editors → Formats share model definitions and Actions but isolate each
  Session. Dispatch uses exact complete type CIDs; duplicate matches fail.
  Generate App support declarations from Format definitions through explicit
  `prepareApp({ supportedTypes })`, exclusive with config supportedSchemas
  paths; runtime startup verifies equality against the App's actual type
  declaration. Preserve input format, metadata and unchanged UnixFS file links.
  Read-only Formats reject writes; migration is not implied by supporting
  multiple types. Checkpoints preserve ordered snapshots and are execution-owner
  retained until process end; final history takes ownership before temporary
  release. No history means no durable result promise; explicit pin is
  independent. No automatic publish, Name write or GC. `beginOpenSession` opts
  into explicit IPC `submitBundleResult`; no Finish, cancellation or abnormal
  exit has no successful output. Ordinary App output/stdio and lower
  startOpenApp remain compatible. `@ipab/bundle/open` owns the independent
  versioned Descriptor; it is discovery, not the result. All requested
  interfaces must listen before emission. Reuse Web App's opaque frame and typed
  handler contract; bind loopback/random ports, enforce Host/Origin checks and
  explicit MCP exposure. Stateless official MCP request servers share the
  Session, not model instances per request. Await real response lifetime; Finish
  flushes the initiating reply before service cleanup. Signal/Close is not
  Finish; closing a tab does not stop MCP. Open Note builds
  App/source/two-format content CARs without import or publication, shares
  Actions across editable Web/MCP, and includes explicit
  Checkpoint/Finish/Cancel. Keep `.gitignore` protecting build/test state from
  source snapshots. Actual HTTP and App execution tests remain release-e2e;
  unit/mock alone enter daily CI. Trial commands isolate both CLI state and
  TASK_CONTENT_CONFIG and clean only created paths/processes.

- private `bundles/cf-tools` builds two ordinary Node App CARs,
  cf-local/cf-deploy. Their shared bootstrap installs the embedded locked pnpm
  payload per App CID, platform/architecture/exact Node version; ready caches
  are trusted without content revalidation. `--reinstall` uses fresh staging and
  preserves application state. Installation holds an exclusive SQLite
  rollback-journal transaction; running instances hold shared read transactions,
  allowing concurrent normal runs but rejecting reinstall while in use. Process
  termination releases locks automatically. Exact locally installed payload
  packageManager is required; no automatic pnpm download/version switching or
  global policy edits. Payload enables pnpm's global virtual store to share
  dependencies and avoid Windows native-executable path-length failures. Worker
  CARs are built by variables-worker from wrangler.toml's portable contract,
  excluding instance configuration and secrets. cf-deploy defaults to dry-run;
  only the App's explicit `--deploy` flag enables remote writes. Builds never
  touch the device Store. Real startup/install smoke is release-e2e, not CI
  mock. cf-tools reuses the workspace CLI's built App definition/context
  declarations and Pointer operator's protected-file helper; no new
  runtime/profile is added.

- 使用根 `.node-version` 的准确开发 Node 和 `packageManager` 的准确 pnpm。
- workspace 为 `apps/*`、`bundles/*`、`packages/*` 与
  `test/*`；共享依赖使用 catalog，内部依赖使用
  `workspace:*`。
- 根包 private，五个 code 成员是单包 npm 交付项，声明 deliverable.yaml 和
  真实 lint-package；验证执行实际业务源码／测试和全部 tarball 安装。
- 沿用参考工程的 Turbo 依赖顺序与缓存，根目录统一执行 ESLint/Prettier。
- 根 lint 的 Turbo 单任务必须包含全仓库输入和所有 code 成员的构建声明，
  不用 ESLint 单文件缓存绕过跨文件类型依赖；format-check 使用内容缓存。
  CLI 测试夹具先取消并等待自身进程树及同进程 execute 结束，再关闭 State、
  释放 Store／删除状态。
- .gitattributes 固定文本文件以 LF 检出，与 Prettier 一致；不依赖本机 core.autocrlf。
- TypeScript strict 与 type-aware lint 覆盖所有成员源码和测试。
- 根 typecheck 显式检查共享 TypeScript 配置；成员必须声明自己的 typecheck。
- Vitest 在每个 code package 的 cwd 中以
  `--root . --config ../../vitest.config.ts` 运行。
- 全部四项覆盖率门槛为 90%，包含未测试源码，失败必须传播。
- 提交前执行 `pnpm check`；局部验证使用成员命令或 Turbo filter。
- 日常 PR/main 的 `pnpm check-ci` 与本地 `pnpm check` 只跑 unit/mock，
  保留静态 build/typecheck/lint/format 和包检查，不跑 E2E、不生成部分覆盖率。
  成员以 `(unit or mock) and !release-e2e` 显式白名单选测试；
  每个用例或 suite 必须分类，未分类的新测试不能自动混入 CI。
  隔离解析、组件、内存 CAR、本地文件适配器可标 unit；
  真正替换外部执行／服务／存储端口的测试可标 mock，spy 后真实执行不算 mock。
  真实编译构建链、启动构建结果／CLI 子进程、App exec/open、
  HTTP 服务、Store／SQLite 持久保留与恢复等集成测试必须标 release-e2e，
  不按快慢挑选。混合文件逐用例分类，不为提速删断言、加 skip 或提高 timeout。
  发布前 `pnpm check-release` 独立执行全部静态检查、未过滤的完整 test-coverage
  及四项 90% 门槛、包检查和真实安装 smoke。门禁详情见 CONTRIBUTING.md。
  远端 Release validation 在三个 Node 环境中分别以独立 runner 执行 `cli`、
  `workspace`、`testlab` 三个互斥且穷尽的包分组：CLI 与 Testlab 各自执行完整
  覆盖率／E2E，其余成员由 workspace 执行完整覆盖率并承担全部静态检查及安装
  smoke；只有 Testlab 分组准备 Docker。保留每个 Node 的全部用例和每包门槛，
  九个组合全部成功才通过聚合门禁，不依赖其他 workflow 或旧 SHA 的成功。
  不提高单 runner 内的测试并发，本地 check-release 的完整范围和执行方式不变。
- 当前设备的 registry 由设备配置决定，不在仓库中写镜像或凭据。
- Cloudflare Worker 成员保留 `wrangler.toml`／DO 迁移与空的管理公钥占位，
  不提交个人域名、线上实例地址或 `.dev.vars`／`.keys` 私钥材料。
- 只在实际交付成员声明 `lint-package: publint --strict`，根通过 Turbo 调用。
- 不复制参考工程的业务包、历史生命周期记录、发布授权或个人配置。
- 新成员 minimum engines.node 为 22.20.0，所有适用成员保持同一 minimum；
  不自动提高消费者最低环境。
- 迁入包保留原 MIT LICENSE、CID／协议与存储协调标识。private workspace
  使用统一的开发最低环境，旧发布包的消费者最低环境不变。
- Store 的 node:test 测试已改用 Vitest 的 test/onTestFinished/afterAll 和
  fake timers，保留本地存储与 Gateway 业务断言。已移除 Kubo RPC 后端及其
  专用测试；不访问共享 daemon 管理接口。
- 成员的工具转发直接使用 tsc、Vitest、publint，不添加同名包装文件；
  特有构建逻辑才保留 Node 脚本，失败必须传播。标准接口差异见下。
- 运行时／CLI 边界、准确 App Schema 和保留策略见 docs/design-overview.md
  与 docs/reference.md。日常运行只删除自身创建的运行文件，不清空共享 Store
  或请求 daemon GC。显式 store gc 仅对当前协调式本地 Store 回收未受保护
  block，保留全部参与者引用、pin、未完成操作和导入；不解除 pin、不自动
  GC。store usage 按 block 文件字节统计缓存及递归 pin 的 CIDv1 去重并集，
  不含元数据／暂存文件／文件系统开销；两项均拒绝源适配器。
  Store 始终本地，仅可选只读 HTTP Gateway；CLI store.gateway、
  --store-gateway、IPAB_STORE_GATEWAY 覆盖上游但不改变 dataDir／保留。
  Store RPC／backend:kubo 已移除，旧配置和旧保留记录不自动迁移或解除；
  仅 config reset store.rpc 保留移除旧配置的显式入口。
- 当前 Bundle 协议见 packages/bundle/README.md：.bundle.yaml 是实例 manifest，
  包含必填 title、缺省为空的 description，以及必填 entry/type 文件路径。
  引用的纯类型文件只包含必填 contentType 与可选 schema；
  contentType 接受合法 MIME，defaultValue 和旧嵌套 entry profile 均拒绝；
  必需文件不得互相重叠或碰撞控制文件。schema 使用标准 JSON Schema Draft
  2020-12，
  缺省 $schema 即该版本，不注入声明或改写 schema 字面值，不应用默认值或强制类型转换。
  省略 schema 与显式 true 的类型 CID 不同；非结构化 MIME 的 schema 仍检查合法性，
  但入口只查字节／完整性，报告 unsupported，不声称已验证数据。
  Ajv2020 检查 Draft meta schema，TypeBox Check 解释器验证数据，不生成代码。
  共享 charge/depth 不提供 ECMA regex 的硬 CPU／时间界限，不宣称 Schema 沙箱。
  `text/markdown` 入口只解析开头 `---` YAML frontmatter 对象并校验，
  缺省／空块为 `{}`，正文保留原字节，不解析链接；整个文件须有效 UTF-8
  且受入口字节预算约束。实际入口由作者或 Template
  Bundle 提供，不从 Schema 生成。
  examples/agent-skill 提供 SKILL.md 完整类型定义与资源示例，标准 minLength/
  maxLength/pattern 校验 ASCII 小写名称与长度，拒绝未知字段；目录匹配与描述质量等
  语义由消费端检查，不注册 builtin 或自动加载／执行 Skill。当前仍要求完整 entry。
  纯类型对象编码为 CIDv1/DAG-CBOR/SHA-256 block，最多 1 MiB（含边界），不分块。
  $defs、本地 JSON Pointer／anchor 引用在类型 schema 文档内封闭；
  不解析外部 Schema，不读取或执行扩展关键字，未知关键字仅作 annotation。
  Schema 只约束入口数据，不约束其他资源；不支持 x-content-ref 或递归内容
  依赖校验，业务依赖交给 App。全部资源仍须通过存储完整性与路径检查。
  Builder 固定 UnixFS/CAR 参数，直接从定义计算类型 block 并纳入内容 CAR；
  不 graft 目录、不读取外部 Schema，保留内容根即可再生类型 block。
  CLI bundle build/inspect 支持本地定义、单根 CAR 和 CID；bundle init 已移除；
  `templates render TEMPLATE NAME [DIR]` 通过通用 Template
  Bundle 创建项目或内容。build --schema-only
  生成单 block 类型 CAR。两种构建共用 bundle.outputDir，默认根 dist；
  .bundle-ignore 使用 gitignore 风格且自身不打包，初始化写入 /dist/。
  本次输出与活跃默认输出目录不能成为输入，忽略 manifest/类型文件/入口须失败；
  只清理自身临时文件，产物替换须 --replace，不覆盖源码或非普通文件。
- `templates render TEMPLATE NAME [DIR]` 使用显式通用 Template
  Bundle，无默认模板；Node 模板创建普通
  private TypeScript npm package；参数遵循模板声明，不额外限制 npm 包名；
  根 build [DIR] 默认严格执行项目本地 tsc、esbuild self-contained Node CJS、
  新建自有 staging、再调用内部通用 Bundle Builder 输出默认 dist/app.car。
  ipab.yaml 是注释式规范配置，旧 ipab.json 仅在 YAML 缺省时兼容，二者并存拒绝；
  严格数据解析拒绝重复键／未知字段／非法类型，默认模式不加载 JS 或执行 hooks。
  模板可用默认值并展示 icon 路径、name/description i18n、author/license 和
  supportedSchemas；可选示例仅注释，不创建虚构文件或空目录占位。
  配置声明 src/ 下的 .ts 入口、明确 assets/ 非隐藏资源文件和 app 元数据覆盖；
  入口必须被 tsconfig 实际检查。只允许 Node
  builtin 外置；默认模式不安装依赖或执行 npm
  hooks／JS 配置／App，显式 ipab-prebuild 的可信项目执行规则见下，不 pin。
  CLI 默认将构建 CAR 导入当前 Store，
  --no-import 关闭导入；Node／Web App 模板声明已发布的准确 @ipab/cli 开发依赖，
  pnpm-workspace.yaml 仅允许 esbuild 安装脚本，安装后可直接构建；
  未发布 CLI 开发仍可显式替换为本地链接。输出限项目 dist/ 内或项目外，不穿过符号链接。
  `builtin://schema/node-app.v1`
  离线解析完整 appSchema；`binding set/rm/resolve`
  可接受此只读 builtin URI，
  持久化准确 CID，不能用作任意 App 执行目标。App 定义集中在 app-definition.ts，
  name/version/entry 必填，description 默认空，author/license/icon/i18n 可选；
  supportedSchemas 可选路径声明单个 resources/ 普通 CAR，省略没有 open 支持类型；
  声明时所有执行（含 exec）前校验非空、多根、全 roots 单 block 完整 Bundle
  Schema 定义，CIDv1/DAG-CBOR/SHA-256／canonical／Schema 全部验证。
  拒绝缺 root、重复 roots／records、额外 blocks、坏 hash／路径、控制文件或
  entry 碰撞，复用现有资源和聚合 work／深度预算。build 读取顶层
  supportedSchemas: []（旧省略视为空）明确选择 schemas/ 非隐藏 .json 普通文件，
  无 glob／扫描／符号链接；严格 JSON 纯类型对象，不是 manifest 或裸 Schema。按实际 CID
  去重排序并生成 resources/supported-schemas.car 和 app.json 字段，空源列表不生成。
  app 不得覆盖生成的 entry/supportedSchemas。通用 Builder／import 对嵌套 CAR
  保持不透明，不 graft 类型依赖；永不自动导入、注册、pin 或 retain 嵌套 roots。
  外层 App 保留其嵌套文件字节，不保证内部块独立可寻址。open 在唯一 App load
  后、spawn 前要求输入 schemaKey 准确在 roots 中，否则明确失败；exec 不根据声明
  改写／解析 argv 或匹配输入。register 仅操作 Swarm，省略 --swarm 使用保存的默认
  Swarm，无选择则明确报错；显式 --swarm 读写共享注册表，
  可重复指定多个，逐个提交并显式报告部分完成，不承诺跨 Swarm 原子性。
  Open 仅查询内容 URI 的 Swarm > 显式 --swarm > 保存默认，无选择则明确报错，
  不查询本机关联或其他 Swarm，已登记关联失败绝不回退。
  旧本机 registrations 表原样改名为 legacy_user_registrations 并提示归档位置，
  不自动上传／删除、不作为活动关联；用户审查后显式 register set 到目标 Swarm。
  注册表是 Meta.registryPath 下到准确 App CID 的 Names 映射，固定内容 CID argv，
  不接受自定义关联 argv，关联不证明声明。Names 发布和成员移除保留
  共享注册表及其 App/source 历史依赖闭包。
  新 App 纯类型 CID 为 bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm，
  builtin 指向新身份，不静默接受旧身份；须重建并显式更新 pin/register。
  profile/runtime 已移除，完整类型 CID 确定 Node 合约。元数据不得改共享定义，
  SemVer／Intl locale tag／非空白／icon 存在检查在 App 专用层，license 只声明，
  不提供 DRM 或控制读写执行。准确新 CID 和有意迁移说明见 docs/reference.md。
  下层 bundle build/inspect/import 永不编译；import 显式验证自足单根 CAR，
  复用 Store put 保存原始 block，不 pin／retain，不执行 App／GC 或启动 daemon；
  导入失败保留 CAR、不回滚共享 block；构建失败只清理本次 staging／临时 CAR，
  不打包或删除旧 staging。完整公共接口与资源路径见 docs/reference.md。
- App build 默认生成独立 `<output-name>.source.car`；`build.includeSource`
  配置默认 true，项目工具的 `includeSource` 选项优先覆盖。
  项目 `.bundle.yaml` 引用源码类型文件，内置模板生成以 package.json 为入口的
  IPAB App
  Source；项目没有 manifest 时只在源码快照中生成新拆分协议的默认 manifest／类型文件，
  不修改项目。已有 manifest 必须严格校验，不接受旧 Bundle
  profile 或补缺失类型文件。
  源码按项目内嵌套 .gitignore 选择，包含未跟踪内容，不读取机器全局规则；
  强制排除 .git、node_modules、根 dist、活跃输出目录、两个输出和自有 staging。
  快照受 Bundle 预算限制，构建前后核对文件与字节，变化失败；
  符号链接、忽略定义／入口／显式构建输入失败。启用时 App 保留 source:{cid}，
  并在 source/ 挂入准确的源码 DAG；导入或递归保留 App 即包含源码块。
  不把 CAR 文件作为不透明资源内嵌。两个产物分别原子提交，不承诺
  跨文件事务或任意环境可复现；关闭不删除既有源码产物。新增 source 改变 App
  类型身份，旧包须重建并显式更新 pin/register，不能静默接受旧类型。
- `templates render TEMPLATE NAME [DIR]`
  支持 node、web-app 或显式本地目录，Bundle 使用拆分协议；
  无 `.bundle.yaml` 的显式本地目录仍可使用独立 `ipab-template.json` v1
  source/target/render 映射，不运行脚本或安装模板依赖。
  有 manifest 时严格走 Bundle 校验，非法／旧 manifest 不降级到映射。
  默认 Node 编译不变；显式 `build.strategy=ipab-prebuild` 执行可信项目代码，
  先按 typecheck 配置运行严格本地 tsc，再调用准确 npm/pnpm 的指定 script，
  只调用 scripts.ipab-prebuild，不回调 scripts.build，也不运行额外 lifecycle
  hooks
  或让 pnpm 自动下载／切换版本。项目 build 脚本先 prepare 再运行通用 ipab
  build。
  未声明 packageManager 时优先沿用 npm_execpath 标识的 npm/pnpm，
  没有上下文才使用 npm；明确声明始终优先并校验准确版本。
  钩子只写本次 `IPAB_BUILD_DIR`，不得清除
  `IPAB_BUILD_CHAIN` 后递归构建；IPAB 从新产物组装并保留原程序字节。
  入口必须为有效 UTF-8 Node CJS，只解析不执行，不将 ESM 原文冒充 CJS；
  Bundle 仍只有 resources/app.cjs 一个 Node 运行入口，资源从明确选中的产物路径收集。
  流错误、诊断抛错或取消须停止本次钩子进程树并等待关闭，失败不替换旧 CAR。
  模板源码位于 templates/{node,web-app,check,bundle-viewer}，CLI 构建输出经过准确类型、
  完整性和渲染校验的四种 seed CAR，随包交付，仅用于新建 Swarm 首个 HEAD；
  运行时从 Swarm 读取普通模板，不重建或读取仓库源码，不执行安装 hooks。
  Web App 的全部来源始终显式提供 webAppDependency，私有 SDK 模板也显式提供依赖。
  Vite 只在项目构建期执行。
  框架提供宿主页／opaque iframe、显式方法及事件；不是 Node 安全沙箱，
  服务就绪后默认打开系统浏览器，openBrowser:false 关闭；
  框架保留的 App 参数 --no-open 优先禁止打开，打开失败报告 URL 并保留服务。
  不替换 IPAB 输出最终提交规则。协议与限制见 docs/reference.md 和框架 README。
- Template 新契约是专用 Content Bundle 数据，不是 App。完整 templateSchema
  用 encodeSchema 编码，离线类型 URI `builtin://schema/project-template.v1` 对应
  bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u；
  入口由 manifest.entry 指定，数据固定 version:1/root:project/render.suffix:.liquid。
  显式 node 通过所选 Swarm
  Meta.templatePath 解析；render 的 TEMPLATE 接受同类型本地目录、
  自足单根 CAR、准确 CID 或 IPAB URI，templateCid 返回准确内容身份。
  project/ 是输出布局，LiquidJS 渲染 .liquid 后去后缀，其他文件原字节复制，
  包括 binary/dotfiles；不做 HTML autoescape，json filter 负责 JSON 引号。
  name 为 render NAME 提供的 required
  string，description 为 string/default:""，可用 --description；
  额外参数由 repeatable --param KEY=VALUE 提供，string literal，其余 JSON。
  严格参数、路径／大小写碰撞、UTF8、字节／路径／渲染预算和取消校验；
  无 include/render/layout/file IO、自定义 JS filters、hooks 或 install。
  web-app 是预构建 Template
  Bundle；已有 manifest 的非法／旧 profile 或缺失类型文件明确失败，
  不能降级到独立映射。
- pin／publish 行为以本页 2026-11-30 内容命名／保留重设计和
  [命令参考](reference.md#pin-与共享名称) 为准。旧本机 names 不再生效；
  活动 CID／Name 订阅与原样归档 records 的 owner 都必须跳过临时执行／历史恢复。
  安装包 Skill 只作新 Swarm seed，不提供 runtime builtin block 源；
  独立内置类型 block 不伪装成 pin。
- history list 使用逐条记录显示完整 CID，argv 仅 join 空格后转义控制字符，
  不截断或用 pin 替代 CID。exec --log APP / open --log CONTENT 是按次调试开关，
  要求 history 开启；默认 stdio inherit，日志模式只接管 stdout/stderr，
  stdin 不记录。日志按完整执行 ID 保存在状态目录，show 只关联现存文件，
  删除历史先清理日志，失败保留记录供重试；不递归清除未知文件或触发 Store GC。

## Direct scripts and standard boundary

用户明确要求参考现有工程脚手架，并确认
“沿用当前项目的直接工具命令”。本仓库据此使用标准工具命令和根 check
的 fail-fast 链，不引入只为转发命令而存在的 `scripts/<same-name>.mjs`。

2026-11-26 用户确认使用已有跨平台 CLI 简化根脚本。check/check-ci/check-release
用 npm-run-all2 8.0.4 的 run-s 明确列出顺序、首项失败即停；
test-ci 直接调用 Turbo。成员直接运行 tsc、Vitest、publint；
删除对应薄包装及 runChecks，不在仓库重复实现通用执行器。
移除 scripts/lib 与重复的门禁接入测试及 test-tooling。
根 scripts 只保留 link-cli 和 package-smoke 项目验证；
成员中生成 CAR／AJV 等有实际项目逻辑的构建脚本保留。

这与标准 `AGENTS.md` 的固定同名脚本接口条款存在已知差异，
不是标准检查已通过或可删除标准条款的声明。标准文件完整保留；
项目选择只记录在本文件。不要通过修改标准或未来 Check 资产掩盖这一差异。

2026-11-26 用户确认日常 CI 只做 unit/mock，所有真实应用／构建执行及服务／
持久存储集成验证放到发布前。本地 check 同样是日常入口；
完整覆盖率与 E2E 门槛转由 check-release 强制执行，不降低四项 90% 门槛。
这也是对标准中根 check 全量验证位置的项目特定差异，不修改标准 AGENTS.md。

2026-11-28 实测确认 Windows 防火墙为每个**非回环**监听程序新建入站规则
（接受提示为 Allow，拒绝为 Block），因此每次安装拷到新 `kubo-bin` 路径的
`ipfs.exe` 都会再问一次并阻塞无人值守运行；只绑 `127.0.0.1` 完全不建规则。
`swarm.listen`（`IPAB_SWARM_LISTEN`）因此区分 `lan`（默认，绑 `0.0.0.0`，
供其他设备接入）与 `loopback`（只绑回环，仅广播回环地址）。同机多节点
release-e2e 必须用 `loopback`；已有 repo 保持创建时的绑定，不静默改绑。
该设置只影响 swarm 监听，API/Gateway 始终绑回环。
声明式协议、端口分配和重置规则不变。

## Node selection

2026-12-01 私网 Pivot 取代全成员 Peering 与 Routing.Type=none：
`swarm.pivot` / `IPAB_SWARM_PIVOT` 默认 false，本机自声明，不由 Owner 分配。
只有明确 `pivot:true` 的已批准 Profile 才进入 Bootstrap/StaticRelays；
旧地址记录不隐式升级为 relay。Pivot 发布当前 IPv4 快照及手动提示，普通节点
不自动发布接口或 reservation 地址。保留 swarm.key、FORCE_PNET 和回环管理 API。
使用 Kubo dual dhtserver/client；禁止公共 AutoConf/bootstrap/HTTP routing。
私网 AutoNAT 关闭，显式 public/private
reachability 是角色声明，不是公网可达证明。
relay/DHT/Bootstrap 属于启动参数，变更须验证身份后重启同一 repo；不重复轮询重启。
显式前台 `ipab daemon [--swarm URL_OR_ALIAS]` 管理已有节点，按 state-dir 单例，
定时拨号、成员校验、地址更新、失败冷却与恢复；取消释放锁但保留 Kubo。
Kubo 0.43.2
Bitswap 不保证有限 circuit-v2 流，不能宣称纯中继或跨 NAT 内容传输成功；
禁止用零／巨额 relay
limits 假装修复。真实同机测试只绑 loopback 并清理自己的 PID。

2026-12-01 rc.8 准备时重新读取
[官方 index](https://nodejs.org/dist/index.json) 与
[release schedule](https://raw.githubusercontent.com/nodejs/Release/main/schedule.json)，
选择最高稳定 LTS `26.14.0`（Lithium，v26 支持至 2029-04-30）。
同轮从官方 `v26.14.0/SHASUMS256.txt` 核对独立验证运行时，消费者最低环境仍为
22.20.0，不随开发 Node 升级。
2026-12-15 01:05 UTC 再次读取上述官方 index 与 schedule：
最高稳定 LTS 已为 `26.15.0`（Lithium，2026-12-07 发布），v26 仍支持至
2029-04-30。本轮开发 Node 同步至 `26.15.0`，消费者最低版本仍为 22.20.0。
更新 Node 时重新获取不超过一小时的新鲜证据；禁止用旧文档代替。
根兼容范围和 CI 矩阵参考原工程，不自动推导尚不存在的 code package 最低版本。

## Publishing

当前有只读手动 `release-validation.yaml` 和单包 `publish-npm.yaml` workflow，
全部 7 个内核包（`@ipab/app-protocol`、`@ipab/ipfs-store`、`@ipab/bundle`、
`@ipab/bundle-builder`、`@ipab/hub-protocol`、`@ipab/hub`、`@ipab/cli`）已登记
`deliverable.yaml`（`type: npm`），根保持 `private`。
**所有正式版与 RC 发布仅从专用 `release/*` 分支（如 `release/0.1.1`）执行，
绝不直接从 `main` 发布。**
发版从基线拉出独立 `release/<x.y.z>` 分支完成版本准备与缺陷修复；`release/*`
分支不合并回 `main`，修复按需选择性 `cherry-pick` 回 `main`。
`ci.yaml` 对 `main` 与 `release/*` 的 `push` / `pull_request`
均自动执行日常验证；
本地 `pre-push` hook 仅检查包含远端 `refs/heads/main` 更新的推送。
`release-validation.yaml` 仅允许从 `release/*` 分支对准确提交 SHA 手动触发
三环境完整验证（显式拒绝 `main` 及其他分支），核对
`inputs.sha === GITHUB_SHA === HEAD`
及 `origin/${GITHUB_REF_NAME}` 祖先关系，产生 `Release verification (v2)`；
各 workflow 自己传播矩阵失败。
发版过程中遇到任何 gate failure 都在 `release/<x.y.z>` 分支上修复并重新验证；
最终准确发布分支提交同时通过 `ci.yaml`（`release/*` `push`）与
`release-validation.yaml`（`release/*`）后，再推送准确 tag 逐包执行 Trusted
Publishing。
日常 `CI verification (v2)` 与旧 `Release verification (v1)` 不是完整发布证据。
Trusted Publisher 使用 `publish-npm.yaml` 和 `environment: npm`，允许直接
`npm publish`。
每包 `deliverable.yaml` 只声明 `type: npm`，tag 为准确 `@ipab/<包名>@<版本>`，
从同目录 `package.json` 派生，tag 后缀必须等于该包准确版本；
手动 `workflow_dispatch` 仅允许从 `release/*` 分支触发且始终 `--dry-run`，
显式拒绝 `main` 及其他分支。
RC 从 `rc.0` 连续增长，用 `rc` dist-tag；稳定版用
`latest`。发布前核对目标版本缺失、
全部 runtime/optional/peer 依赖已存在，registry 失败不代表缺失。
不复制原仓库的版本／SHA 授权，不自动发布、推 tag、修改已有 dist-tag 或上传远端产物。
仓库内共享门禁实现位于 `scripts/lib/publish-gate.mjs`（单元测试位于
`scripts/test/publish-gate.test.mjs`），全部 7 个交付包的 `prepublishOnly`
准确为
`node ../../scripts/lib/publish-gate.mjs check --workflow ci.yaml --workflow release-validation.yaml`。
重复 `--workflow` 为 AND：强制校验 `origin/release/*` 祖先关系、同仓库同完整
SHA 的最新 `ci.yaml`（`event=push`、`head_branch` 匹配 `^release/.+`）与
`release-validation.yaml`（`head_branch` 匹配 `^release/.+`）整体
`completed/success` 及 TOCTOU 复核；旧成功后的新 run/rerun 失败必须按失败处理，
不搜索历史成功替代。
`publish-npm.yaml` 在 checkout 后显式拉取
`+refs/heads/release/*:refs/remotes/origin/release/*`，通过
`node scripts/lib/publish-gate.mjs target --json` 选择唯一包，构建／lint 后由
native pnpm 目录发布执行真实 `prepublishOnly`
生命周期；不能发布 tarball 绕过钩子。
`PNPM_CONFIG_*` 传递 `public`/channel/`provenance`/dry-run 及官方 npm registry，
拒绝任何保存的
`NPM_TOKEN`/`NODE_AUTH_TOKEN`，不自动运行证据 workflow，不授权自动发版。

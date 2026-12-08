# 核心设计：IPAB System Console

对应 [Q01–Q10](../research-scope/Spec.md)，补充工程细节见
[Supplemental.md](./Supplemental.md)。本阶段交付设计，不宣称功能已实现或测试已运行。
基线为 `763c60c` 的代码摸底及截至 `744e0cf` 的 main 同步；实现前重新核对
M3-d 合入的实际 Built-in App 接口，不按本文猜测不存在的导出函数。

## Q01：随宿主交付、解析与升级

### 事实与决策

当前 [builtins.ts](../../../../apps/cli/src/builtins.ts) 只装载基础类型块，Pin
列表为空；现有模板／Skill CAR 是 seed，不能把它们描述成现成的运行时 App 源。
控制台复用 M3-d 的通用 `app.*.car`、只读 Pin、块源与保留名称解析管线。

- 新增 private `bundles/system-console`，生成标准 App CAR，
  CLI 将它作为 `dist/builtins/app.system-console.car` 随包交付。
- 本机保留名 `system-console` 优先于本地目录探测和远端解析；
  显式远端 URI 仍指远端内容，但不能重绑本机保留名或因此得到系统授权。
- `ipab exec system-console` 与 `session_exec({app:"system-console"})`
  经过同一解析及 App 校验。完整 CAR 必须支持资源、输入配置和依赖块的离线读取。
- 随包 CAR root 是身份权威，构建时校验 App 类型、root、入口与完整块闭包；
  运行时通过标准 CAR／Bundle 校验装载，损坏／缺失显式失败，不拉取远端同名替代。
- 内置 Pin 只读，不写每个远端 Swarm，不改变 template／Skill seed 语义，
  不引入自动发布或 npm 独立发布。运行副本与运行 owner 沿用宿主流程。
- 新 CLI 包的新 root 适用于新执行；旧执行保持启动时绑定的 grant 至退出。
  重启后不能复用旧 grant，旧 CID 的新执行不自动获得当前版本授信。

M3-d 尚未合入不是规格阶段阻塞，但为 implementation 的硬前置。
只在确认其通用管线合入 main 并 rebase 后实现接入，不在本工作项复制管线。

## Q02：受控宿主能力与精确 CID 身份

### 当前边界

[AppContext](../../../../apps/cli/src/context.ts) 仅暴露内容和输出 IPC；
[ContextHandler](../../../../apps/cli/src/ipc.ts) 按操作名派发；
CLI 经受保护的 DaemonClient 转发，App 不能借此获取 Bearer。
Daemon 的静态 MCP 工具是 Host 入口，不是普通 App 应获得的任意管理代理。

### 授权与传输

在 CLI 创建运行时，由可信宿主将最终解析、校验后的 App root 与当前包内
`system-console` root 比较，为匹配的执行创建不可由 App 传参指定的 grant：

```ts
type ConsoleGrant = {
  runId: string;
  appCid: string;
  permissions: readonly ("observe" | "close-session")[];
  generation: string;
};
```

- `observe` 来自内置精确身份。`close-session` 是单独列举的受控动作权限，
  不由 `observe` 推导；仅内置控制台授予确认流程入口，不是任意管理写权限。
  首版不增加第三方 CLI 授权 flag；以后可显式授权准确 CID，不做名称通配。
- 启动时创建 grant，`ContextHandler.close`／运行结束、Daemon 重启使其失效；
  grant 不持久化到 App、Descriptor、浏览器或环境变量。
- 新增窄接口 `AppContext.systemConsole`，普通 App 可发现“不具备能力”，
  但每次请求仍在宿主检查真实 grant；手工发送 IPC 不能绕过。
- IPC 操作使用 `consoleQuery`、`consoleRefresh`、`consoleClosePreview`、
  `consoleCloseCommit`，均不超过现有 32 字符限制。
  `ContextHandler` 注入带 caller grant 的处理器，不接收 App 自报 caller CID。
- 查询经现有 `/v1/runs/:runId/ipc` 认证通道到 Daemon；
  不增加公开无鉴权系统 API，不提供 URL、SQL、文件路径或 MCP tool 任意转发。
- 返回数据经严格 DTO 投影和脱敏；前端只经本 App Web 桥或 MCP App
  工具调用领域接口，不直接连接 Daemon 或读取 endpoint 文件。

错误具有稳定 code：`CONSOLE_FORBIDDEN`、`CONSOLE_UNAVAILABLE`、
`CONSOLE_INVALID_ARGUMENT`、`CONSOLE_STALE_TARGET`、
`CONSOLE_CONFIRMATION_EXPIRED`、`CONSOLE_LIMIT_EXCEEDED`。
采用仓库 HostError／IPC 错误通道，不把拒绝变成空列表成功。
Node App 非沙箱；精确身份阻止协议内冒充，不承诺隔离同用户恶意程序。

## Q03：独立 App 与 M2 双 UI

### 无远端业务输入的启动

`runMcpApp`／`runOpenApp` 要求输入 CID 并启用结果提交，不直接用于无编辑目标的
系统查看器。选用已有 `startOpenApp`、`createOpenSession`、
`defineMcpApp`／`createMcpAppServer` 组合，不改变 SDK 公共协议。

- 构建时生成小型只读 Console Config Content Bundle，放入 App 的资源子树，
  内容仅含 schemaVersion、title 等静态配置；build 记录其准确 root。
  它是真实可验证的 App 内置配置，不是远端输入或伪造用户编辑成果。
- Config 的 read-only Format 创建隔离 SDK Session；查询 Actions 调用
  注入的窄 ConsolePort，实时系统数据不写入配置模型、不伪装成持久 Bundle。
  Config CID 由资源树完整包含，避免 App root 自引用和编译循环。
- 不调用 `beginOpenSession`，不提交 Console Config 为用户成果；
  控制台 run 保持普通 exec 语义。其自身 revision 不代表被观察 Session 的 revision。
- `startOpenApp` 的 Descriptor 使用实际 App CID 和 Config CID，MCP／Web
  全部就绪后才发布。两者同时启动，共享查询／关闭服务实例和验证 schemas。
- SDK `createMcpAppServer` 使用 read-only Session，关闭默认写生命周期工具；
  控制台对其他 Session 的关闭使用独立领域工具，不混入自身 `finish`／`cancel`。

### 领域工具与界面

工具为 `console_overview`、`console_runs`、`console_session`、
`console_connections`、`console_storage`、`console_diagnostics`、
`console_refresh`、`console_close_preview`、`console_close_commit`。
参数是严格 schema，读取默认同时对 model／app 可见，close_commit
必须携带显式确认；不暴露 Session 任意 `callTool`。

UI 资源 `ui://ipab/system-console` 属于 App；
Daemon 固定 `ui://ipab/session-host` 只拉取／桥接资源。
浏览器使用 `connectMcpAppView` 及工具映射，不硬编码宿主前缀。
Web 使用 `runWebApp` 的 opaque frame 和类型化 handlers。
查询失败保留最后已知内容并标 stale，不将错误覆写为空列表。
UI 含概览、运行／Session、连接、存储、诊断五个视图，默认只读；
状态不只依赖颜色，关闭确认可用键盘操作并显示目标身份。
文本 Host 返回与 UI 相同的结构化 DTO 和简明摘要／Web URL。

## Q04：运行、Session、历史的组合视图

### 数据源与覆盖

| 来源                       | 现状                                                                  | 设计中的最小增补                                             |
| -------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------ |
| `DaemonService.activeRuns` | 有 record、owner、handler，未公开；准备完成即登记，record 初始 failed | 只读运行快照及明确 phase，不把初始 failed 暴露为活跃状态     |
| `RunRecord`／`listHistory` | 落库终态；列表缺 retention／日志；argv 不透明                         | 可选 inputCid、sessionOutcome、observedAt 元数据，旧字段兼容 |
| `SessionRegistry`          | starting／active／detached／closing／finished／crashed；有 runId      | 只读 snapshot 方法，不触发下游 discovery／reattach           |
| `listSessions`／持久文件   | 列表排除 finished，持久化同样排除 finished                            | 最终可解释元数据转入 history，不能依赖 Registry 永久保存     |

组合索引以 runId 为执行主键，sessionId 为关联；无 runId 的恢复 Session
独立列出，不猜测关联。返回 `coverage`，区分 Registry、当前 Daemon runs、
history；不承诺枚举不受本 Daemon 管理的任意 OS 进程。
history=false 的运行仍可见，退出后标明不会有历史记录，不秘密保留输出。

运行 phase 为 `prepared | running | finalizing`，终态仍使用现有
`succeeded | failed | cancelled`；prepared 不能冒充已启动进程。
CLI／Daemon managed runner 增加窄启动报告，记录真实 PID／启动时间；
旧 runner 无报告则 phase=prepared 且进程状态 unknown。

### 一致性

观察请求取得单调 `snapshotVersion` 与
`sampledAt`；跨 Store／Hub 来源不是全局事务，
每域保留自己的时间和 completeness。finalizing 记录保留至历史提交或确定失败，
避免 active
Map 删除与 history 写入间短暂消失；读时按 runId 去重并优先已确认终态。
历史落库失败明确显示错误，不能自动补成功历史。

Daemon 重启生成新 generation；Registry 的 pid 存活仅是证据之一，
lost IPC／不可重连标注为 degraded／unknown，不凭相同 PID 证明控制权。
旧 Session 保留其真实状态；不根据 Registry finished 推断输出成功。

## Q05：revision、Checkpoint 和未提交状态

现 Registry 的 `syncObservationsFromResult` 从经过路由的 structuredContent
更新 revision，只有名为 checkpoint 的成功结果进入列表；
CLI 心跳当前通常不携带 revision。Web 直连编辑不保证被 Registry 看见。

设计保留观察语义，并补齐标准 SDK 的类型化元数据报告：

- 为 AppContext 增加可选 `reportOpenSession`，只能更新当前执行自己的 Session，
  不能指定其他 runId／sessionId；不存在该能力的旧 Host／App 正常运行。
- SDK 在初始化、已提交模型变化、成功 save／checkpoint、finishing、
  finished／cancelled／closed 后按操作队列报告；checkpoint 需保留成功才记录。
- 元数据包含 `sequence`、revision、SDK status、inputCid、lastSavedRevision、
  dirty（与最近保存模型比较）、changedFromInput、checkpoint（可选）及 outcome。
  宿主记录 receivedAt；不接收 App 伪造的权威时间或用户模型／文件字节。
- sequence 单调，拒绝乱序／回退；同一 checkpoint 的 CID＋revision 幂等去重，
  保存时不把所有 deriveBundle 都猜成 checkpoint。
  兼容原路由观测来源，优先使用新报告并标 source。
- dirty=false 只表示当前模型与保存快照一致；`submitted=false`
  表示尚未获宿主最终确认，
  两者分别展示。回退到原内容可 dirty=false 且 revision 大于 0。
- `outputCid` 仅以宿主 finalize 后为 committed；
  SDK finish 返回 CID 是 candidate，不能被日志或 stdout 伪造为最终成果。
- 报告失败需 SDK
  diagnostic，并在控制台过期／unknown；不能回滚已经提交的编辑动作，
  也不能静默宣称最新。报告队列有界，关闭前有界 drain。

历史保存 sessionOutcome 和最后已确认快照，保持旧记录字段缺失为 unknown；
Checkpoint CID 历史列表只表示曾观测，不表示其仍被执行 owner 保护。

## Q06：单独受控的显式关闭

复用 SessionRegistry.closeSession 的业务链路，但必须收紧成功判定。
现实现的 `saved=effectiveSave` 是请求口径，CLI 分支可能等待很短时间即 finished；
新控制台不可将此直接视为完成。控制台与现有 CLI／MCP 共享修正后的真实结果，
旧调用参数保持兼容。

### 两步协议

1. `console_close_preview` 取得 target sessionId、runId、appCid、origin、
   process identity、controlVersion、mode、选择
   `save | discard | close | cleanup`
   及可用能力；宿主签发随机一次性 ticket，有效 60 秒。
2. UI 显示 CID、未提交状态、选择后果并二次确认。MCP model
   必须明确传 `confirmed:true`
   及 preview 返回的目标摘要；普通 query 不能触发关闭。
   此标志是协议确认，不声称能从任意 MCP 客户端证明真实人类点击。
3. `console_close_commit` 提交 ticket、expectedControlVersion、
   confirmed=true；ticket 在宿主绑定 caller grant、generation、target、
   action，禁止 publishTarget。有效 ticket 原子消费；越权、过期、重放、
   目标关闭或控制身份改变均拒绝。
4. controlVersion 不因轮询／视口变化失效，但因进程、模式、结果、关闭操作、
   已知模型 revision／dirty 改变而变化。执行前队列内再次检查；可知 revision
   使用 SDK `expectedRevision` 保护 Finish，冲突需重新 preview。
   未知 revision 明示无法保证跨操作原子快照，不将其伪装为无改动。

### 执行与核验

- save：只对支持 Finish 的编辑 Session 开放；等待真实下游成功和宿主成功退出／
  finalize，至少有合法 outputCid。失败或超时保留可重试 Session／错误状态，
  不自动强杀、Discard 或置 saved=true；不发布。
- discard：明确放弃，调用下游取消并通过所属 CLI／managed runner
  终止目标，等待退出与宿主 cleanup；没有成功输出。
- close：用于只读／exec；仍核验退出，普通 exec 若有其自身输出则按真实 run
  结果显示，不把它叫编辑 Finish。
- cleanup：只清理已证明失效的 crashed 记录；PID 状态不确定或仍运行且失去控制时拒绝
  自动杀进程，仅给免 App 诊断指引，防 PID 重用误杀。
- CLI 来源沿 heartbeat
  closeRequest 传递请求，必须收到 unregister／权威退出证据，
  不能因计时器结束宣称 finished。重复查询同一 close operationId 返回真实进度，
  不重复发起写操作。
- 响应状态 `closing | completed | failed | uncertain`，
  含 saveRequested、savedConfirmed、outputCid、processExited、historyState、error。
  控制台自身关闭先确认，再排空发起回复后停服务；不能死锁等待自己的 IPC。

operationId 与目标、动作、进度及终态证据写入宿主状态，最多保留 200 条；
ticket 不持久化。Daemon 重启后未完成操作转 uncertain 并重新核验，
不自动重放 Finish／Cancel；用户重新 preview 后才可再次操作。
关闭端点先返回 operationId，后续只读查询进度，自身关闭同样先交付受理响应。

## Q07：客户端连接观测

独立 [hub-store.ts](../../../../apps/cli/src/hub-store.ts) 保存 HubSwarmEntry，
现有 `/v1/swarms`
不代表该来源全量；HubClient 不经 Daemon 的调用也需写入观测记录。
宿主侧整合 State swarms、Hub registry 与 local，不搬迁注册权威或改写旧配置。

- 身份键为来源＋规范 URL＋owner／swarmId，alias 仅显示；重复 alias 不合并不同 Hub。
- DTO 含 transport=`local | hub | legacy`，每层
  reachability／trust／read／write 为
  `ok | denied | error | unknown | not-applicable`，
  附 observedAt、stale、errorCode；普通读成功不能证明写权限。
- 被动读取默认不联网。显式 refresh 仅探测已登记端点，5 秒超时、最多 4 并发；
  调用既有发现、签名与验证逻辑，不做测试写入、权限变更或配置修复。
- HEAD／seq 来自已验证结果，观察时间与最后成功／失败分开；
  失败保留 lastKnown，unknown 不能回退成 ok。
- 默认新鲜度 60 秒；未观测、时钟异常、Daemon 重启后证据不足均标 stale／unknown。
  信任绑定失败不因缓存存在被抹去。

## Q08：Storage／Retention 统计

Store `usage()` 当前只报告 cachedBytes／pinnedBytes；
Retention 有 owners、direct_owners、intents、direct_intents、stages，
缺少可直接消费的 owner 统计。新增 Store 只读 observation API，由库封装 SQLite，
App／CLI 不自行查询其内部表。

一次响应包括：

- `cachedBytes`：本地 block 文件字节；不含目录、数据库、日志和随包 CAR 文件。
- `pinnedBytes`：沿用现有显式 pin 口径。
- owner 行：ownerId、category、recursiveRoots、directRoots、uniqueLocalBytes、
  lifecycle、complete、missingBlocks。lifecycle 来自实际 owner 元数据与权威业务
  关联，无法关联则 unknown，不猜永久性。单 owner 内 CIDv1 去重，跨 owner 允许重叠并标注。
- `protectedBytes`：全部 owner、pins、intents 与 stages 对本地存在块的去重并集；
  direct roots 只计该块，recursive roots 遍历本地闭包；stages 单块保护。
- `reclaimableBytes`：首版固定 unknown／null，不用 cached-pinned
  或并发不稳定的差额冒充可回收承诺；界面解释 GC 仍有临时保护。
- built-in App 来源另列 `host-builtin`，不将随包文件大小硬加 Store 占用；
  若其块被缓存，仍按实际 block inventory 计一次。

统计只读取本地，不触发 gateway 拉块或 retain／release／GC。
在 Retention 维护协调范围内取得引用快照和 inventory，遵循现有锁顺序，
不在 SQL 写事务中长时间遍历／网络 I/O；若超过 5 秒或 100000 个块则返回
complete=false 与原因、已计字节，不把 partial 标 total。
缺块同样 incomplete。unknown owner 保留分类 unknown，不丢弃保护引用。

## Q09：近期冲突与同步诊断

HubClient `signedFetch` 已将响应 details 放入 HubError；
普通成功 Receipt 仅 seq／headCid，不证明自动合并。新增宿主观测 journal，
由 CLI Hub 路径和 Daemon 路径共用写入 helper，不依赖 Console 正在运行。

- 记录 schemaVersion、eventId、observedAt、source、swarm identity、operation、
  status、path、expectedCid、actualCid、seq、headCid、code、
  mergeEvidence（首版 unknown；未来仅显式协议证据可 true）。
- 只投影白名单结构，不记录请求凭据／完整 body；details 缺失明确 null，
  日志生效前事件不补造。path 含不受信任文本，UI 按纯文本渲染。
- journal 使用独立状态 SQLite 短事务追加，支持 CLI／Daemon 跨进程并发；
  按 observedAt＋eventId 排序，最多 200 条、单条 8 KiB。
  schema 初始化复用 State storage 布局与权限约定。
- 业务操作先按既有协议完成；观测落盘失败显式 diagnostic，
  保留原业务成功／失败与错误 code，不把已成功写入改成可重试业务失败。
  控制台显示 coverageStart、journalError／不可读，不呈现成功空列表。
- 只提供读取／翻页，无重放、覆盖或隐式重试入口。

## Q10：交付验证与阶段边界

requirements 的七项验收映射至后续测试设计，至少覆盖真实 CAR
离线 exec、Daemon session_exec／通用容器、Web、文本回退、关闭失败和跨宿主脱管。
自动化区分 unit／mock 与 release-e2e；完整构建链、真实 HTTP／SQLite／进程均归
release-e2e，不因运行快就标 unit。

实现须运行目标成员检查、根 check、四项 90% coverage 与交付包验证；
真实环境证据进入 implementation 台账，不能用本阶段的委托接受冒充测试通过。
deployment 由 Agent 完成自测并 submit，最终必须用户亲自验收、authority=user；
不设置 delegated，不因主会话放行 implementation 推断 deployment 接受。

## 委托设计评审记录

本轮逐项对照 Q01–Q10 与 requirements 七项验收：

- 已区分 M3-d 待合入接口与当前事实，无 CLI／App 双向编译依赖。
- 已闭合无业务输入的 exec 与 SDK 配置 Session，不伪造编辑结果。
- 已区分只读授信、关闭授权、确认票据与不可证明的人类身份。
- 已覆盖 CLI 非 Daemon Hub 路径、Registry 观测滞后、finished 历史缺口和 Store
  partial。
- 保存失败、旧 CID、PID 不确定、journal 失败均不以成功替代。

评审结论：设计可进入测试范围；实现前仍须核对 M3-d 实际接口并经统筹放行。

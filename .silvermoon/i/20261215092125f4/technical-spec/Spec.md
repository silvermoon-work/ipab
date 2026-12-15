# 核心设计：普通 Open App 的 `session.embed`

根据[已接受需求](../requirements/Spec.md)回答[问题表](../research-scope/Spec.md)
Q1–Q7。
以下为设计，不是已实现功能。源码核对基线 `73fa3d90`；未注明的源文件均在
`apps/cli/src`。并发、兼容测试与文档见[补充设计](./Supplemental.md)。

## Q1：声明随不可变 App Bundle 交付

`app-authoring.ts` 只接收固定顶层字段；`app-definition.ts` 的描述和
`space.ts:loadApp`、`swarm.ts`、`daemon-hub.ts` 的精确 Schema CID 检查
使直接给 `app` 加字段不兼容。无需引入新应用类型和双版本注册：采用独立资源，
不改 `builtin://schema/node-app.v1`、描述、入口、绑定及 `supportedSchemas`
语义。

```yaml
# ipab.yaml 顶层可选项，与 entry、resources 同级
capabilities: [session.embed]
```

- 仅允许字符串数组；空数组等价于省略，不生成额外文件。重复、未知、旧名、
  Console 专属项、非精确拼写及 `app.capabilities` 构建失败。
  非空时构建器在普通和预构建模式生成 `resources/ipab-capabilities.v1.json`，
  内容为 UTF-8 `{"version":1,"capabilities":["session.embed"]}` 加 LF。
  声明时检查资源展开后的大小写、文件与目录占位冲突，绝不覆盖。
- 注册沿用现有精确 App 类型和绑定校验，不把“可注册”当作授权。
  `loadApp` 在已验证的 App 根下只读该固定普通文件，不查输入 Bundle、工作目录或
  UI 元数据。最多 1 KiB，严格按上述规范字节识别，返回请求集合和诊断状态。
  缺失、格式异常、不支持版本均为空；非声明的历史同名资源仍可加载，不改变
  旧构建复制规则。真正的 Bundle 完整性或 I/O 错误照原流程失败。
  即使旧资源恰好字节完全匹配，也需要宿主逐 CID 显式许可。
- 老宿主按普通资源忽略此文件；新宿主对无声明产物不做推断。第三方自行制包
  只能表达请求，不能在资源中指定角色、权限来源或默认授权。

## Q2：宿主判定与 Console 来源隔离

在 Daemon 启动时从宿主环境读取新增 `IPAB_SESSION_EMBED_ALLOWLIST`：
逗号分隔的规范 CIDv1 字符串，去除项两端空白；未设或空值关闭普通 App
嵌入。空项、非规范项、别名、通配符等使整表失效并告警，不部分启用。
配置不来自 run 请求、App 或 Swarm；变更需重启，升级 App 后需重新核准新 CID。
只对该 Daemon 世代生效，不向 App 注入配置。这是宿主 API 门禁，不是 Node 进程沙箱。

`daemon-api.ts:handleRunPrepare` 在最终解析并加载 App 后、构造
`ContextHandler` 前，为每个 run 独立计算决定：

| 身份与条件                                                      | 宿主保存的授权                                     | 可用入口                                 |
| --------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------- |
| 受信内建 Console，当前内建 CID、活跃 run 和 generation 校验通过 | 独立 `ConsoleGrant`                                | 仅专用 `consoleHandlers`，逐次验对应权限 |
| 普通 App 声明且最终 App CID 命中宿主名单                        | 本 run 的 `grantedCapabilities` 含 `session.embed` | `ipab.embed/v1`，固定 `scoped-app`       |
| 其他普通 App 或缺失授权上下文                                   | 空集                                               | 通道拒绝，严格 CSP                       |

传入新的只读集合而非共享可变 Set。审计记录 generation、runId、最终 appCid、
声明状态、来源、结果与原因（未声明、无效、策略关闭、未列入、获准），不记录票据或内容。
`ipc.ts` 的运行能力协商只回报实际授予项；`clientCapabilities`、CLI 上报的
`capabilities`、session 元数据及父级权限都不是凭证。
`SessionRegistry.isSessionEmbedCapable` 改为查询活跃 run 的实际决定；
Console 必须另经 `assertEmbedAuthorized`，不能靠 `embedCapable` 标志、
CID 相等或过期会话推断。生产路径不提供 setter 提权。结束、重启或失配即失效。

### Console 权限迁移

`system-console.ts:ConsolePermission/createConsoleGrant/assertAuthorized`
为进程内类型、
签发和校验点；`daemon-api.ts` 闭包持 grant，`ipc.ts` 仅分发操作。
在当前源码、SDK、Console Bundle 和文档中未发现旧权限数组写入持久化记录或
作为可提交的公开 wire 字段；旧名还出现在拒绝诊断和测试。无需数据库迁移或双写。

| 原名                | 唯一新名            | 既有检查点                            |
| ------------------- | ------------------- | ------------------------------------- |
| `observe`           | `daemon.observe`    | query、refresh，仍覆盖 Daemon 状态    |
| `close-session`     | `session.close`     | closePreview、closeCommit，保留确认   |
| `embed-session`     | `session.embed`     | 四个 Console embed 操作，独立特权检查 |
| `edit-session-note` | `session.note.edit` | setSessionNote，仍限备注              |

同步更新类型、默认签发、逐操作检查、IPC 和 `daemon-embed-session.ts` 诊断。
签发只认当前内建 Console 身份；显式子集不补齐，未知或旧项使输入无效，不做别名转换。
校验时 grant 缺失、任一 CID 不可解析、run 与主体不符、世代不符或缺项均拒绝
（`CONSOLE_FORBIDDEN`）。仅通过已验 Console 闭包构造 `privileged-console`；
普通通道即使同名授权也不得走此分支。保留 MCP 工具名、通道名、`channels`、
`open-session` 和 Hub 权限，不引入 `session.open`、`session.spawn`。

## Q3：按实际传输分流，复用同一嵌入处理器

| 入口                               | 已核实的路径                                                                                                                          | 改动                                                            |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| MCP `session_open`、`session_exec` | `daemon-mcp.ts` → `SessionRegistry.openSession/execSession`                                                                           | 走托管路径                                                      |
| 当前 `ipab open`、`ipab exec`      | `cli.ts` 的 `client.sessions.open/exec` → `/v1/sessions/open`、`/v1/sessions/exec` → 同一 Registry                                    | 同样托管，`--wait` 只改变等待；不能拿这两条冒充 HTTP 通道桥测试 |
| CLI 本地进程桥                     | `cli-daemon.ts:runPreparedApp` → `client.runs.channelOpen/channelStream/channelMessage/channelClose` → `/v1/runs/:runId/channels/...` | 另测真实 prepared run，保留现有入口，不改变默认 CLI 启动模型    |

托管进程由 `createSessionRunHost.attachContextServer` 透传
`h.grantedCapabilities`，
`daemon-session-registry.ts` 已安装 `createEmbedKernelChannelHandler`；
保留 `ContextServer` 的 `requiredCapability` 检查。将构建处理器提取为
Registry 两路径共用工厂，闭包绑定真实 run、session、通道世代和 Q4 解析器。

HTTP 桥在 `handleRunChannelOpen` 的有效、启用通道的 run 上仅增加
`ipab.embed/v1` 分支。先检查实际 grant（否则 `CHANNEL_FORBIDDEN`），
再沿用单名互斥、帧限额与 `createBridgedRunChannel`；未知通道仍
`CHANNEL_NOT_FOUND`。不允许托管 run 另经桥绑定。`enableChannels` 是传输开关，
不是权限；不支持通道的旧执行模式仍 `CHANNEL_UNSUPPORTED`。

- `ipab.mcp` 先开时从服务端注册结果取唯一父 session。embed 先开时由 Registry
  为该 CLI run 预留唯一父记录和容量，状态允许发起 embed 但不对外宣称 MCP 就绪；
  后续 `registerCliChannelSession` 或同 run 的合法 descriptor 注册原位补齐，
  不能生成第二个父身份。只采用 `activeRuns` 的 run、App 和输入事实，不接受
  客户端指定的 sessionId、角色、pid 或 metadata 作为归属证据。
- embed 分支对 endpoint 调用共用处理器的 `onOpen`，返回原 channel 响应和同一
  sessionId，不生成 browserHostPath。`cli-daemon.ts` 保留先应答再冲刷帧的顺序，
  将 MCP 就绪、浏览器启动与 heartbeat 的判定分开；`handleRunChannelStream`
  仅为 MCP 触发 `ensureSessionReady` 和 MCP 断线逻辑，embed 断流只撤销自身通道。
- 统一支持
  `open/rpc/events/detach`。每次操作按活跃 callerSessionId 与附件归属校验，
  不是靠 `embedId` 或消息中的身份。断流、关闭、父 run 结束时清理见 Q8。
  `ContextHandler` 的普通 IPC 不能替代通道或专用 Console 端口。

## Q4：只在获准目标内解析、启动或复用

当前 `canRunReadEmbedTarget` 只把 `resolveBundleReference` 成功转换为布尔值，
`resolveOpenTargetForEmbed` 又走可接收本地路径的通用解析，且只检查 target
不涵盖显式 App。将 scoped 分支改为**一次授权解析，传递已验证结果**：

1. 对普通调用者的 `kind: "session"` 在查找目标前一律 `EMBED_FORBIDDEN`。
   `kind: "target"` 只接受完整不可变 Bundle CID 或已注册 Swarm 的 `ipab://`
   URI；省略 authority 时必须有明确且获准的 Swarm。拒绝冲突的 `swarm`、
   路径穿越、文件路径、相对引用、别名快捷方式和任意网络 URL，不进入本地文件探测。
2. 以父 run 的 `resolveBundleReference` 和现有 Bundle 读取权限为上界，
   不因持有嵌入权限增加存储或 Hub 权限。裸 CID 必须能经父正常读取链路打开、
   `validatedBundle` 验证和保留，不能仅解析 CID 字符串，也不要求事先
   `deriveBundle`。URI 只允许父 run 准备时已解析的选定 Swarm（未选定时仅
   `local`），比较规范身份而非别名字符串；按该域正常读权限解析，
   禁止切到未授权 Swarm 或失败后改查另一来源。无法授权或读取统一
   `EMBED_FORBIDDEN`。
3. 显式 `appCid` 只接受同一读取边界内的完整不可变 CID，不接收路径或
   `builtin://`；用 `loadApp` 校验精确类型、入口和对输入 Schema 的支持。
   无显式 App 时使用该授权域内现有 Schema 绑定，缺失为 `EMBED_NO_APP_BOUND`。
   两种情况均拒绝最终指向 Console 或其他专用宿主特权 App 的选择，不能借默认绑定
   获得特权端口。子 App 是否可再嵌入只由 Q2 决定。
4. 把规范 targetCid、Swarm 身份、规范 URI 与初始版本、输入 Schema、最终 appCid、
   绑定参数和访问模式冻结成内部 `ResolvedOpenTarget`，传入 `prepareRun` 的
   `preResolved`，不得从 HTTP body 注入。scoped 分支不再以原始输入二次查名、
   试探路径或回退默认 App。URI 只有父具备对应写权限且非只读时才附可写
   `openTarget`（须为父 run 自身已有的同一可写目标，不以 Daemon 账户有写权
   代替），保存仍走原有 CAS；裸 CID 可以生成不可变新版本，不产生路径写权。
5. `findReusableSessionForEmbed` 与 `getInFlightOpenForEmbed` 当前共享普通
   `reuseKey`。增加独立 scoped 命名空间，键含世代、父 session/run、规范目标和
   版本、Swarm、最终 App、参数、只读/写范围；仅复用同父所建仍可用且同范围的
   临时子会话。命中、等待完成和挂载前均核对实际记录、当前版本及所有者；
   不匹配则独立启动，不附着别人的活跃、已转托管或 Console 会话。
   普通 open 也不使用 scoped 索引；`newSession` 绕过复用和合并。

`handleEmbedRpc` 保留现有 MCP Apps 方法白名单与 `caller: "app"` 可见性，
不透传子 Context、VFS、Output、Save
Target 或全局 session 管理。HTTP 壳也走同一处理器。
只读附件拒绝保存、结束、草稿变更及未明确 `readOnlyHint: true` 或标有
`destructiveHint: true` 的工具（`-32003` / `EMBED_READ_ONLY`）；未知方法拒绝。
只读限制由宿主保存，UI 控制消息不得放宽。`events`
只返回本附件对应子视图快照与事件。

## Q5：逐层独立授权，不以层数裁决

移除 `assertParentCanEmbed`、`validateAttachGraph`、`validateLiveInvariants`
及资产决策里的深度和子树高度门槛；不以另一个常数替代。Daemon 不再使用
`maxEmbedDepth`；`packages/mcp-apps-sdk/src/embedded-session-types.ts`
保留原数值字段
及校验作为弃用的旧配置兼容面，明确对新宿主无效，旧错误码只用于识别旧宿主。
不再为授权递归计算 `effectiveEmbedDepth`。`daemon-mcp-shell.ts` 中
`embeddedViews.srcdoc` 的旧协商不用于此协议。

每条边只看直接父的有效授权。通过迭代遍历已挂载边和 visited 集合检查
自指、祖先回连（`EMBED_CYCLE_DETECTED`），并检查最终规范 App CID，
禁止直接自嵌（`EMBED_SELF_APP_FORBIDDEN`），新建实例也不可绕开；
对新建链按祖先 App 身份防止循环派生。将既有子树接入时检查新路径，
不误伤无关分支。保留单父 `maxEmbedsPerParent`、全局容量和超时。
HTTP `verifyEmbedToken` 保留绑定、时效、撤销、活跃性与防环复核，不按层数拒绝。

Console → 容器 → 子容器 → Editor 各自只与直接相邻视图交互。
每层容器 Node 端将受控操作映射到自己的通道，视图通过本层 App 的 MCP 工具调用
`createEmbeddedSessionHostBridge`，挂载返回的 `frameUrl`；按 `event.source`
精确匹配直接 iframe，分别维护请求、订阅及卸载。不得把上层 Console 工具或票据
转发给子视图。中间层未授权仍可显示，但其通道和下一层 iframe 均不可用。

## Q6：同一资产 CID 分离视图响应

`daemon-static-assets.ts` 目前按 `isEmbedCapableAssetBundleCid`
聚合全体活跃实例，
仅凭相同 URL 无法返回相反的 CSP。保留 `/ui/r/<assetsCid>/<entry>`
及资源相对路径，
为授权 HTML 入口增加独立、不透明的 `?viewGrant=<随机值>`。它只区分响应策略，
不是 `embedToken`，不可打开通道、读事件或调用 RPC。

- 在 `resolveViewFramePath` 统一覆盖 `resolvedAssetBundles` 和
  `inlineAssetViews`，
  供普通浏览器宿主、`resolveViewFrameUrl`、直接嵌入 handle 及 HTTP 壳使用。
  授权入口由 Daemon 生成至少 128 位随机值，内存映射到 generation、run、
  session、viewUri、规范资产 CID 和具体入口路径；附件 URL 还绑定 embedId，
  在完成登记后签发。只给实际持权的**该视图所属实例**签发，不能依父权限决定。
- 静态 GET/HEAD 保留回环 Host、端口、规范路径及活跃资产检查。含票据时只认
  唯一精确匹配的有效记录，读完文件、写头前再次核对当前授权与视图；
  无效、重复、错配、过期或撤销返回 404、`no-store` 和 `frame-src 'none'`；
  视图切换失效、附件释放、会话结束及世代结束时清除对应记录。票据不入日志、
  历史或持久化，HTML 使用 `Referrer-Policy: no-referrer`，避免 URL 外传。
- 有效授权 HTML：仅
  `frame-src http://127.0.0.1:<port>/ui/r/ http://localhost:<port>/ui/r/`，
  `Cache-Control: private, no-cache`，不得复用无票据的验证器或跨策略返回 304。
  无票据（包括同 CID 的其他实例）及 JS/CSS 等资源一律 `frame-src 'none'`，
  保留现有 `private, max-age=31536000, immutable`。新 URL 与既有 immutable
  缓存分离，禁止忽略查询参数合并策略。
- 不把 `/ui/sessions/.../embed` 加入资产放行列表。SDK 使用直接 `frameUrl`；
  独立 HTTP 壳继续校验本附件 token 并装载对应入口。所有 App iframe 维持
  `sandbox="allow-scripts allow-forms"`，不加 `allow-same-origin`、
  `frame-ancestors *` 或依赖沙箱祖先同源的限制。外部宿主 CSP 更严时报告
  加载失败，不通过放宽沙箱或旧 `srcdoc` 路径降级提权。

## Q7：保存结果先交接，再向父确认

`packages/open-sdk/src/session.ts:save` 的裸 CID 分支只 derive 并异步报告，
不走 `daemon-api.ts:saveOpenTarget`；可写 URI 分支另有 CAS。
`packages/open-sdk/src/mcp-apps/index.ts` 的 `save` 工具把状态和 `bundleCid`
放入 `structuredContent`。因此不能只监听路径写入、会话退出、`outputCid`
或把任意 `confirmedCid` 报告当成保留凭据。

1. 在 `handleEmbedRpc` 的 `tools/call` 返回之前，对标准 `save`（兼容相同契约的
   `open_save`）非错误、`structuredContent.status === "saved"` 的结果执行
   Daemon 内部交接；直接桥与 HTTP RPC 共用。`conflict`、`unchanged`、
   草稿及任意工具伪造的文本不登记新版本。
2. 以有效附件取真实父子 run，规范化 CID，检查子 run 的 `onDerivedBundle`
   记录（单独跟踪派生产物，不能把仅有输入的 `knownBundleCids` 当保存证据）、
   输入 Schema 与完整 Bundle；绑定可写 URI 时还须核对该次成功 CAS 记录。
   在子 ownership 释放前，通过父 run 的 store 和 `Ownership` 验证并
   `retain` 完整可读 DAG；不同 store 须先完成受控块导入。父 run 按 CID 去重，
   登记独立只读结果集合，不自动授予父 Save Target 写权。
3. 完成后才向父返回原 `result.structuredContent.bundleCid`，并以该附件已交接
   的 CID 更新可观察快照（新增可选 `retainedBundleCid` 与递增事件序号）。
   既有 `confirmedCid` 仍是状态，不代表已交接；报告先到不得提前声称保留成功。
   父通过自己的 Bundle 读取接口读取，卸载后仍可读所有成功交接版本，直至父
   run 释放。失败返回 `EMBED_SAVE_FAILED`，不发布成功事件，不把已提交的 CAS
   误称为回滚；暂存可重试的已验证结果，见 Q8。

这不是永久 pin，也不修改 `deriveBundle` 的字节替换或 Layer 0 `output.put` 契约。
整 Bundle 硬链归档另议。

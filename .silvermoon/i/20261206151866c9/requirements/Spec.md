# 需求规格：统一 IPAB System Console App Bundle

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` / M3）。
> 本 Idea `20261206151866c9` 承载原 M3-b Runtime / Session Console 与
> M3-c System / Storage Console 的合并需求，alias 为 `system-console`。
> 用户已授权除最终 deployment 验收外的阶段委托推进；deployment 保持用户 consensus。
> 原 Idea `2026120615186771` 按授权 abandon，合并关系以事件日志为准。

## 问题背景

IPAB 已具备零 Kubo Hub 客户端、App 执行与历史保留、M2
`@ipab/open-sdk/mcp-apps`，以及常驻 Daemon MCP Server 的统一 Session
Registry、静态工具和通用视图容器。用户仍缺少一个统一控制台，理解本机 App
运行、协作会话、连接、存储和写入诊断，并显式结束不再使用的工作台。

原 Runtime / Session 与客户端 System / Storage 控制面合并为一个标准 App
Bundle。Daemon MCP 只提供 7 域静态工具与
`ui://ipab/session-host` 通用容器机制，不承载 System Console 的具体 UI。
Hub Owner 的成员审批和权限运维仍由 `ipab hub ui` 负责。

## 目标与预期结果

### 统一交付与双形态访问

- 在核心仓 `bundles/` 下维护一个可独立构建为 CAR 的标准 IPAB System Console App
  Bundle；随宿主 `@ipab/cli` 打包交付，不强制内置进每个远端 Swarm。
- 构建 `@ipab/cli` 时预编译控制台 CAR 至 `apps/cli/dist/builtins/`，
  复用 M3-d 提供的 `app.*.car` 与 `builtins.ts` 通用 Built-in App CAR 管线，
  不在本 Idea 中另建平行打包或解析机制；实现须等待该管线合入 main 后接入。
  沿用 `template.*.car`、`skill.ipab.car` 的随包 CAR 交付结构，
  并通过 `apps/cli/src/builtins.ts` 将控制台暴露为宿主只读内置 Pin 与内置块源。
  此处新增的是控制台运行时内置内容能力，不表示现有模板／Skill seed
  已经具有该运行时能力，也不要求改变它们的既有语义。
- 安装 `@ipab/cli` 即可取得完整控制台，离线或尚未加入远端 Swarm 时也可启动，
  随 CLI 升级取得对应版本；不依赖远端下载、Registry 绑定或向远端 Swarm 写入。
  离线可启动不代表远端状态可实时取得，远端不可达仍按观测规则明确显示。
- 支持通过受保护的本机内置名直接启动，例如 `ipab exec system-console`，
  或 MCP `session_exec` 指定 `app: "system-console"`。
  该内置名绑定当前宿主打包的精确 App CID，不允许被远端同名内容、
  Swarm Registry 或隐式回退静默覆盖；损坏或缺失时显式报错。
- 接入已完成的 `@ipab/open-sdk/mcp-apps`，经 Daemon `session_exec` →
  `ui://ipab/session-host` 呈现 App 自有的原生 MCP Apps UI；
  同时保留独立浏览器 Web UI，不把 MCP Apps 延后为可选交付。
- 两种 UI 复用同一套类型化查询、校验及受控操作逻辑；不支持 MCP Apps 的 Host
  仍可取得有意义的文本／结构化结果与 Web 入口。
- `ipab doctor` 与 `ipab daemon ui` 保持免 App 的最小紧急排障兜底。

### Runtime 与 Session 观测

- 展示当前活跃运行、活跃／脱管／异常 Session 以及已结束的执行历史，关联
  `sessionId` 与 `runId`，不把两者混为一类或重复计数。
  区分准备、运行、关闭中与执行终态；覆盖已注册 Session
  之外的普通 App 活跃运行，包括禁用历史的运行。
- 展示 App CID、可确认的输入 Bundle CID、最终输出 CID、起止时间、错误、
  日志状态及有界日志摘要、retention 归属。普通 exec 的 argv
  不自动解释为输入 CID；未声明的输入显示不适用或未知。
- 复用 Session Registry 的 mode、origin、status、revision、Checkpoint
  CID／revision 列表、attachedViewports、Web 入口与结果信息。
  展示观测来源、时间和新鲜度；未上报、旧 App 不支持或连接中断不得显示成空白成功。
- 区分当前内存改动、已保存／Checkpoint 快照、尚未最终提交与已确认的宿主最终结果。
  revision 变化不直接等同于内容仍有差异；无充分元数据时未提交状态必须显示未知。
- 区分 Finish、Discard／Cancel、Close 与异常退出，以及 SDK
  结果提交、宿主执行成功、历史保留和 Swarm 发布；Checkpoint
  既不等于最终提交，也不证明持久保留或已发布。
- 界面关闭或 Host 断连不隐式 Finish、Discard 或回收 Session；
  脱管工作台继续可见。Daemon 重启后的恢复／失联状态与历史缺失须显式呈现。

### 客户端 Swarm 与 Hub 连接

- 覆盖内置 `local` Swarm、已登记 Swarm 和独立 Hub 客户端注册信息；
  不把现有单一列表当作全部客户端连接来源，也不把 `local` 标成远端故障。
- 展示 Hub 发现地址、最近观测的 seq／HEAD、观测时间与近期失败。
  分层表达端点可达、信任验证、读权限、写权限与观测过期，不用一个绿色状态代替全部健康结论。
- 离线或鉴权失败时保留并标注最后已知信息，不把缓存 HEAD 冒充最新远端事实；
  允许显式刷新并反馈结果，不隐式修复配置或改变权限。

### 存储与 Retention 归属

- 展示本地缓存与受保护内容的空间指标、统计口径和观测时间，覆盖 Pin、
  Run history、活跃执行／Checkpoint、Daemon sync 等实际存在的 owner 类别。
- 可查看 owner、相关 roots／CID、保留生命周期与空间归属；
  共享块去重和多 owner 重叠须解释清楚，不将 owner 空间简单相加冒充总占用。
- 区分缓存、递归／直接保留及 intents／stages 等临时保护。
  `cachedBytes` 包含已 Pin 部分，不能用 `cachedBytes - pinnedBytes`
  冒充可回收量；没有准确统计能力时明确显示未提供，不伪造估算事实。
- 区分历史输出保留、临时 Checkpoint 保留与独立 pin；
  仅有 CID 或某个 owner 的状态不能证明内容永久可用。

### 写入冲突与同步诊断

- 展示近期客户端写入／同步的结构化结果、时间、来源与失败原因；
  `PATH_CONFLICT` 展示冲突路径、expected／actual CID 及返回的最新 seq／HEAD。
- 仅在底层存在明确证据时标注自动合并；普通成功 Receipt
  不等于自动合并，既有未记录事件不伪造补录。
- 必要时补齐有界的客户端观测记录；展示记录覆盖范围与缺失状态，
  不因观察而重放写入、自动重试发布或覆盖冲突。

## 最小受控操作与宿主能力边界

- 首期以只读观测、显式刷新和显式 Session 关闭为限。
  编辑型会话关闭必须明确选择保存（Finish）或放弃（Discard），展示目标与影响并二次确认；
  只读／exec 会话及异常 Session 的关闭／清理也必须是明确动作。
- 复用现有 Session Registry 的关闭链路，不把底层 `/v1/runs/:runId/cancel`
  的资源清理当作进程已停止。仅支持可确认控制能力的目标；对不支持的普通运行明确说明，
  不提供假成功的停止按钮。
- 关闭后核验目标 Session、子进程／服务、最终输出与历史状态；区分请求已受理、
  关闭中、完成、失败与结果不确定。`saved`
  请求／返回标志不能单独证明 Finish 成功；
  保存失败不应以成功关闭掩盖数据丢失。确认后目标状态变化须重新校验。
- 关闭不附带 `publishTarget`，不自动发布、更新共享名称或隐式建立 pin。
  控制台自身的关闭同样不得绕过确认，也不得误关其他 Session。
- 通过可信宿主提供的最小、显式授权、类型化能力消费 Daemon
  观测及 Session 关闭；授权需绑定受信任 App 身份、能力范围与执行生命周期，
  不能仅凭 App 自声明授予系统权限。
- 宿主依据随当前 `@ipab/cli` 打包并验证的精确内置 `appCid`
  识别 System Console，授予最小权限的宿主只读观测能力；
  如支持额外的显式 CLI 授权，也须绑定准确 App
  CID 和具体能力，不使用名称通配授信。
  第三方 App 的名称、元数据、类型声明或远端 Registry 登记均不能冒充内置身份。
  CLI 升级后按新包内精确 CID 重新判定，旧 CID 或其他版本不自动继承内置授信。
- 内置身份的只读授信不自动包含 Session 关闭、保存、放弃或其他写权限；
  显式关闭仍须使用单独受控的能力与上述确认、目标复核和结果核验流程。
- Daemon Bearer token 只由可信宿主持有，不下发到前端、App 资源、Descriptor、
  日志或普通 AppContext；不以任意 URL、任意 HTTP／MCP 工具转发代替能力白名单。
  受限能力须可拒绝越权目标、非法参数和生命周期结束后的请求。
- Web 与 MCP Apps 入口使用适用的回环访问、Host／Origin、跨站请求、
  iframe／消息来源及数据限额防护；日志、argv、配置和错误输出需避免凭据泄露。
- IPAB Node App 仍不是执行沙箱；上述边界不宣称能隔离同用户权限的恶意本地程序。

## 范围与非目标

### 范围

- 一个统一 System Console App Bundle，覆盖上述 Runtime／Session、连接、
  存储归属及冲突诊断视图与最小受控操作。
- 控制台随 CLI 的 CAR 构建与交付、只读内置 Pin／块源、本机内置名解析、
  精确 CID 授信及对应离线启动和升级一致性。
- 复用现有 Daemon、Session Registry、执行历史、Hub 客户端与 Store
  机制；允许为满足需求补齐宿主授权能力、观测元数据、只读统计及有界诊断记录，
  但不在 App 中复制底层业务或直接访问状态数据库／受保护凭据文件。

### 非目标

- 不在 Daemon MCP 通用容器中内置控制台专属 UI，不为每个 App 动态扩展全局工具集。
- 不强制将控制台发布、注册、同步或写入每个远端 Swarm，
  不因启动或升级控制台而修改远端状态。
- 不重复 Hub Owner 成员审批、Authority 管理或 Swarm Explorer 内容目录浏览。
- 不以旧“全员 Kubo + Pivot Peering”拓扑作为主视图。
- 首期不提供删除历史／retention、解除 pin、GC、解绑 Swarm、权限修改、发布、
  自动冲突覆盖或任意主机命令执行；后续扩展需单独确认需求与安全护栏。
- 不绕过阶段 Check 或委托评审；deployment 仅在用户最终验收后接受。

## 验收标准

1. **随宿主交付与双入口**：控制台源码位于 `bundles/`，CLI 构建产出随包内置 CAR，
   并经 `builtins.ts` 提供只读内置 Pin 与块源。安装后无需远端 Swarm 或网络下载，
   即可通过 `ipab exec system-console` 启动；Daemon `session_exec`
   使用同一本机内置名，经通用容器渲染原生 MCP Apps UI。
   独立 Web、文本／结构化回退可用，两种 UI 的数据和操作语义一致。
   CLI 升级后内置内容与精确 CID 保持对应，启动和升级不写入远端 Swarm。
2. **运行与会话准确可见**：可关联活跃运行、CLI／Daemon 来源的 Session
   与历史，区分 active／detached／crashed／closing 等状态；revision、Checkpoint、
   输入／输出、日志及 retention 与权威来源一致，未知／陈旧信息明确标注。
   旧 App、未注册 Session、禁用历史及 Daemon 重启的边界不产生虚假成功结论。
3. **关闭真实受控**：保存／放弃有明确选择、二次确认与目标复核；失败及超时显式反馈，
   完成状态有进程／服务和最终结果证据，不能仅凭 `saved` 标志通过。
   Host 断连不自动回收，关闭不会自动发布或更改独立 pin。
4. **连接诊断可信**：零 Kubo Hub 客户端、独立 Hub 注册信息与 `local`
   均有正确视图；可达、信任、权限、过期和刷新失败分别表达，
   缓存数据与最新远端观测不混淆。
5. **存储口径可解释**：展示真实 owner／CID 归属、空间口径和临时保护，
   共享块不重复冒充总占用；不将缓存减 Pin 当作可回收量，
   不将 Checkpoint 或 CID 存在误作永久保留。
6. **冲突有证据**：新观测的 `PATH_CONFLICT` 可定位路径与 expected／actual CID、
   seq／HEAD；缺失字段明确标注，普通成功不会标为自动合并。
7. **最小权限与兜底**：前端和普通 App 不获得 Daemon 凭据或通用管理代理；
   本机内置名不受远端同名内容或 Registry 静默覆盖，内置内容缺失／损坏不回退到远端 App。
   只有当前随包精确 App CID 或经显式 CLI 精确授权的身份获得对应最小能力，
   第三方冒充、未授权及失效能力请求被拒绝；只读授信不能绕过关闭操作确认，
   诊断输出不泄露敏感信息。
   Console 或 Daemon 故障时仍可使用 `ipab doctor`／`ipab daemon ui`
   的适用免 App 诊断能力，不削弱现有安全和验证门禁。

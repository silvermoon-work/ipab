# 需求规格：Swarm Explorer 适配自托管 Hub 发现与只读浏览

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` /
> M3-d，第一优先推进项）；已落地前置：`202612060348e87a`（`hub-client-mvp`）、
> `202612061518b5b5`（`open-sdk-mcp-apps`）与
> `202612071003a689`（常驻 Daemon MCP Server）。
> `2026120607228415`（`hub-fs-api`）已调整至 Post-GA，不作为本 Idea 阻断依赖。

## 问题背景

现有 `bundles/swarm-explorer` 支持浏览 v7
UnixFS 根目录快照，并在用户显式触发后通过快照中记录的 `configUrl`（旧 Variables
/ Scope 服务）查询远端最新 State。

M1 自托管 Hub 使用 `headCid → HubHead.current → HubSnapshot.fsRootCid`
定位 v7 UnixFS 文件树；`HubHead.history` 是有界 Snapshot 列表，与 Artifact
的 `previous` 链不同。成员、Profile 或 Authority 变化也会推进 HEAD，但不一定改变
`fsRootCid`。M1 根内的 `configUrl` 仍为占位值，不能用于发现真实 Hub。

M2 已落地 `@ipab/open-sdk/mcp-apps`，常驻 Daemon MCP Server
也已提供 `session_open` / `session_exec` 与通用容器
`ui://ipab/session-host`。Explorer 保持独立 App Bundle，由 App
提供具体视图与领域工具，Daemon 不内建 Explorer 专用 UI。

本 Idea 适配上述协议与双形态入口，并坚守：
**不可变快照浏览、远端 HEAD 观测、缺块取回与切换查看相互区分，不自动联网，不静默切换版本。**

## 目标与预期结果

1. **适配单中心自托管 Hub 发现与只读浏览**：
   - 基于已有块层与本地 CID 自验证，在明确的读取预算与支持范围内逐层浏览目录、
     Bundle 与嵌套文件，不要求完整递归下载文件树。
   - 由用户显式选择本机 Hub 登记，或显式提供并确认 Hub URL 与信任锚；
     按 M1 的 Owner、Swarm 身份、HubAuthority 与 HEAD 背书验证访问。
     不从占位 `configUrl`、本机默认 Swarm 或任意快照字段猜测 Hub 来源。
     仅有准确文件根 CID 时仍可浏览本机可用内容，来源未知须明确提示。
   - 分别展示正在查看的准确 `fsRootCid`，以及最近验证观测的 `headCid`、
     Snapshot CID、seq 与检查时间；当前文件树与观测文件树只比较同类 CID。
     仅在具有可验证的同域版本关联时判断先后，否则显示关系未知；
     HEAD 变化而文件树不变时不误报内容落后。
   - 显式检查不改变当前视图；用户另行选择后才切换到准确的已检查文件根，
     不在浏览目录或详情时重新解析最新 HEAD。
   - 为 Post-GA `hub-fs-api` 保留可选能力协商边界；旧 Hub
     无能力声明时使用既有块层，不要求新增端点或将未来 `capabilities`
     当作当前必填字段。
2. **对齐最新对象与保留语义**：
   - FS binding 是路径到 CID 的绑定；区分其目标为 direct 文件、目录、Bundle
     或准确类型的 Artifact，不能仅凭路径、manifest 存在或发布命令名判断版本化。
   - 对 Artifact 分别展示绑定目标、`value` payload 与按需读取的 `previous`
     历史；`previous` 可终止于旧 direct Bundle。历史缺块或已不可获取须明确报告，
     不虚构版本链或承诺 Hub 保有全部历史。
   - 按实际宿主 Store 分开报告本机可用性（完整可用、部分缓存、缺块或未知）与
     retention 的归属及生命周期（持久保留、执行期保留、未保留或待确认／未知）。
     引用存在、根块存在、读取成功或执行期保护均不等于持久保留；
     不支持查询时明确显示未知，不通过下载或 pin 制造“已保留”状态。
3. **交付 MCP Apps 与独立 Web UI 双形态**：
   - `bundles/swarm-explorer` 基于已落地的 `@ipab/open-sdk/mcp-apps`
     提供 App 自身的 `ui://` 视图和只读领域工具，经 Daemon `session_open` /
     `session_exec` 在 `ui://ipab/session-host`
     中原生渲染；保留独立 Web UI 与不支持 MCP
     Apps 时有意义的纯文本／结构化结果。
   - Web、MCP App
     UI 与工具共享同一 Session 的快照、领域 Actions、验证与授权语义，
     不维护互相漂移的浏览状态或平行实现。
   - 关闭嵌入 UI 或宿主断连仅脱离视口，不自动 Finish、发布或销毁受托管 Session；
     按 Daemon 既有生命周期显式关闭。只读浏览不引入成果提交或写入入口。
4. **随宿主交付 Built-in CAR，并允许 Swarm 定制覆盖**：
   - `bundles/swarm-explorer` 保持标准 App Bundle 源码与独立构建；
     构建 `@ipab/cli` 时预编译为 `apps/cli/dist/builtins/` 下的内置 CAR，
     沿用现有 `template.*.car`、`skill.ipab.car` 的 CAR 打包交付方式。
     通过 `apps/cli/src/builtins.ts`
     暴露 Explorer 的宿主只读内置 Pin 与内置块源，
     不将业务 UI 代码内建到 Daemon MCP。
   - 安装 `@ipab/cli` 即获得可离线启动的 Explorer，无须先从远端 Swarm 获取 App；
     内置版本随 CLI 升级而更新，不要求单独发布或强制写入每个远端 Swarm。
     App 离线可用不代表远端内容已缓存，也不改变显式联网边界；
     CLI 升级不使已打开 Session 的准确 App CID 或浏览快照静默切换。
   - 支持通过本机内置名直接打开 Explorer，并将其作为 `swarmRootType`
     等受支持 Swarm State Schema 的本机默认兜底 App。
     按类型选择 App 时，Swarm 自身 Registry 的显式定制关联优先，
     无显式关联时才使用本机默认，不覆盖或自动改写远端 Registry。
     本机内置 Pin 属于宿主随包资源，不伪装成远端绑定或用户持久 pin；
     本要求不将现有 Template／Skill 的 seed-only 行为改为运行时兜底。

## 联网与只读边界

- 打开、渲染视图及本地状态查询不自动发起远端发现、HEAD 检查或缺块取回。
  来源确认、远端检查、取块授权与切换查看分别表达；检查所需的元信息块也须包含在
  该次操作明示的授权范围内。
- 缺块时先明确报告，再由用户显式授权向已确认服务取回指定内容范围；
  不因打开快照、点击目录或 Agent 读取状态而隐含授权其他服务、后台同步或无限历史下载。
  Web、MCP UI 与工具调用均执行同一边界，不以工具的只读标注替代联网授权。
- Hub 读取沿用 M1 的签名与成员 `read` 权限，不按旧 Scope 匿名公开读处理；
  身份与私钥留在本地宿主，不交给浏览器或嵌入视图。
- “只读”禁止共享状态写入、隐式持久 pin 与 GC，不禁止已授权取块后的校验缓存及
  宿主正常的执行期保护；不承诺停止本应用之外已运行的 Daemon 同步。
- 离线、鉴权失败、身份错配、校验失败、超限、不支持或取消均明确报告，不视作
  “最新”“已保留”或空目录成功；保留原有效快照与目录，不静默降级到另一来源。

## 范围与非目标

### 范围

- 独立 Explorer App 的 Hub 发现、固定根块层浏览、显式 HEAD 检查与手动切换。
- 完成双形态闭环所需的最小本地宿主只读桥接，包括 Hub 上下文、授权取块、
  可用性与 retention 查询；复用既有协议，不将其扩展为通用管理控制台。
- MCP Apps、Daemon 通用 session-host 接入、独立 Web UI 与纯文本回退。
- Explorer Built-in CAR 随 CLI 打包、宿主只读内置 Pin／块源、本机内置名解析，
  以及 Swarm State 类型的默认 App 兜底与 Registry 显式关联优先规则。
- FS binding、Artifact 版本链及本机可用性／保留状态的准确展示。
- 保持历史 v5/v6/v7 准确类型与内置 `local` 快照的只读浏览；
  旧 Scope 来源仍仅显式检查，不迁移旧数据或自动改用 Hub。

### 非目标

- 不将 Swarm Explorer 改造成自动轮询或静默切换版本的实时管理后台。
- 不将 Explorer UI 内建到 Daemon MCP，不增加 Explorer 专用的 Daemon 顶层工具族；
  复用通用 Session 机制承载 App 视图与领域工具。
- 不强制将 Explorer 发布、注册或复制到每个远端 Swarm，
  不以本机默认关联覆盖 Swarm 的显式定制 Explorer。
- 不在本 Idea 中实现 Post-GA Hub FS／搜索端点、自动故障切主或无界历史恢复。
- 不修改 M1 发布端的 Artifact 创建语义，不把现有 direct 发布伪装成版本化 Artifact。
- 不引入成员审批、权限修改、发布、注册、持久 pin／unpin 或 GC 操作
  （Hub 运维归 `ipab hub ui`），不自动安装或执行所浏览的目标。
- 不将 MCP iframe 隔离等同于 Node App 执行沙箱。

## 验收标准

1. **零 Kubo Hub 闭环**：已具备读取权限的用户可选择并确认 Hub，验证其身份与
   HEAD，按显式授权取块并在本机校验，在约定预算内浏览固定根的目录、Bundle
   与嵌套文件；无须 Kubo 或 Post-GA FS API，无关子树不要求完整下载。
2. **观测与切换准确**：区分查看中的文件根和最近检查的 HEAD／Snapshot／seq
   与时间；覆盖 HEAD 改变但文件根不变、文件根不同但先后未知的情况。
   显式检查不切换视图，手动切换使用准确已检查根，不追随检查之后的新 HEAD。
3. **对象与存储展示准确**：direct 文件／目录／Bundle 与准确 Artifact
   分类正确，绑定、payload、previous 历史分开；旧 direct 历史终点与缺失历史有明确说明。
   可用性与 retention 分开，部分缓存、执行期保护和未知状态不标为持久保留，
   查询不会隐式拉取、pin 或改变保留归属。
4. **双形态必达**：同一 Explorer App Bundle 可分别经 Daemon `session_open`
   与 `session_exec` 在支持 MCP Apps 的 Host 中通过通用 session-host 原生浏览，
   独立 Web UI 同时可用；同一 Session 的 UI 与工具操作共享状态和授权边界。
   不支持 MCP
   Apps 时返回可用的文本／结构化浏览结果与 Web 入口，不以空白 UI 代替回退。
5. **授权与失败可验证**：未授权时打开、渲染、本地查询均不产生 Explorer
   发起的远端请求；检查、取块和切换不互相隐含授权。
   鉴权、身份、CID 校验、缺块、预算和取消异常明确可见且不替换原有效视图。
6. **兼容与生命周期**：准确 v5/v6/v7 与 `local` 快照保持可读，`local`
   不触发远端检查；无能力声明的 M1 Hub 仍可用。
   UI 关闭或宿主断连不 Finish、不发布、不静默回收，后续可重新接管并显式关闭
   受托管 Session；浏览过程不修改 Swarm 或执行目标应用。
7. **随包交付与覆盖准确**：CLI 构建交付自足 Explorer CAR，并通过宿主只读内置
   Pin 与块源提供；安装后在无远端 App 副本、无 Kubo 且断网时，
   可通过本机内置名启动并浏览本机可用快照。
   未配置显式类型关联时，受支持 Swarm State Schema 使用本机 Explorer；
   Swarm Registry 显式关联定制 Explorer 时优先选用其定制版本。
   默认解析不写远端 Swarm 或 Registry，不更改 Template／Skill 的 seed-only 行为；
   CLI 升级更新随包版本，但不静默替换已打开 Session 的 App 或快照。

# 需求规格：将 IPAB Daemon 整体作为常驻 MCP Server

> 关联 Idea：`202612061518b5b5`（`open-sdk-mcp-apps` /
> M2）、`2026120615186771`（`runtime-session-console` /
> M3-b）、`202612061518501a`（`ga-release-roadmap`）。

## 问题背景

当前 M2（`open-sdk-mcp-apps`）中，每个 `ipab open`
进程各自启动一个临时的回环 MCP 服务。这种“按任务临时签发入口”的形态存在两个根本限制：

1. **Agent 无法“一次注册、长期稳定可用”**：每次打开 App 都会产生新的临时端点，Agent
   Host 无法通过单一稳定的 MCP 配置持续接入 IPAB，也无法在未打开任何 App 时直接访问 IPAB 原生能力。
2. **跨终端／跨宿主协作割裂**：在终端通过 `ipab open` 启动的交互式 App
   Session，无法被 VS Code 或其他 Agent
   Host 通过统一入口自然发现与接管，也缺乏面向常驻运行态的统一会话托管与观测底座。

将常驻的 IPAB Daemon 升级为统一的 MCP
Server 总入口，并配合薄 stdio 代理暴露给 Agent
Host，可以从根源上解决稳定注册、原生能力统一暴露与跨宿主会话接管问题。

## 目标与预期结果

1. **建立“一次注册、长期稳定”的统一 MCP 接入入口**：
   - Agent Host 仅需通过薄 stdio 代理（如
     `ipab mcp`）注册一次，即可长期稳定接入常驻 IPAB
     Daemon 的回环 MCP 服务（自动按需拉起 Daemon、读取受保护的本地端点与鉴权凭据，并在 Daemon 重启后可靠重连）。
2. **确立面向 Agent 的实体化、静态稳定工具体系**：
   - 对 Agent 暴露固定、精简、语义清晰的工具集，避免不同窗口／宿主打开 App 时产生动态工具污染，也规避不同 MCP
     Host 对 `tools/list_changed` 支持不稳定的兼容性风险。
   - 工具围绕 **4 个核心实体域 + 3 个协议化资产域** 组织：
     - **Swarms**：共享域发现、状态、成员、同步与元数据管理；
     - **File System**：通用内容与命名空间读写、检视、搜索、Pin 与版本历史；
     - **Sessions**：统一托管活跃 App 工作台（打开、列举、查看能力／状态、转发调用 App 工具、唤起视图、显式关闭）；
     - **Profile**：当前身份资料、本机配置与 Daemon 运行状态；
     - **Apps (Registry)**、**Templates**、**Skills**：虽底层落在 File
       System，但提供独立的一等工具族以固化 IPAB 的结构化访问与绑定协议。
3. **优先提供 MCP Native Frame（iframe）UI，同时保留 Web UI 共存**：
   - App 交互界面优先以 MCP Apps 原生内嵌 Frame（`ui://`
     资源）形态在支持该协议的 Agent Host 中呈现；
   - 保持 `@ipab/open-sdk` 侧应用零改动（或平滑兼容 M2 协议），并保留本地 Web
     UI 作为独立窗口访问与非 MCP Apps 宿主的兼容回退。
4. **建立显式的 Session 生命周期模型（绝不静默回收）**：
   - Session 的产品隐喻为常驻工作台（类似已打开的编辑器标签页），MCP 连接只是接入工作台的视口；
   - **不进行静默自动回收**：宿主断开连接或关闭 UI 面板仅使 Session 进入脱管（`detached`）状态，保留工作台供后续任意宿主重新接管；
   - 回收 Session 必须是显式动作——由 Agent 主动调用关闭工具（或用户通过 CLI／Console 显式关闭），并在关闭时明确选择**保存结果（Finish）**或**放弃更改（Discard）**。

## 范围与非目标

### 范围

- 常驻 IPAB Daemon 提供受鉴权的回环 MCP Server 端点（复用并强化现有回环 `Host` /
  `Origin` / `Bearer` 安全边界）。
- 提供薄 stdio 代理入口（`ipab mcp`），负责自动拉起 Daemon、发现端点、鉴权转发与断连重连。
- 围绕 Swarms、File System、Sessions、Profile 以及 Apps
  (Registry)、Templates、Skills 7 个领域定义静态稳定工具契约。
- Daemon 内建统一 Session Registry 与 Tool Router，统一承接 CLI `ipab open`
  与 MCP `session_open` 启动的活跃 Session，实现跨终端／跨宿主发现与接管。
- 定义基于静态工具集的 MCP Native Frame（`ui://`）承载与 Web
  UI 共存方案，并与 M3-b `runtime-session-console`
  共享底层 Session 运行态数据源。
- 定义显式 Session 状态机（含 `detached` 保留、显式 `finish`／`discard`
  关闭以及进程异常退出后的显式可见与清理机制）。

### 非目标

- **本阶段不展开细粒度工具审批（Tool Approval
  UX）策略设计**，待工具清单与协议契约收敛后再单独讨论。
- 不破坏或要求重写已基于 `@ipab/open-sdk` 构建的 App 业务代码。
- 不移除独立浏览器 Web UI 访问路径，也不削弱 `ipab doctor`
  等免 App 兜底诊断能力。
- 不将 Daemon MCP 端点暴露到非回环公网接口，也不将 MCP UI iframe 隔离等同于 Node
  App 的宿主机执行沙箱。

## 验收标准

1. **一次注册长期稳定**：Agent Host 配置一次 `ipab mcp`
   后，无论当前是否有活跃 App、无论 Daemon 冷启动或重启，均能持续稳定调用 IPAB 原生工具与 Session 工具。
2. **跨终端／跨宿主接管**：在终端通过 `ipab open` 打开的 App
   Session，可被另一窗口中的 Agent 通过 Daemon
   MCP 的 Session 工具发现、查看能力、调用工具及接管交互，且多窗口间无动态工具列表互相污染。
3. **7 域工具契约清晰可用**：Swarms、File System、Sessions、Profile 以及 Apps
   (Registry)、Templates、Skills 各自通过独立工具暴露，协议化资产读写不依赖 Agent 手工拼装底层 FS 约定路径。
4. **MCP Native Frame 优先与 Web UI 兜底**：在支持 MCP
   Apps 的宿主中可原生渲染 App
   UI；在不支持的宿主中可无损回退为结构化文本工具交互与本地 Web UI 入口。
5. **显式关闭、零静默回收**：Agent 宿主断连或关闭 UI 不会静默销毁 Session 或自动 Finish；活跃与脱管 Session 均可在
   `session_list` 中持续观测，并仅在显式调用关闭（选择保存或放弃）后释放。

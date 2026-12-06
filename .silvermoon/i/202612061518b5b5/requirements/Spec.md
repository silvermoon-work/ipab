# 需求规格：`@ipab/open-sdk` 引入 MCP Apps 支持（最小闭环）

> 所属总追踪 Idea：`202612061518501a`（`ga-release-roadmap` / M2）。

## 问题背景

当前 IPAB 的标准 Open App（`@ipab/open-sdk`）同时暴露本地 Web UI（基于
`@ipab/web-app-sdk` 的浏览器页面）与官方 MCP Streamable
HTTP 服务，但两者仍处于割裂形态：用户需要在外部系统浏览器打开独立页面，而 Agent 在聊天宿主（Agent
Host）内调用工具，无法在对话流中直接呈现与交互同一个 App UI。

官方 **MCP Apps** 规范（`modelcontextprotocol/ext-apps`）通过 `ui://`
资源与工具元数据将交互式视图嵌入支持 MCP Apps 的 Agent
Host 中，让 Human 与 Agent 在同一上下文里协作查看与编辑，非常适合作为 IPAB App
Bundle UI 在 Agent Host 内的优先展示形态。

## 目标与预期结果

1. **在 `@ipab/open-sdk` 中建立 MCP Apps 标准接入能力**：
   - 支持声明与读取 `ui://` UI 资源、在工具元数据中关联 UI 资源，以及与 Agent
     Host 进行能力协商与握手；
   - UI 视图与普通 MCP 工具、Web UI 共享同一套 Open App `Session` 与领域
     `Actions`，只维护一套业务模型与校验逻辑。
2. **打通 IPAB 临时 MCP 服务到 Agent Host 的发现与接入路径**：
   - 明确 IPAB 运行 Open App 后产出的临时回环 MCP 端点如何被 Agent
     Host 发现与接入，避免“SDK 支持协议但宿主接不进来”。
3. **守住生命周期、安全与降级边界**：
   - Agent Host 关闭嵌入 UI 不等于 IPAB Session
     `Finish`，更不会自动提交最终 Bundle 或发布到 Swarm；
   - 不支持 MCP Apps 的 Agent
     Host 自动回退为有意义的纯文本/结构化工具结果；独立浏览器 Web
     UI 仍作为兼容入口与独立访问方式保留；
   - 明确声明 UI iframe 隔离不改变 Node
     App 的宿主机信任边界（IPAB 仍非应用执行沙箱）。
4. **最小闭环实测验证**：
   - 先用 1 个只读系统查看器与
     `bundles/open-note`（小型双格式编辑器）跑通端到端的 MCP
     Apps 展示、Human／Agent 共享编辑、冲突提示、Checkpoint 与 Finish 闭环。

## 范围与非目标

### 范围

- `@ipab/open-sdk` 的 MCP Apps 协议适配（`ui://` 资源、能力协商、与现有
  `Session` / `Actions` 桥接、生命周期解耦）。
- IPAB 运行 Open App 时的 MCP 端点发现与 Agent Host 接入方案调研与最小落地。
- 在 `bundles/open-note`
  与至少 1 个只读查看器上的端到端集成验证与 Web／纯文本回退测试。

### 非目标

- 不移除或废弃 `@ipab/web-app-sdk` 及独立浏览器访问模式。
- 不在本阶段改造 `ipab-slides`、`ipab-incubator`
  等外部仓库中的全部业务应用（外部应用后续通过升级 `@ipab/open-sdk` 平滑接入）。
- 不将 MCP Apps 的前端 iframe 沙箱等同于 Node App 运行时沙箱。

## 验收标准

1. **支持 MCP Apps 的 Host 内闭环**：在支持 MCP Apps 的客户端中调用 `open-note`
   与只读查看器工具，能够正常加载并渲染 `ui://`
   视图，Human 在 UI 中的修改与 Agent 通过工具发起的修改共享同一 Session
   revision，并能显式完成 Checkpoint 与 Finish 提交新 Bundle CID。
2. **生命周期解耦**：关闭 Host 内的 UI 面板不会隐式触发 Session `Finish`
   或静默丢弃已创建的 Checkpoint；显式 Cancel / Close 不会提交最终结果。
3. **无损回退**：在不支持 MCP
   Apps 的普通 MCP 客户端中调用同一工具时，返回有意义的纯文本结果且核心读写操作仍可用；原有独立 Web
   UI 路径保持正常。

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

1. **在 `@ipab/open-sdk` 同包内提供面向 MCP Apps 优先的全新 API
   / 子路径，并保留原有导出继续可用**：
   - 不破坏 `@ipab/open-sdk` 现有 `runOpenApp` / `startOpenApp` / `defineEditor`
     等导出，老应用可继续原样使用；
   - 新 API 支持声明与读取 `ui://` UI 资源、在工具元数据中关联 UI 资源、与 Agent
     Host 进行能力协商与握手，以及双向协作能力（UI 向 Agent 同步当前关注/选中区域的上下文共振，以及 Session 内容迭代后 UI 的动态更新）；
   - UI 视图与普通 MCP 工具、Web UI 共享同一套 Open App `Session` 与领域
     `Actions`，只维护一套业务模型与校验逻辑。
2. **打通对话内直接打开 IPAB Bundle 到 Agent Host 嵌入视图的发现与接入路径**：
   - 保留 `OpenDescriptor` 机制，并补齐面向 Agent
     Host 的最小标准发现与 CLI 桥接入口（用户仅需在 VS
     Code 等 Host 配置固定 IPAB
     MCP 入口，在对话中提出“帮我打开某某”即可打开对应 Bundle 并在对话流中渲染 MCP
     App，无需手工复制随机端口或改写宿主配置）。
3. **守住生命周期、安全与降级边界**：
   - Agent Host 关闭嵌入 UI 不等于 IPAB Session
     `Finish`，更不会自动提交最终 Bundle 或发布到 Swarm；仅在用户显式确认 Finish 时将最终结果作为新 Bundle
     CID 存回 IPAB；
   - 不支持 MCP Apps 的 Agent
     Host 自动回退为有意义的纯文本/结构化工具结果；独立浏览器 Web
     UI 仍作为兼容入口与独立访问方式保留；
   - 明确声明 UI iframe 隔离不改变 Node
     App 的宿主机信任边界（IPAB 仍非应用执行沙箱）。
4. **最小闭环实测验证**：
   - 选定 `bundles/open-note`（小型双格式读写编辑器，增强 Markdown
     / 分块视图与选区上下文共振）验证完整读写闭环：**对话内打开 → 嵌入展示 → 针对具体区块聊天反馈并共振 →
     Agent 迭代内容 & UI 动态更新 → 冲突提示 → Checkpoint / Finish 存回 IPAB**；
   - 选定 `bundles/testcase-viewer`（只读系统查看器，接入 `@ipab/open-sdk`
     只读 Format + MCP Apps）验证只读闭环：**对话内打开指定 test case
     → 嵌入浏览与定位讨论 → 明确拒绝写入**。

## 范围与非目标

### 范围

- `@ipab/open-sdk` 同包内新增面向 MCP Apps 优先的全新 API / 子路径（`ui://`
  资源、能力协商、与 `Session` / `Actions`
  桥接、UI 上下文共振、Session 变更动态更新、生命周期解耦），同时原样保留既有导出与行为。
- 保留 `OpenDescriptor` 并在 CLI / 发现层落地面向 Agent
  Host 的最小标准发现与桥接入口，支持对话内直接打开并接入运行中的 Open
  App 临时 MCP 服务。
- 改造 `bundles/open-note`（读写，增强 Markdown / 分块共振与动态更新）与
  `bundles/testcase-viewer`（只读查看与定位讨论）接入新能力，完成自动化协议/iframe 集成测试、官方参考 Host（如
  `@modelcontextprotocol/ext-apps` `basic-host`）及 VS
  Code 真实宿主实测，以及 Web／纯文本回退测试。

### 非目标

- 不移除、破坏或废弃 `@ipab/open-sdk`
  现有公开导出、`@ipab/web-app-sdk`、`@ipab/bundle-viewer-sdk`
  及独立浏览器访问模式。
- 不在本阶段新建独立 npm 包，也不改造
  `bundles/template-viewer`、`bundles/swarm-explorer` 或
  `ipab-slides`、`ipab-incubator` 等外部仓库中的其他应用（外部应用后续通过升级
  `@ipab/open-sdk` 平滑接入）。
- 不在本阶段修改 IPAB Daemon 常驻代理协议，也不将 MCP
  Apps 的前端 iframe 沙箱等同于 Node App 运行时沙箱。

## 验收标准

1. **支持 MCP Apps 的 Host 内端到端闭环（含 VS
   Code 实测）**：通过自动化协议/iframe 集成测试，并在官方参考 MCP Apps Host（如
   `@modelcontextprotocol/ext-apps` `basic-host`）与 **VS Code**
   真实宿主中实测：
   - **读写闭环（`bundles/open-note`）**：在对话中打开目标 Note
     Bundle 后直接渲染 `ui://`
     视图；Human 在 UI 中定位/选中特定区块给出反馈时，Agent 能感知所指上下文并调用工具迭代内容；UI 能动态刷新显示最新 revision 且在存在未保存本地草稿时给出冲突提示；最终可显式完成 Checkpoint 与 Finish，将结果作为新 Bundle
     CID 存回 IPAB。
   - **只读闭环（`bundles/testcase-viewer`）**：在对话中打开目标 test case
     Bundle 后直接渲染 `ui://`
     视图，支持浏览与定位讨论，且任何写入操作均被明确拒绝。
2. **对话内发现与接入闭环**：通过固定最小标准发现 / CLI 桥接入口，Agent
   Host 能够在对话内直接打开并接入运行中的 Open
   App 临时 MCP 服务，无需用户手工复制随机端口或改写宿主配置。
3. **生命周期解耦**：关闭 Host 内的 UI 面板不会隐式触发 Session `Finish`
   或静默丢弃已创建的 Checkpoint；显式 Cancel / Close 不会提交最终结果。
4. **向后兼容与无损回退**：`@ipab/open-sdk`
   既有导出与测试保持兼容通过；在不支持 MCP
   Apps 的普通 MCP 客户端中调用同一工具时，返回有意义的纯文本/结构化结果且核心读写操作仍可用；原有独立 Web
   UI 路径保持正常。

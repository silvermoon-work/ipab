# 需求规格：Phase 2 — `@ipab/mcp-apps-sdk` 独立零双轨 MCP Apps 层与单 Session 虚拟化

> 所属总追踪 Idea：`202612090608be75`（App SDK Hierarchy 总追踪）。
>
> 前置依赖：Phase 1（`202612090906ae07`，`@ipab/app-sdk`
> 最小内核 ABI 与通用 IPC 信道，已完成并验收：`af4d426` / `09d76ed`）。
>
> 状态：需求规格待确认；前期讨论已沉淀技术规格初稿于
> [technical-spec/Spec.md](../technical-spec/Spec.md)，待本阶段与调研范围确认后按 Phase
> 1 最终契约对齐收口。

## 问题背景

在 Phase 1 确立 `@ipab/app-sdk` 通用内核 ABI 与中性 IPC 子通道（含 `ipab.*`
顶层通道命名空间）后，任意 IPAB App Bundle 都应能够以**零双轨（纯 MCP
Apps，不再支持 Web App）、零 TCP 端口**的方式接入统一 `IPAB Daemon`
MCP，而不必依赖
`@ipab/open-sdk` 或输入 Content Bundle。

同时，`IPAB Daemon` + `Session Shell` 必须为每个活跃 execution
session 提供严格隔离的**单 Session 虚拟化 MCP**，并补齐现有 Shell 与 SessionRegistry 的协议缺口。

## 目标与预期结果

1. 提供独立于 Open 场景、彻底零双轨的
   **`@ipab/mcp-apps-sdk`**（服务端入口 + 纯浏览器 `/view` 入口），基于 Phase
   1 的 `openChannel("ipab.mcp")` 封装标准 MCP `Transport`，`App Process`
   不监听任何 TCP 端口。
2. 用户只需在 `Agent Host` 配置一次统一的
   `MCP Proxy`（`ipab mcp`），即可发现、调用和展示任意接入 `@ipab/mcp-apps-sdk`
   的 App 会话。
3. 确立**单 Session 虚拟化 MCP** 严格隔离边界：每个 `App View`
   只能访问标准 MCP Apps `ui/*` 宿主 `postMessage` 协议以及所属 `App Process`
   后端自身声明的 MCP 工具与资源；**严禁**直连全局 IPAB MCP、`IPAB Daemon`
   系统级 MCP 或跨 Session 访问（若 App 需要系统级能力，一律由 `App Process`
   通过 Layer 0 `capabilities` / `get`/`put` / `openChannel("ipab.sys.*")`
   向内核申请，再封装为自身业务 MCP 工具暴露）。
4. 补齐 `Session Shell` 与 `SessionRegistry`
   的既有协议差异（能力字段统一、能力交集协商、首次输入/结果有序重放、`resources/read`、`_meta`
   保真与普通执行退出归因）。

## 范围与非目标

### 范围

- 实现 `@ipab/mcp-apps-sdk` 服务端（基于 `ipab.mcp` 子通道的 IPC MCP
  `Transport`、工具/视图/资源声明、基于 Layer 0 `get` 的资产读取）与纯浏览器
  `@ipab/mcp-apps-sdk/view` 客户端。
- 在 `IPAB Daemon` 托管的 `ContextServer` 路径接入 `"ipab.mcp"`
  子通道对应的下游 MCP `Client`，并与 `SessionRegistry` 打通发现、路由与清理。
- 落地 `Session Shell` 协议保真修正与自包含离线 CSP 承载边界。
- 提供一个不依赖 Open SDK、无输入 Content Bundle、零 TCP 端口的普通 App
  Bundle 示例与端到端验证。

### 非目标

- 不在 `@ipab/mcp-apps-sdk` 中支持 Web App 双轨或依赖 `@ipab/web-app-sdk`。
- 不在 `Session Shell` / `App View` 层引入 `ipab/*` 视图保留命名空间或允许
  `App View` 经委托直连 `IPAB Daemon` 系统级 MCP。
- 不在本阶段改造 `@ipab/open-sdk`、`open-note` 或其他既有 SDK（归属 Phase
  3：`2026120909067f73`）。
- 本期 `Session Shell`
  不通过放宽全局 CSP 支持外网/特殊权限视图，超范围视图明确报错并回退纯文本
  `session_call`。

## 验收标准

1. **脱离 Open 且零端口的真实应用**：至少一个普通 App Bundle 仅依赖
   `@ipab/app-sdk` + `@ipab/mcp-apps-sdk`，通过 `openChannel("ipab.mcp")`
   接入、不监听任何 TCP 端口、不污染业务 `stdout`，通过统一 `ipab mcp`
   完成工具调用与 `App View` 展示。
2. **单 Session 虚拟化与并行隔离**：两个同名工具/视图的并行 execution 互不串用；`App View`
   仅能访问标准 `ui/*` 宿主协议与所属 `App Process`
   声明的 MCP 工具/资源，无法访问全局 IPAB MCP、`IPAB Daemon`
   系统级 MCP 或跨 Session 资源。
3. **协议保真与生命周期**：标准握手、首次输入/结果重放、`resources/read`、`_meta`
   保真、`visibility` 双向校验以及普通执行正常退出归因全部通过验证。

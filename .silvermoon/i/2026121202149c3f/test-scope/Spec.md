# 测试范围（Test Scope）

> Idea：`2026121202149c3f`（`mcp-apps-esm-viewer`）
> 上游依据：[requirements/Spec.md](../requirements/Spec.md)（AC-01..AC-10）、[technical-spec/Spec.md](../technical-spec/Spec.md)、[technical-spec/Supplemental.md](../technical-spec/Supplemental.md)

## 实现测试（自动化）

- **`@ipab/mcp-apps-sdk` 服务端授权、有界读取与安全封装（`unit`）**
  - **会话级白名单与输入校验（AC-04）**
    - `TC-01：服务端白名单鉴权、CID/路径严格校验与会话撤销`：验证
      `createEmbeddedViewRegistry` 与 `createEmbeddedViewTool` 的精确
      `(cid, entry)` 授权、严格 ASCII
      CID 格式校验、防目录穿越与百分号编码绕过、非文件节点拒绝及
      `disallow`/`revoke` 撤销生效。
  - **字节预算、流中断与安全封装（AC-05）**
    - `TC-02：有界流预算、取消/断流防截断与 CSP <meta> / Module 安全封装`：验证超限字节预算、取消信号、流中断与非法 UTF-8 均显式报错不渲染截断内容，并验证
      `<meta CSP>` 注入位置、`"module"` 壳的 `</script`/`<!--` 转义及前置
      `error`/`unhandledrejection` 上报注册。
- **`@ipab/mcp-apps-sdk/view` 浏览器宿主控制器与子视图协议（`unit`）**
  - **惰性加载、缓存、热更新、防竞态与局部故障隔离（AC-02、AC-06、AC-07）**
    - `TC-03：浏览器宿主控制器（惰性加载、缓存、热更新、防竞态与超时/错误隔离）`：验证
      `createEmbeddedViewHost` 与 `connectEmbeddedView`
      的惰性挂载、成功缓存与失败不缓存、同视图零重载 `render` 热更新、`mountSeq`
      防切层竞态、`event.source` + `instanceId`
      强校验、握手超时诊断与局部错误态隔离。
- **跨宿主能力声明与传播（`apps/cli` & `@ipab/mcp-apps-sdk/view`，`unit` /
  `mock`）**
  - **Daemon Browser Host、Daemon MCP Shell 与 SDK 能力检测（AC-08）**
    - `TC-04：Daemon Browser Host、Daemon MCP Shell 与 SDK 能力协商`：验证
      `daemon-browser-host` 声明 `embeddedViews: { srcdoc: true }`
      且不放宽任何 CSP，`daemon-mcp-shell` 忠实透传外层禁用或声明
      `nestedLevel: 2`（不伪造支持），以及 `detectEmbeddedViewSupport` 的
      `supported`/`unsupported`/`unknown` 分支判定。
- **`@ipab/open-sdk` 集成与会话生命周期不变性（`unit` / `mock`）**
  - **OpenSession 导出集成与无副作用卸载（AC-09）**
    - `TC-05：Open SDK 导出集成与生命周期不变性`：验证 `@ipab/open-sdk/mcp-apps`
      与 `@ipab/open-sdk/mcp-apps/view` 完整重导出及与 `defineMcpApp` /
      `createMcpAppServer` 的闭环调用，并确认子视图卸载、错误态及 View
      teardown 绝不隐式触发 Open Session 的 `finish` 或 `cancel`。
- **`apps/cli` 真实浏览器端到端验证（`release-e2e`）**
  - **真实 App CAR → Daemon Browser Host
    → 无头 Chromium/Edge 渲染与隔离（AC-01、AC-02、AC-03、AC-05）**
    - `TC-06：真实 App CAR 到真实浏览器的嵌套 srcdoc、顶层 await、热更新与强隔离 E2E`：验证零端口 App
      CAR 经 IPC/`ipab.mcp` 在真实无头浏览器中渲染无 `allow-same-origin` 的嵌套
      `srcdoc` iframe、执行内联 `<script type="module">` 顶层
      `await`、零重载热更新，以及浏览器真实拦截跨 iframe DOM 访问、伪造 MCP
      RPC 与外链 `fetch`。
  - **离线冷启动与真实链路越权拒绝（AC-04、AC-10）**
    - `TC-07：离线本地 Store 冷启动与真实 IPC/MCP 越权/穿越拒绝 E2E`：验证完整本地 Store 下断网新开会话可正常加载子视图，且经真实 IPC/`ipab.mcp`
      发送未授权 CID、路径穿越及编码绕过请求均被服务端显式拒绝。

## 部署测试（端到端／手工）

- **用户验收 Demo 交互验证（`examples/embedded-view-demo`）**
  - **类 Craft 容器端到端交互与安全自检（AC-01..AC-10）**
    - `TC-08：用户验收 Demo（examples/embedded-view-demo）端到端交互走查`：验证一键打包并离线启动 Demo 后，用户在真实浏览器中亲手完成三层导航（HTML
      / ESM 顶层 `await` / 故障隔离）、`content`/`sample`
      热更新、快速切层防竞态、缓存观测与安全边界自检，并确认关闭视图不触发意外会话终止。

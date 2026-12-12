# 容器型 MCP App 支持内容寻址的沙箱嵌入式子视图（Embedded Viewer）

## 状态与优先级

- Idea：`2026121202149c3f`；当前 alias：`mcp-apps-esm-viewer`。
- 优先级：**高，核心兼容性与架构能力需求（解除 `ipab-incubator` Craft App 零端口
  `ipab.mcp` 迁移阻塞）**。
- 定位确认：用户已确认**方案 1（视图／面板级沙箱嵌入式子视图）**——面向单屏 1 至数个视图／面板级子视图实例（如 Craft 主预览面板、仪表盘面板、完整子视图），在不放宽严格 CSP 的前提下提供强隔离与跨 MCP
  Host 兼容性；文档内高密度内联内容块场景另立 Idea
  `202612120546ef71`（`mcp-apps-inline-blocks`）独立演进。
- 接受策略：用户已显式授权将 `research-scope`、`technical-spec`、`test-scope`
  调整为 `delegated`（与默认 `delegated` 的 `test-spec`、`implementation`
  一并委托推进）；`deployment` 保持
  `consensus`，待最终提供可运行 Demo 由用户亲手验收并确认。
- 当前状态：`requirements` 规格已按用户确认修订，待提交并记录 `submit` /
  `accept` 后进入后续阶段。

## 问题背景

### 消费方的真实业务问题

来源上下文：[ipab-incubator 升级与 Craft 迁移阻塞](agent-host-session://ahp-session/d7ac5501-424d-4725-bffc-005577244d85)
及 Craft 原始需求规格
[requirements/Spec.md](D:/Code/ipab-incubator.worktrees/ipab-cli-daemon-sdk-updates/.silvermoon/i/2026120616280875/requirements/Spec.md)。

Craft 是一个通用分层造物容器（`craft` + `blueprint`）：

- 一个 `blueprint`
  定义若干自底向上的抽象楼层（例如软件工程的各阶段、项目主站的各层、演示文稿的各层）。
- 不同蓝图、不同楼层的产物格式和呈现形态完全不同（Markdown、YAML、结构图、成品页面预览等），通用容器 App 无法将所有楼层的渲染器写死在自身代码里，也不允许退回隐式默认文本视图。
- 因此，Craft（以及未来类似的聚合/容器型 IPAB App）真正需要解决的业务问题是：
  1. **内容寻址的可扩展内嵌可视化**：蓝图通过 DAG 硬链为每个楼层显式绑定一个
     `viewer/` Content Bundle；用户在容器中选中某层（或切换 `content` /
     `sample`）时，将对应数据交给该层绑定的 Viewer 在预览区渲染。
  2. **离线确定性与自包含**：Viewer 按精确 CID 寻址，离线可用，不依赖远程 CDN 或宿主隐式回退。
  3. **局部故障隔离**：某个楼层缺失 Viewer 或渲染失败，仅影响当前预览区，不破坏容器导航、状态总览及其他楼层。

### 旧解法与当前 MCP Apps 架构的冲突

Craft 早期基于 `@ipab/web-app-sdk` 实现时，顺势采用了“自建回环 HTTP
`/resources/viewer/<cid>/<entry>` + 浏览器动态 `import()`
裸 ESM + 同 realm 注入宿主 React 实例”的方案（见
[main.ts](D:/Code/ipab-incubator.worktrees/ipab-cli-daemon-sdk-updates/bundles/craft-app/src/web/main.ts)
与
[craft-server.ts](D:/Code/ipab-incubator.worktrees/ipab-cli-daemon-sdk-updates/bundles/craft-app/src/server/craft-server.ts)）。

随着 IPAB 收敛为零端口单轨 MCP Apps 架构（App 通过 `openChannel("ipab.mcp")`
暴露同一套 `ui://` View，同时运行在
[Daemon 浏览器宿主](../../../../apps/cli/src/daemon-browser-host.ts) 与外部 MCP
Agent Host 的 [Daemon MCP Shell](../../../../apps/cli/src/daemon-mcp-shell.ts)
中，并默认运行于 `sandbox="allow-scripts allow-forms"` opaque iframe 与
`default-src 'none'` / `connect-src 'none'`
严格 CSP 之下），强行在核心仓延续旧解法会带来三个结构性问题：

1. **跨宿主分裂**：外部 MCP Agent
   Host 中的 iframe 无法访问 Daemon 回环 HTTP 端点，也难以指望第三方宿主放行
   `script-src blob:`；为 Daemon 浏览器单独开私有 HTTP ESM 路由会破坏“同一套
   `ui://` View 跨宿主运行”的单轨原则。
2. **框架与版本强耦合**：Viewer 按 CID 不可变归档，依赖宿主注入特定版本的 React 实例会导致宿主升级或换技术栈时历史 Viewer 失效，也限制了 Viewer 作者使用原生 HTML/CSS/JS 等更自然的表达方式。
3. **隔离边界偏弱**：同 realm 动态执行与容器共享 JS 上下文、DOM 和样式，更容易发生全局污染或触达宿主与 MCP 的通信通道。

### 核心方案方向（方案 1：视图／面板级沙箱嵌入式子视图）

放弃“同 realm 动态
`import()` + 注入宿主 React”的旧路径，改由核心仓提供面向**视图／面板级（View /
Panel-level）**的 **MCP Apps 原生沙箱嵌入式子视图（Nested Sandboxed `srcdoc`
View）**
能力，适用于单屏 1 至数个嵌入实例的典型场景（如 Craft 主预览面板、仪表盘面板、独立功能子视图）：

- Viewer 内容经由当前会话授权的**标准 MCP 通道**（`tools/call` /
  `resources/read`）按需交付给容器 View，App 保持零端口；
- 容器 View 在预览区使用受限嵌套
  `<iframe sandbox="allow-scripts" srcdoc="...">`（无
  `allow-same-origin`）承载子视图，在不放宽严格 CSP 的前提下提供强隔离与跨 MCP
  Host 兼容性；
- 容器与子视图之间通过极简、显式版本、框架无关的 `postMessage`
  协议交换数据与状态（下发渲染载荷、接收就绪/高度/错误报告），既解耦宿主前端框架，也不阻塞未来轻量内联内容块方向的演进；
- 消费方（Craft）同步演进其 Viewer 契约以适配沙箱子视图模型（不再依赖宿主 React 注入）。

## 目标与预期结果

1. **标准 MCP 通路、零端口、跨宿主一致**：容器型 MCP App 通过
   `@ipab/mcp-apps-sdk`（及 `@ipab/open-sdk`
   一致封装）即可安全加载内容寻址的嵌入式子视图，无需 App 另开 HTTP 监听，也不引入 Daemon 浏览器专属私有 HTTP 模块路由。
2. **强隔离与技术栈无关**：子视图运行在独立的 opaque 沙箱 iframe 中，DOM、CSS、JS
   realm 与运行时错误彻底隔离；子视图可使用标准 HTML/CSS/浏览器原生 ESM（如内联
   `<script type="module">`、顶层 `await` 等），不绑定宿主 React 版本。
3. **会话级内容寻址授权与严格安全边界**：仅授权读取当前会话明确登记的精确 Viewer
   CID 及获准文件，保留路径规范化、字节预算、严格 CSP 与 opaque 沙箱，不演变为任意 CID 或主机文件代理。
4. **惰性加载、交互与生命周期不退化**：选中预览时才加载子视图，支持按准确内容身份缓存、快速切层防竞态、SSR 初始壳与局部错误提示；子视图销毁或报错不隐式触发 Open
   Session 的 Finish / Cancel。
5. **可验证的跨宿主兼容性与迁移路径**：明确 Daemon 浏览器宿主与外部 MCP Agent
   Host 对嵌套 `srcdoc`
   子视图的实际支持边界与能力检测方式，提供最小可运行 SDK 示例及 Craft 迁移指南。

## 范围与非目标

### 首轮必需范围

- **服务端授权与有界加载能力**（优先落在 `@ipab/mcp-apps-sdk`，`@ipab/open-sdk`
  保持一致导出与集成）：
  - 允许容器 App 按当前会话登记精确的获准 Viewer
    CID 白名单（而非开放任意 CID）；
  - 通过标准 MCP 资源/工具链路有界读取 Viewer
    Bundle 内容，并交付自包含的沙箱子视图 HTML 载荷（同时在调研与设计阶段评估是否提供“将轻量子脚本封装为受控 HTML”的便捷辅助，降低简单 Viewer 的编写成本）。
- **前端宿主嵌入容器与极简通信协议**（`@ipab/mcp-apps-sdk/view` 及
  `@ipab/open-sdk/mcp-apps/view`）：
  - 在容器 View 内安全挂载、更新和销毁受限嵌套 `srcdoc` iframe；
  - 定义容器与子视图之间的极简 `postMessage`
    协议：握手就绪、下发业务数据载荷（如 Craft 的
    `bundle`、`entryText`、`filesText`、`mode`、`level`
    等结构化数据）、上报自适应高度与渲染错误；
  - 内置按精确内容身份缓存、惰性加载、切层防过期覆盖与局部错误状态。
- **宿主 CSP 与跨宿主能力边界**（`apps/cli` 中
  `daemon-browser-host.ts`、`daemon-mcp-shell.ts` 及相关协议）：
  - 核实并确保 Daemon 浏览器宿主与 `ui://ipab/session-host`
    在不笼统放开 CSP、不添加 `allow-same-origin` 的前提下支持受限嵌套 `srcdoc`
    子视图；
  - 提供明确的能力/诊断机制：当运行在禁止嵌套 iframe 或受限的外部 MCP Agent
    Host 时，能被清晰识别并给出明确提示，不静默失败。
- **端到端验证、最小示例与迁移文档**：
  - 真实 App CAR → CLI/Daemon → IPC/`ipab.mcp` → 浏览器渲染的自动化测试；
  - 核心仓最小可运行容器示例与 Craft 从旧 `createViewer({ React })`
    迁移到沙箱子视图的说明文档。

### 可选扩展（不作为首轮硬阻塞）

- **子视图多文件/相对静态资源支持**：首轮以自包含单入口 Viewer 为必需基线；若后续支持多文件/相对资源内联或受控读取，须显式限制在当前会话获准的 Viewer
  Bundle 文件集合与总字节预算内。
- **完整 MCP
  App 递归嵌套**：首轮聚焦无独立后端会话的展示/交互型嵌入式 Viewer，不要求在子视图内部再挂载完整独立 MCP
  App Session 协议栈。

### 明确非目标与后续演进边界

- **不面向文档内高密度内联内容块（独立演进）**：单篇文档／笔记／画布中嵌入数十个自定义内容块（需共享跨块文本选中、轻量 Shadow
  DOM 或声明式 DOM 渲染等）不在本 Idea 范围内，不会强行套用“每块一个
  `<iframe>`”的重型方案。该方向已由独立 Idea
  `202612120546ef71`（`mcp-apps-inline-blocks`）建档跟踪；本 Idea 保持 Viewer 数据与呈现契约框架无关，不阻塞未来内联内容块能力演进。
- **不延续旧 Web App 解法**：不在核心仓支持“同 realm 动态 `import()`
  裸 ESM + 宿主注入 React”契约；不在 Daemon 浏览器宿主新增会话级 HTTP
  ESM 端点，也不放开 `script-src blob:` 或 `unsafe-eval`。
- **不破坏零端口单轨架构**：不新增 App 自有 HTTP 监听，不恢复 `@ipab/open-sdk`
  已移除的回环 HTTP `/mcp` 与 `stdout OpenDescriptor` 双轨。
- **不开放越权访问**：不提供任意 CID
  Gateway、主机路径/文件系统代理、远程 CDN/npm 依赖加载或隐式远程脚本执行。
- **不削弱沙箱与安全基线**：不向容器或子视图添加
  `allow-same-origin`，不笼统放开远程 `script-src` / `connect-src`。
- **不承诺抢占式隔离恶意死循环**：错误隔离覆盖加载、解析、通信、运行时异常与异步竞态，不承诺在浏览器单进程模型下抢占终止恶意 CPU 死循环。
- **本轮不直接改写消费方与不自动发版**：本 Idea 不直接修改 `ipab-incubator`
  仓库代码，不发布 npm，不替消费方宣布迁移完成。

## 功能与安全要求

### R1. 零端口标准 MCP 交付通路

- 嵌入式子视图的载荷获取完全通过现有零端口 `ipab.mcp` 通道（标准 MCP
  `resources/read` 或 `tools/call`）完成，App 进程不监听任何端口。
- 载荷获取与渲染在 Daemon 浏览器宿主下必须完整可用；在外部 MCP Agent Host（经由
  `ui://ipab/session-host`）下复用同一套 `ui://`
  View 协议，不引入仅限 Daemon 浏览器的私有 HTTP 旁路。

### R2. 沙箱隔离与子视图通信契约

- 子视图运行在独立的受限嵌套 `<iframe sandbox="allow-scripts">`（禁止
  `allow-same-origin`、`allow-top-navigation` 等提权属性）中，通过 `srcdoc`
  加载。
- 子视图内支持标准 HTML、CSS 与浏览器原生内联 ESM（`<script type="module">`、严格模式、顶层
  `await` 等），不依赖宿主注入 React 或其他前端框架。
- 容器与子视图之间定义明确、可版本化的极简 `postMessage` 协议，至少覆盖：
  - 就绪握手与来源绑定（校验
    `event.source === iframe.contentWindow`，忽略无关或伪造消息）；
  - 容器向子视图下发结构化渲染数据，且支持数据更新（如切换 `content` / `sample`
    或内容变更）而不必强耦合特定业务字段名；
  - 子视图向容器上报内容高度（可选自适应）与明确错误信息；
  - 容器卸载或切换子视图时能够干净销毁旧 iframe 与消息监听。

### R3. 会话级内容寻址授权与有界读取

- 服务端仅允许读取当前会话显式授权的精确
  `(viewerCid, entry)`（及显式声明的获准子文件），拒绝未登记的任意 CID、错误入口路径、目录穿越、反斜线、绝对路径、编码绕过、控制字符与非文件节点。
- 复用并明确单文件与总载荷的有限字节预算，防止通过大文件或载荷膨胀突破既有 MCP/RPC 传输上限；超限、取消或流中断必须显式失败，不得截断后冒充完整子视图渲染。
- 跨会话或会话关闭后，旧会话的授权上下文不可被其他会话复用或继续发起读取。

### R4. CSP 与宿主安全边界

- 子视图继承并遵守严格安全边界：不得允许未声明的远程脚本、远程 `connect-src`
  或任意外链请求；离线模式下（本地 Store 具备完整内容块）必须完全可用。
- 在 Daemon 浏览器宿主与 `ui://ipab/session-host` 中，核实嵌套 `srcdoc`
  iframe 所需的最小 CSP 规则，确保不放开
  `allow-same-origin`、`unsafe-eval`、`blob:` 或任意远程域。
- 子视图不能直接访问容器 DOM、容器 JS 上下文或容器与宿主之间的 MCP RPC 通道。

### R5. 惰性加载、缓存、防竞态与错误隔离

- **惰性加载**：打开容器、SSR 渲染初始壳或枚举楼层时，不预加载或执行未选中的 Viewer；仅在用户实际选中需要渲染的预览时加载对应子视图。
- **准确缓存**：在当前会话与容器实例生命周期内，按精确内容身份（`viewerCid` + 规范化入口）缓存已获取的子视图载荷，避免反复读取；不同 CID/入口不串用。失败不污染其他身份，并定义清晰的重试与清理策略。
- **防竞态**：用户快速切换楼层或切换 `content` / `sample`
  时，过期的异步加载或旧 iframe 发来的延迟消息不得覆盖当前预览区状态。
- **局部错误隔离**：缺失 Viewer、读取超限、解析失败、子视图初始化超时或子视图上报运行时错误时，仅在当前预览区展示明确错误信息（无隐式默认 Viewer 回退），宿主导航、状态面板与其他楼层预览保持正常可用。
- **SSR 与交互兼容**：保留容器自身的 SSR 初始壳与客户端 hydration（服务端不执行浏览器子视图），支持 Craft 的楼层切换、沿用下层表达（`inheriting`）、本层
  `sample` 预览等全部交互不退化。

### R6. 跨宿主能力边界与生命周期纪律

- 区分 Daemon 浏览器宿主与外部 MCP Agent Host 的实际支持状态：在
  `research-scope` 阶段实证外部宿主对嵌套 `srcdoc`
  iframe 的支持情况，并在协议/SDK 中提供明确的能力声明或运行时诊断，不支持时给出清晰可读的原因与指引，不静默空白或降级为不安全执行方式。
- 容器 View 的 teardown、子视图切换/销毁、预览区报错或关闭浏览器标签页，均不得隐式触发 Open
  Session 的 Finish、Cancel 或结果提交。

### R7. 端到端验证、示例与迁移文档

- 提供可复现的自动化验证，覆盖真实构建后的 App
  CAR、真实 CLI/Daemon 子进程、IPC/`ipab.mcp` 通道及真实浏览器中的嵌套 `srcdoc`
  子视图渲染与通信，不用 mock iframe 或字符串断言替代真实浏览器验证。
- 提供最小可运行 SDK 示例（展示服务端白名单授权、前端挂载子视图、数据传递、高度/错误上报与清理）及迁移文档：明确所需最低
  `@ipab/cli` / `@ipab/mcp-apps-sdk` / `@ipab/open-sdk`
  版本（待实现后据实填写），并给出 Craft 从 `createViewer({ React })`
  迁移到沙箱子视图契约的对照指南。

## 验收标准

以下均为完成本需求的必要客观条件（具体测试步骤将在 `test-scope` / `test-spec`
展开）：

| ID                         | 可观察的通过条件                                                                                                                                                                                                                        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-01 零端口标准通路       | 真实 App CAR 经 IPC/`ipab.mcp` 在 Daemon 浏览器宿主中加载并渲染内容寻址子视图；App 无新增 HTTP 监听，Daemon 无新增私有 ESM HTTP 端点。                                                                                                  |
| AC-02 沙箱与通信协议       | 子视图在无 `allow-same-origin` 的嵌套 `srcdoc` iframe 中运行，完成握手、接收容器下发数据（支持热更新）并正确渲染；支持内联 `<script type="module">`（含顶层 `await`），且不依赖宿主 React 注入；高度/错误消息仅接受当前活动子视图来源。 |
| AC-03 强隔离验证           | 子视图无法读取或修改容器 DOM、全局变量或冒充容器调用 MCP RPC；子视图样式不泄漏到容器，容器样式不意外破坏子视图。                                                                                                                        |
| AC-04 会话授权与路径校验   | 拒绝未授权 CID、错误入口路径、目录穿越、编码绕过、反斜线、绝对路径与非文件节点；跨会话无法读取未获准 Viewer；关闭会话后拒绝新读取。                                                                                                     |
| AC-05 预算与安全边界       | 超过规定字节预算、请求取消或流中断时显式报错且不渲染截断内容；未声明的远程脚本/网络请求被 CSP 拒绝，未放开 `unsafe-eval` / `blob:` / 任意远程域。                                                                                       |
| AC-06 惰性加载与防竞态     | 容器打开与 SSR 不加载未选中 Viewer；选中后才加载并按准确内容身份缓存；快速切层或切换 `content` / `sample` 时过期结果与旧 iframe 消息不覆盖当前视图。                                                                                    |
| AC-07 局部错误隔离         | 未选中 Viewer 缺失或损坏不阻止容器打开；选中后出现缺失、加载失败、初始化超时或子视图运行时报错时，预览区显示明确错误（无隐式默认回退），导航与其余视图保持可用。                                                                        |
| AC-08 跨宿主能力与诊断     | Daemon 浏览器宿主端到端通过；`ui://ipab/session-host` 路径经实测明确其支持状态或受限宿主诊断行为，不支持时给出明确提示而不静默失败。                                                                                                    |
| AC-09 生命周期不退化       | 子视图卸载、预览区报错、View teardown 或标签页关闭均不隐式触发 Finish / Cancel / 结果提交；显式生命周期操作不回归。                                                                                                                     |
| AC-10 离线、示例与迁移文档 | 所需内容块完整在本地 Store 时，断开外部网络仍可新开会话并加载子视图；核心仓具备最小可运行 SDK 示例、实测验证证据及 Craft 迁移指南。                                                                                                     |

## 已确认决策

1. **方案定位与消费方契约演进（已确认）**：采纳方案 1（视图／面板级沙箱嵌入式子视图），Craft
   Viewer 契约演进为框架无关的沙箱子视图与 `postMessage`
   数据协议；高密度内联内容块由独立 Idea
   `202612120546ef71`（`mcp-apps-inline-blocks`）建档跟踪。
2. **阶段接受策略（已确认）**：`research-scope`、`technical-spec`、`test-scope`
   显式委托为 `delegated`（`test-spec` 与 `implementation` 沿用默认
   `delegated`）；`deployment` 保持
   `consensus`，待最终可运行 Demo 交付后由用户验收确认。

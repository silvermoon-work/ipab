# 调研范围

> **Idea ID**：`2026121313196673`（US-01：在选定 Swarm 中找到内容）
>
> 本文件列出进入 `technical-spec` 阶段前需要调研的关键问题；核心设计问题标记为
> `[x]`，补充工程问题标记为 `[ ]`。

## 待调研关键问题

| 用户关注 | 调研问题 |
| -------- | -------- |
| [x] | **问题 1：成熟 File Explorer 与 Command Palette / Spotlight 方案调研与适配评估** — 有哪些成熟的 React File Explorer 与 Command Palette / Spotlight 组件或交互方案可供复用，它们与现有 System Console（React/Vite 单文件离线构建、内置 CAR 打包、Web + MCP Apps 双入口、窄屏抽屉/单栏、键盘导航与按需加载边界）的适配度与依赖成本如何对比？ |
| [x] | **问题 2：宿主能力扩展与最小安全边界契约** — 如何在 `apps/cli/src/system-console.ts` 与 `ConsoleClientPort` 中复用现有 Daemon/CLI 的 `fs ls`、`fs stat`、`fs search`、`profile` 能力，为 System Console 暴露最小、有类型、有 Swarm 作用域且经精确内置 App CID 鉴权的按需目录浏览、元数据/简介读取、全 Swarm 搜索及 Profile 名称读取（含未配置时降级为 `Profile`）接口，同时不暴露 Daemon token、不引入写操作或任意命令执行，也不扩大 `swarm-explorer` 权限？ |
| [x] | **问题 3：现有 UnixFS / Bundle 浏览与搜索语义复用** — `bundles/swarm-explorer` 与 `apps/cli`（`swarm-fs*.ts`、`unixfs-tree.ts` 等）中已有的目录列举、Bundle 识别、名称/简介（`description`）提取与全 Swarm 搜索（覆盖 Bundle 及含 Bundle 内文件的普通文件路径与目录，不含正文全文）语义如何定义？如何避免重复实现或语义漂移，并在列表中兼顾“选中 Bundle 看基本信息”与“进入查看其内部目录与文件”？ |
| [x] | **问题 4：空态、截断、失败与内容不可用的状态边界语义** — 在按需目录浏览与全 Swarm 搜索中，宿主与前端应如何准确区分并呈现「空目录」「搜索无匹配」「读取失败（支持重试）」「达到读取/结果上限截断」与「名称记录存在但内容不可用（区分找到记录与可取得内容）」，确保绝不以空列表冒充成功或将部分结果呈现为全部？ |
| [x] | **问题 5：与 US-02 已交付代码的集成与三段式顶栏交互架构** — 如何基于 `bundles/system-console/src/shared/swarm-context.tsx` 与 `ConsoleApp.tsx` 演进三段式顶栏（左 `Files`/`Sessions`、中全局 Spotlight 触发框、右合并的「Swarm & Profile」下拉入口）、本机全局视图（`Overview`/`Swarms`/`Storage`/`Diagnostics`）替代主视图切换并保留 `Files` 原浏览路径，以及切域时目录、详情与 Spotlight 搜索的异步竞态隔离与状态重置（完整保留 US-02 切换语义与外部登记变动保护）？ |
| [x] | **问题 6：CID 内容链接格式规范与交接语义** — 现有 IPAB 体系中指向确定 Bundle/内容的 CID 内容链接格式规范是什么，如何在详情区与 Spotlight 预览区复用同一只读引用格式，避免新增引用机制？ |
| [ ] | **补充问题 1：Web 与受限 MCP Apps 宿主环境中的剪贴板复制与反馈机制** — 在浏览器及可能限制 `navigator.clipboard` 的 MCP Apps iframe/宿主环境中，如何可靠执行 CID 内容链接复制、准确判定成功或失败并给出即时提示与安全降级？ |
| [ ] | **补充问题 2：CAR 离线打包体积、样式隔离与窄屏响应式适配** — 引入或适配 File Explorer 与 Spotlight 方案后，如何控制 `console.html` 与内置 `app.car` 离线打包体积，并在现有 `style.css` 明暗主题变量与 `760px` 断点下实现宽屏三栏/并排与窄屏抽屉/单栏平滑切换？ |
| [ ] | **补充问题 3：自动化测试、Mock Fixture 兼容性与内置 Bundle 构建验证链路** — 扩展 `SystemConsolePorts`、`ConsoleClientPort` 与 `ConsoleApp` 后，如何保持既有测试与 Mock 兼容、覆盖目录按需加载/搜索/状态边界/切域竞态等用例，并完成 `bundles/system-console` 构建、内置 `app.car` 重打与 `@ipab/cli` 联动验证？ |

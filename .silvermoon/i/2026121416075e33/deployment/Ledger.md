# 部署记录（Ledger）

> Idea：`2026121416075e33`（`UX-01`：顶栏导航与系统管理 UI 重构）
>
> 当前阶段状态：`deployment`（`consensus`，待用户亲手验收并明确接受，尚未记录
> `accept`）

## 部署内容（部署了哪些东西）

### 版本与构建产物

- **实现提交**：`b08cc7a341a15d6a2234da28b657b552e6ee01ce`
- **CLI 版本**：`@ipab/cli` `0.1.0-rc.23`
- **构建与链接命令**：
  - `pnpm --filter @ipab/system-console build`
  - `pnpm --filter @ipab/cli build`
  - `pnpm link-cli`
- **Builtin Console CAR**：`apps/cli/dist/builtins/app.console.car`（与
  `bundles/system-console/dist/app.car` 同构）
- **App Bundle
  CID**：`bafybeiht3ztwkrgwrzz7wcpoebc3b4mbeh4utkfturmrtbl7cb6wb5g3am`
- **Schema CID**：`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`

### 目标环境与运行态绑定

- **本机 Daemon**：已重启并在线运行
  - PID：`23124`
  - 端口：`50543`
  - `stateDir`：`C:\Users\leescott.REDMOND\AppData\Local\ipab`
- **Local Swarm 绑定**：`ipab://local/apps/system-console`
  - 通过 CAS 由旧版
    `bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq` 更新至
    `bafybeiht3ztwkrgwrzz7wcpoebc3b4mbeh4utkfturmrtbl7cb6wb5g3am`
  - 更新后 Local Swarm
    HEAD：`bafyreiap2pf43ekcz52rm7klywtek2wcgwnxcn3vzg3z7pltfz3yfoycsu`
- **活跃访问入口**：
  - MCP Apps 会话：`s51`（状态
    `active`，`viewUri: ui://ipab/system-console`，App CID
    `bafybeiht3ztwkrgwrzz7wcpoebc3b4mbeh4utkfturmrtbl7cb6wb5g3am`，保持在线供直接验收）
  - 可选 Web 入口：可通过
    `session_exec({ app: "builtin://console", openBrowser: true })`
    在外部浏览器打开

### 回滚说明

- 如需回退 Local Swarm 绑定，可使用 CAS 将 `ipab://local/apps/system-console`
  重新绑定至旧版 CID
  `bafybeieoet5o4ns4hikqlrfah6dpbijkp3mf6qlle5gzcllpxqqfdto6kq`（`expectCid: "bafybeiht3ztwkrgwrzz7wcpoebc3b4mbeh4utkfturmrtbl7cb6wb5g3am"`）。
- 如需回退本机内置 `builtin://console` 产物，可切回先前提交重新执行
  `pnpm --filter @ipab/system-console build`、`pnpm --filter @ipab/cli build`、`pnpm link-cli`
  并重启 Daemon。

## Agent 自测记录（验了哪些东西）

### 1. MCP Apps 启动与会话状态验证

- **启动方式**：调用
  `session_exec({ app: "builtin://console", openBrowser: false })`
- **结果**：成功创建并保持活跃会话 `s51`（状态
  `active`，`viewUri: ui://ipab/system-console`，实际加载 App CID 为
  `bafybeiht3ztwkrgwrzz7wcpoebc3b4mbeh4utkfturmrtbl7cb6wb5g3am`）。

### 2. 核心领域工具实测（真实 Daemon 环境，7/7 通过）

| 领域工具              | 实测返回结果                                                                                                        | 结论 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ---- |
| `console_overview`    | 1 active（`s51`）、40 sessions、100 recent history、2 connections、145 MiB cached（`complete: false`）、0 conflicts | 通过 |
| `console_profile`     | `displayName: "MCP User"`                                                                                           | 通过 |
| `console_connections` | 2 条连接（`local:builtin` + `legacy` `scott-fleet`）                                                                | 通过 |
| `console_swarms`      | 2 个已登记空间（`default=resolved` -> `local:builtin`）                                                             | 通过 |
| `console_storage`     | cached 145 MiB、`reclaimableBytes: null`、`complete: false`（`incompleteReason: "timeout"`）、包含 `overlapNote`    | 通过 |
| `console_diagnostics` | 0 retained events                                                                                                   | 通过 |
| `console_runs`        | 返回 25 条记录，首条为当前活跃会话 `s51`（`@ipab/system-console`）                                                  | 通过 |

## 用户验收指引

> 本阶段默认
> `consensus`，尚未接受。请用户亲手在真实界面中完成以下检查并明确反馈是否接受。

### 验收入口

- **MCP Apps 入口**：直接查看当前保持在线的会话
  `s51`（`viewUri: ui://ipab/system-console`）。
- **可选 Web 入口**：如需在浏览器独立对照验收，可通过
  `session_exec({ app: "builtin://console", openBrowser: true })` 打开 Web UI。

### 验收检查清单（对应 `TC-15` / `TC-16`）

1. **顶栏分段导航与活跃轻计数**：检查顶栏 `文件` \| `会话`
   分段切换是否清晰流畅，活跃会话轻计数显示准确。
2. **瘦身「空间 & 身份」下拉菜单**：打开顶栏右侧/身份入口的「空间 & 身份」下拉菜单，确认结构精简、空间切换与系统管理入口清晰。
3. **会话页脱壳单行工具栏与可视高度**：切换到 `会话`
   视图，确认工具栏为单行脱壳布局，会话列表可视高度充裕、无冗余外框挤压。
4. **系统管理左窄侧栏与 4 个中文模块**：进入系统管理，确认左侧窄侧栏包含 4 个中文模块，且技术细节收纳在
   `<details>` 折叠区中默认不干扰主视线。
5. **「← 返回工作区」回退状态**：点击系统管理中的「← 返回工作区」，确认能够正确返回先前的工作区视图状态。
6. **主题与窄屏响应式表现**：切换浅色 / 暗色模式，并在 `<= 760px`
   窄屏宽度下检查整体布局，确认对比度正常且无横向滚动条。

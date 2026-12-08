# 部署记录（Ledger）：IPAB System Console

> 本阶段采用 **`consensus`** 策略，由 Agent 完成真实部署自测并 `submit`，
> 最终必须由用户亲手操作验证并明确接受后方可记录
> `accept`（`authority: "user"`）。

## 部署内容（部署了哪些东西）

- **代码提交**：
  - 主实现：`8dc48fb7e12d2a4a402bae2fcad73d7db9138d33`
  - 惰性 SQLite 启动优化：`a4761534f98d3b4d89de29f0814bf6c316d5b45e`
  - `implementation` 已委托接受：`050809f97c2135e888c4b4d22faa706856d1260d`
- **交付产物与环境**：
  - 本地工作区已构建 `@ipab/cli@0.1.0-rc.18`（Node `26.14.0` / pnpm `11.28.12` /
    Windows，未推送 npm registry，未向任何远端 Swarm 写入或注册）；
  - 随包内置 CAR：`apps/cli/dist/builtins/app.system-console.car`（大小
    `4,760,772` 字节）；
  - 随包精确内置 App
    CID：`bafybeibze4yu4pa6i5rh4lggizmdkwnsrsggkjwrgok2j5umc2ksxci3gi`（只读内置 Pin：`builtin:app.system-console`，保留本机内置名：`system-console`）；
  - `@ipab/cli` `publint --strict` 校验通过（`All good!`）。
- **访问入口**：
  - 独立 Web UI：`ipab exec system-console`（或开发态
    `node apps/cli/dist/main.js exec system-console`）；
  - 原生 MCP Apps UI（VS Code 等支持 MCP Apps 的 Host）：通过常驻 IPAB Daemon
    MCP 调用 `session_exec({ app: "system-console" })`，经固定通用容器
    `ui://ipab/session-host` 承载 `ui://ipab/system-console`；
  - 免 App 兜底：`ipab doctor` 与 `ipab daemon ui`。
- **回滚说明**：
  - 本次仅本地构建并合入 `main`，未发布 npm 或改动远端 Swarm；回滚只需切回
    `e95c5aa` 并重新 `pnpm build`（若已执行
    `pnpm link-cli`，重新链接即可），不改动用户现有 Swarm 注册表或历史数据。

## Agent 自测记录（验了哪些东西）

所有自测均在独立隔离的私有临时 `--state-dir`
下运行，完成后已按确切 PID 终止本例 Daemon 并彻底清理临时目录，未读写开发者既有状态目录：

1. **内置 CAR 与只读内置 Pin 核验（离线、无远端 Swarm）**：
   - 运行 `node apps/cli/dist/main.js --state-dir <isolated> --json pin list`；
   - 确认 `builtins` 中存在 `builtin:app.system-console`，CID 为
     `bafybeibze4yu4pa6i5rh4lggizmdkwnsrsggkjwrgok2j5umc2ksxci3gi`，无远端下载或注册写入。
2. **离线启动与精确身份闭环**：
   - 运行
     `node apps/cli/dist/main.js --state-dir <isolated> exec system-console --no-open`；
   - 捕获 stdout `OpenDescriptor`，确认
     `descriptor.appCid === builtinAppCid`（`true`），同时就绪回环 `webUrl` 与
     `mcpUrl`。
3. **独立 Web UI 回环验证**：
   - `GET <webUrl>` 返回 HTTP `200`，响应为
     `sandbox="allow-scripts allow-forms"` 隔离壳页（不含 Daemon Bearer
     token）；
   - `GET <webUrl>/frame/index.html` 返回 HTTP `200`，SSR 内容包含
     `IPAB System Console` 与 `console-state`。
4. **MCP Streamable HTTP 工具与原生 MCP Apps 视图资源验证**：
   - 依次执行
     `initialize`、`tools/list`、`resources/read(ui://ipab/system-console)` 及
     `tools/call`；
   - `tools/list` 返回 12 个工具（11 个 `console_*` 领域工具 + SDK 默认 app-only
     `session_state`，确认未暴露写生命周期工具）；
   - `ui://ipab/system-console` 返回自包含 HTML（`717,061` 字节）；
   - `console_overview`（`isError` 为假、含
     `structuredContent`）、`console_storage`（`reclaimableBytes === null`）、`console_connections`（列出 1 条内置
     `local`）、`console_diagnostics`（`totalRetained: 0`）均实测返回准确结构化结果。
5. **Daemon SessionRegistry 端到端闭环（TC-13 / TC-14 / TC-20）**：
   - 通过 `apps/cli/test/system-console.test.ts` 实测 `DaemonService` +
     `SessionRegistry.execSession({ app: "system-console" })`、`callTool(console_overview/console_storage)`、`fetchViewHtml(ui://ipab/system-console)`
     与 `closeSessionVerified`，全部通过。
6. **免 App 兜底**：
   - 运行
     `node apps/cli/dist/main.js --state-dir <isolated> doctor`（空隔离身份下给出预期诊断提示并退出，无需 System
     Console 即可排障）。

## 用户验收指引

请按以下顺序在真实环境下亲手操作验证（对应
[TC-23](../test-spec/cases/TC-23.md)–[TC-26](../test-spec/cases/TC-26.md)）：

### 1. 准备本地最新 CLI（如需链接到全局 `ipab`）

```powershell
# 在仓库根目录执行（已通过 Node 26.14.0 / pnpm 11.28.12 构建）
pnpm link-cli
ipab --json pin list
```

确认 `builtins` 中可见 `builtin:app.system-console`（CID
`bafybeibze4yu4pa6i5rh4lggizmdkwnsrsggkjwrgok2j5umc2ksxci3gi`）。

### 2. VS Code 原生 MCP Apps UI 验收（TC-23）

1. 确保 VS Code 中已连接本机 IPAB Daemon MCP
   Server（若此前有旧 Daemon 在运行，先 `ipab daemon stop`
   让新构建的 Daemon 重新拉起）。
2. 在 VS Code 对话中触发 `session_exec`，参数指定
   `app: "system-console"`（无需传任何远端 Swarm 或业务输入 CID）。
3. 预期现象：
   - Daemon 仍只暴露原有 7 域静态工具，未动态污染工具表；
   - 通用容器 `ui://ipab/session-host` 加载并渲染 `IPAB System Console` 原生 MCP
     Apps UI（支持随 VS Code 切换浅色/深色主题）；
   - 切换 **Overview / Runs & Sessions / Connections / Storage & Retention /
     Diagnostics** 五个视图：
     - **Runs & Sessions**
       可区分活跃运行、Session 状态、revision、Checkpoint 与历史，且点击
       **Logs** 可分页读取脱敏日志；
     - **Connections** 覆盖 `local` 与已登记 Hub/Swarm，分层显示
       `reach / trust / read / write` 与 `stale`，点击 **Probe Hubs**
       显式刷新而不改写配置；
     - **Storage & Retention** 展示
       `cached / pinned / protected / tempProtection / hostBuiltin`，`Reclaimable`
       明确显示 `unknown (null)` 且附多 owner 重叠说明；
     - **Diagnostics** 展示近期 `PATH_CONFLICT` 路径、expected/actual
       CID、seq/HEAD 及 `auto-merge: unknown`。

### 3. 独立 Web UI 与显式受控关闭验收（TC-23 & TC-24）

1. 在终端执行 `ipab exec system-console`，在浏览器打开控制台 Web
   UI，核对上述五个视图与 MCP Apps UI 口径一致，且全程不要求复制 Daemon Bearer
   token。
2. 新开一个可丢弃的测试工作台（例如测试 Note 或只读 Session）：
   - 在控制台 **Runs & Sessions** 中点 **Inspect**，点击 **Finish & Save** 或
     **Discard & Close** 弹出两步确认对话框；
   - 先按 **Esc** 或点 **Cancel** 确认无副作用；
   - 再次确认关闭后，核对顶部 Operation 横幅显示真实的
     `status`、`savedConfirmed`、`processExited`、`outputCid`
     与历史状态，且未自动发布到 Swarm、未误关其他工作台。

### 4. 离线与免 App 兜底验收（TC-25）

1. 在未加入远端 Swarm 或离线条件下执行
   `ipab exec system-console`，确认本地可正常启动、`local`
   不被标成远端故障、不可达 Hub 保留 lastKnown 并标 `stale`。
2. 运行 `ipab doctor` 与 `ipab daemon ui`，确认免 App 紧急排障能力完好。

### 5. 最终共识接受（TC-26）

确认上述体验与安全口径符合预期后，请明确告知同意接受本次
`deployment`，我再据此记录 `deployment` 的
`accept`（`authority: "user"`）。若发现任何问题或需要调整，请直接反馈，我们将修复并重新提交后再请您验收。

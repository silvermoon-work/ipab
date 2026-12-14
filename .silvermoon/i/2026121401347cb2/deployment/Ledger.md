# 部署记录（Ledger）：US-04 查看与理解全部 Sessions

> **Idea ID**：`2026121401347cb2`（`console-us04-session-overview`）
>
> **实现提交**：`5f23d49ccd7c1cc137dd040541ddac9fcd5a4ef8`（含验收反馈精修
> `9db958a7`、`bf5eda6a`）
>
> **阶段状态**：**用户已通过本机真实 MCP Apps 会话
> `s43`（`ui://ipab/system-console`，精确 App CID
> `bafybeih7rfo4at5grfiyejtk4rfegdhk3lsjr4pnypqokp5tqq7d3in7de`，同时注入
> `ipab://local/apps/system-console`）亲手体验并明确验收通过。**

## 部署内容（部署了哪些东西）

- **内置 System Console Bundle 产物（对应 TC-13）**：
  - 独立 Bundle CAR：`bundles/system-console/dist/app.car` 与 CLI 内置打包 CAR
    `apps/cli/dist/builtins/app.console.car`。
  - 最终验收精确内置 App
    CID：`bafybeih7rfo4at5grfiyejtk4rfegdhk3lsjr4pnypqokp5tqq7d3in7de`（Schema
    CID：`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`，View
    URI：`ui://ipab/system-console`）。
- **本机 CLI 链接与 Daemon 切换**：
  - 执行 `pnpm link-cli` 将全局 `ipab` 链接至当前 worktree 的 `apps/cli`。
  - 执行 `ipab daemon restart --json`
    重启本机 Daemon（`pid: 46288`、`port: 49697`、`stateDir: C:\Users\leescott.REDMOND\AppData\Local\ipab`），刷新内置
    `app.console.car` CID 授权。
- **注入本机 `local` Swarm**：
  - 导入 `apps/cli/dist/builtins/app.console.car` 并以 CAS 绑定至
    `ipab://local/apps/system-console`（`cid: bafybeih7rfo4at5grfiyejtk4rfegdhk3lsjr4pnypqokp5tqq7d3in7de`，`headCid: bafyreifeic7q27fgi462mzfoicn457crv4amzlrzq62aistwpa5f4z5ou4`，与
    `builtin://console` CID 精确一致）。
- **回滚说明**：
  - 如需恢复主仓库 CLI，在 `D:\Code\ipab` 执行 `pnpm link-cli` 后运行
    `ipab daemon restart`；`ipab://local/apps/system-console` 可通过
    `ipab fs rm apps/system-console --swarm local` 解除绑定。

## Agent 自测记录（验了哪些东西）

1. **MCP Apps 入口启动新版 Console**：
   - 通过 `ipab-session_exec({ app: "builtin://console", openBrowser: false })`
     启动活跃会话 **`s41`**（`status: "active"`），确认运行 `appCid` 为
     `bafybeihkuocv6kgv6ytfdqkvkzpk7pcv2h5pmavvxd6lfmrqoeilplklqq`、`viewUri` 为
     `ui://ipab/system-console`。
2. **真实 `console_runs(scope: "all")` 端到端核验**：
   - 执行
     `ipab session call s41 console_runs --args '{"scope":"all","limit":5}' --json`：
     - 返回
       `isError: false`，`scope: "all"`，去重返回 16 条真实记录（`counts: { all: 16, active: 1, attention: 10, history: 5, scope: "loaded-sample" }`），`historyLimited: true`，并给出分页
       `nextCursor`。
     - 首条活跃记录 `s41` 正确解析本地内置
       `appTitle: "@ipab/system-console"`，`inputCid: null`，`contentTitle: null`（未对
       `exec` 猜测内容名）。
3. **`local` Swarm 注入验证**：
   - 执行 `ipab fs stat ipab://local/apps/system-console --json`，确认
     `isBundle: true`、`cid: bafybeihkuocv6kgv6ytfdqkvkzpk7pcv2h5pmavvxd6lfmrqoeilplklqq`、`snapshotVersion: "v7"`。

## 用户验收指引

新版 System Console 已作为活跃 **MCP Apps 会话 `s41`** 在本机运行（同时已注入
`ipab://local/apps/system-console`）：

1. **打开 Sessions 视图**：在当前已启动的 MCP Apps 窗口（Session
   `s41`）中，点击右上角 **Swarm & Profile** 菜单 →
   **Sessions**（如需在浏览器打开可运行 `ipab session view s41`）。
2. **核验工作列表辨认与视角**：
   - 确认顶部显示 `本机全部空间`
     作用域标识，切换右上角 Swarm 不会隐式过滤 Sessions 列表；
   - 切换 `全部 / 进行中 / 需关注 / 已结束`
     视角，核对“已载入样本”计数及历史截断提示；
   - 确认列表主信息为 **App 名称** + 可选内容/来源路径，无大段 CID /
     revision 占满主列。
3. **核验启动参数与详情面板**：
   - 查看带启动参数的 `exec`
     记录，确认列表内为**单行省略**不换行、不撑宽，在右侧详情中可展开「完整启动参数（已脱敏）」；
   - 查看已完成、运行中与已中断（`interrupted`）记录，确认**运行状态**与**保存／产出状态**分开表达，CID
     / Run ID / Session ID 收在「技术详情」折叠区内；
   - 测试成果引用复制反馈、日志查看与既有受控关闭确认流，确认无假“继续工作／嵌入 App”按钮。
4. **验收结论**：体验符合预期后，请回复确认接受 `deployment` 阶段，我再记录最终
   `accept (authority: "user")` 事件。

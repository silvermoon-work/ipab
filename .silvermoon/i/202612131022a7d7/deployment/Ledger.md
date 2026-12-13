# 部署记录（Ledger）：US-02 方便地切换 Swarm

> **Idea ID**：`202612131022a7d7`
>
> **实现提交**：`ec03f83eab6d86508d3f6935665567d3010cbb12`
>
> **阶段策略**：`consensus`（仅提交 `submit`，待用户亲手试用并明确验收后再记录
> `accept`）

## 部署内容（部署了哪些东西）

- **内置 Console Bundle 构建与打包**：
  - 通过 `pnpm link-cli`（及强制无缓存重建
    `pnpm exec turbo run build --filter=@ipab/cli --force` 复核）将最新
    `bundles/system-console` 打包进
    `apps/cli/dist/builtins/app.system-console.car`。
  - 独立 Bundle CAR 产物：`bundles/system-console/dist/app.car`（App
    CID：`bafybeicdgy4oe5i4vwgmbeylp4k64bzruqajuc7lh22m4zigb36tvjega4`）。
  - CLI 内置打包 CAR 产物：`apps/cli/dist/builtins/app.system-console.car`（内置 CAR
    CID：`bafybeidcwbf3k7mqn53r7yqpxwqhvpddro6qd42gst7xyirdcsitqaf5l4`，运行时精确内置授权 App
    CID：`bafybeicdgy4oe5i4vwgmbeylp4k64bzruqajuc7lh22m4zigb36tvjega4`）。
- **本机 CLI 链接**：
  - 执行 `pnpm link-cli` 将全局 `/Users/weiwei/Library/pnpm/bin/ipab`（版本
    `0.1.0-rc.21`）链接至当前独立 worktree 的 `apps/cli`。
- **回滚说明**：
  - 如需切回主仓库 CLI，在 `/Users/weiwei/Code/ipab` 执行 `pnpm link-cli`
    即可恢复原全局链接；本次部署不修改任何用户现有配置、Swarm 登记或运行中的 Daemon
    / Sessions。

## Agent 自测记录（验了哪些东西）

在完全独立的临时状态目录（`/private/tmp/ipab-us02-verify-gWWzhB/state`）启动隔离 Daemon，并预置
`team-alpha`（`http://127.0.0.1:19991`）与
`team-beta`（`http://127.0.0.1:19992`）两个测试 Hub 登记，全程未触碰用户已有 Daemon 与 Sessions：

1. **离线启动内置 Console**：`ipab --state-dir <tmp> exec --no-open builtin://console`
   成功拉起会话 `s1`，确认运行 App CID 为
   `bafybeicdgy4oe5i4vwgmbeylp4k64bzruqajuc7lh22m4zigb36tvjega4`、`viewUri` 为
   `ui://ipab/system-console`。
2. **真实 MCP 工具验证**：
   - `session call s1 console_swarms --args '{}'` 返回
     `local:builtin`、`team-alpha`、`team-beta` 完整目录（含
     `displayName`、`disambiguator`、`availability`）与
     `defaultResolution: { status: "unset", identityKey: "local:builtin" }`。
   - `session call s1 console_refresh --args '{"identityKeys":["local:builtin"]}'`
     返回 `refreshed: 0, failed: 0`，确认本机目标零网络请求。
3. **真实浏览器 Web UI 交互验证**：
   - 打开 `s1` 的回环页面
     `http://127.0.0.1:<port>/ui/sessions/s1`，iframe 正常渲染新版
     `console.html`。
   - 初始化默认进入 `local（本机空间）`
     并显示可关闭的「未设置 CLI 默认 Swarm」提示；「当前 Swarm 空间」面板清晰标注
     `当前 Swarm 作用域`，下方 4 个总览卡片统一标注 `本机全局范围`。
   - 切换下拉框到 `team-alpha · hub` 后立即更新为
     `尚未观测`；点击「探测连接 / 重试」定向探测后展示 `离线` 及具体原因
     `HUB_UNAVAILABLE — Hub unreachable at http://127.0.0.1:19991: fetch failed`，保留选中目标不静默回退
     `local`。
   - 切换至 `Connections`
     Tab 时顶层 Swarm 切换栏持续可见，全域 3 条连接完整展示、`team-alpha` 行带
     `当前选中` 徽章，且未误探测 `team-beta`。
4. **非破坏性与清理**：
   - 切换前后 `config get swarm.default` 保持 `source: "default"`
     未被修改；测试会话 `s1` 保持 `active`。
   - 自测结束后已停止隔离 Daemon 并删除临时目录。

## 用户验收指引

本机 `ipab` 已链接至包含新版内置 `system-console`
的构建结果（若你本机已有旧版常驻 Daemon，可先按需决定是否
`ipab daemon restart`，或使用独立 `--state-dir`
试用，避免影响你正在使用的其他 Sessions）：

1. **打开新版 Console**：
   - 浏览器入口：运行 `ipab exec builtin://console`；
   - 或在 MCP Apps 宿主中通过 `session_exec({ app: "builtin://console" })`
     打开。
2. **检查顶层切换栏与初始状态**：
   - 确认顶部始终显示「当前 Swarm」切换栏，下拉列表包含 `local（本机空间）`
     及本机已登记的协作 Swarm。
   - 若已设置 CLI 默认 Swarm，应默认选中它；未设置时应明确提示并默认进入
     `local`。
3. **体验多 Swarm 切换与作用域区分**：
   - 在不同 Swarm 之间切换，观察 `Overview`
     顶部「当前 Swarm 空间」面板的身份、状态与「探测连接 / 重试」行为；对不可达/离线空间确认保留选中目标并说明原因、不静默跳回
     `local`。
   - 切换到
     `Runs & Sessions`、`Connections`、`Storage & Retention`、`Diagnostics`，确认顶层切换栏持续可见、各页面清晰标明
     `本机全局范围`，且 `Connections` 完整列出全部连接并高亮当前所选空间。
4. **验证隔离性**：
   - 切换前后运行
     `ipab config get swarm.default`，确认命令行默认值未被改写；已运行的其他 Sessions 不受影响。
5. **验收结论**：
   - 试用符合预期后，请告知接受 `deployment` 阶段，我再记录最终的
     `accept (authority: "user")` 事件。

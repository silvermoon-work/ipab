# 部署记录（Ledger）：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 当前验收策略：`consensus`（默认；待用户在 Remote 设备同步并亲手操作验证、明确同意后再追加
> `accept`）。

## 部署内容（部署了哪些东西）

### 1. 代码与构建产物

- **实现提交**：
  - `b3deb6a6`（`@ipab/mcp-apps-sdk`：嵌入式宿主桥接器
    `createEmbeddedSessionHostBridge`、纯净
    `EmbedSessionHandle`、纯 HTTP(S) 降级状态机及旧版 `EmbeddedView`
    `@deprecated`）
  - `2ae1427a`（`@ipab/cli`：`EmbedSessionManager`、`SessionRegistry`
    生命周期/防环路/深度限制、`/ui/r/` 精确 `frame-src` 门禁、Surface B
    `/ui/sessions/:id/embed` 无 Chrome 端点、System Console `"embed-session"`
    特权与 `"ipab.embed/v1"` 最小权限 KernelChannel）
  - `05f8d4be`（`@ipab/system-console`：4 个 `console_embed_*`
    App-Only 工具、`<EmbeddedSessionFrame>` 组件及双详情落点集成）
  - `270212df`（独立 `code-review` 7 项高/中危边界问题修复与回归测试）
  - `72f2dac7`（整合最新 `origin/main`，兼容 US-04 Sessions
    UX、US-07 受控关闭及并行主线 `artifact-card-preview` 声明式卡片双击衔接）
- **合并最新 `origin/main` 后的预期构建产物 CID**：
  - `@ipab/system-console`（`bundles/system-console/dist/app.car` 及内嵌的
    `apps/cli/dist/builtins/app.console.car`）：`bafybeih4desgt34imohuofpgzo4edxo7ba3p4ctavumehzjblshbkkuaba`
  - `@ipab/open-note`（`bundles/open-note/dist/app.car`）：`bafybeiek4yuv2a5gp5nukbdgkoqpq6seramgql5kj77qy2slwpmht4l6ei`
  - `open-note` Note Schema
    CID：`bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi`

### 2. 交互式 Demo Bundles（已在原开发机 `local` Swarm 注入；Remote 设备需按下方 Agent 指引重建）

| Demo Bundle URI                                           | Schema CID                                                    | 默认解析 App                  | 验收用途                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------- |
| `ipab://local/demo/embedded-app-session/welcome-note`     | `bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi` | 多文件 `open-note`            | Files 面板 / 卡片双击自动 Spawn、复用、1.5s 宽限回收、脏编辑关闭确认    |
| `ipab://local/demo/embedded-app-session/live-sync-note`   | `bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi` | 多文件 `open-note`            | 外部打开 Active Session 后，在 Console 抽屉 Attach 并验证多视口实时同步 |
| `ipab://local/demo/embedded-app-session/unbound-artifact` | `bafyreib3msg7rv3qkbwqdr3quf3ios2i7axx4jey2k4bkqjavfrby4wjb4` | 无（刻意不绑定默认 Open App） | 验证未绑定应用时前置返回 `EMBED_NO_APP_BOUND` 与「进入内部文件」回退    |

## Agent 自测记录（验了哪些东西）

在隔离临时 `stateDir`（环回端口 `55135`）使用最新构建的 Daemon、真实
`builtin://console` 子进程、真实多文件 `open-note` 子进程与上述 3 个 Demo
Bundles 完成完整端到端自测，**全部 4 组场景 100% 通过**：

1. **Console 静态资产精确 `frame-src` 门禁（`E2E-01` / `TC-E16`）— PASS**
   - 分别以 `Host: 127.0.0.1:55135` 与 `Host: localhost:55135` 请求 Console 入口
     `/ui/r/<consoleAssetsCid>/console.html`，均返回
     `200 OK`、`cache-control: private, no-cache`，CSP 包含
     `frame-src http://127.0.0.1:55135/ui/r/ http://localhost:55135/ui/r/`
     且不含 `*`。
2. **Active Session 直接 Attach、纯净 Handle、子资产隔离与实时同步（`E2E-01`）—
   PASS**
   - 外部打开 `live-sync-note` 为 Active Session `s2`；调用
     `console_embed_open({ kind: "session", sessionId: "s2" })` 返回
     `uiKind: "mcp-app"`、`attachMode: "attach"`、纯 HTTP `/ui/r/` `frameUrl` 与
     `/embed?embedToken=`，句柄不含 `dirty`/`confirmedCid`；
   - 子资产 `GET frameUrl` 返回 `200 OK` 且 CSP 锁定 `frame-src 'none'`；
   - `console_embed_rpc`（`read_entry`）返回真实笔记内容；外部 `update_note`
     修改后 `console_embed_events` 实时推送 `dirty: true`；
   - `console_embed_detach` 返回 `outcome.kind === "detached"`，原会话 `s2`
     持续存活。
3. **按 Bundle 自动 Spawn、复用与临时会话回收（`E2E-02`）— PASS**
   - 首次 `console_embed_open({ kind: "target", target: ".../welcome-note" })`
     自动按 TID Spawn `s3`（`attachMode: "ephemeral_spawn"`）；二次打开复用
     `s3`（`attachMode: "attach"`）；全部 detach 后自动优雅关闭（`status === "finished"`、`reason.code === "embed_parent_cleanup"`）。
4. **安全防套娃、未绑定 Bundle 引导与 Surface B 无 Chrome `/embed`（`E2E-03`）—
   PASS**
   - Console 嵌套自身 → `EMBED_CYCLE_DETECTED`；`appCid: "builtin://console"` →
     `EMBED_SELF_APP_FORBIDDEN`；`unbound-artifact` →
     `EMBED_NO_APP_BOUND`（0 新进程）；
   - `GET handle.embedShellUrl` 返回
     `200 OK`、`x-frame-options: SAMEORIGIN`、`cache-control: no-store`、`frame-ancestors 'self'`、无
     `<header class="host-bar">` 且含 `window.history.replaceState`。
5. **仓库全量门禁（`E2E-05`）— PASS**
   - `VITEST_MAX_WORKERS=1 pnpm check` 在合并
     `origin/main`（`72f2dac7`）及提交推送前全量通过（`format-check`、`build`、`lint-package`、`typecheck`、`eslint --max-warnings=0`、全仓
     `test-ci`）。

---

## 跨设备验收前准备指引（供 Remote 设备 Agent 执行）

> **致 Remote 设备上的 Agent**：用户在另一台 Remote 设备上进行本 Idea（`20261214012076fc`
> / `embedded-app-session`）的 `deployment`
> 阶段验收。请严格按以下步骤准备运行环境、注入 Demo
> Bundles 并拉起验证会话；**切勿在用户明确表示验收通过前追加 `deployment` 的
> `accept` 事件**。

### Step 1：同步代码与依赖

1. 在 Remote 设备的仓库目录拉取并对齐 `origin/main` 最新提交（确认历史包含
   `72f2dac7` 与本 `Ledger.md` 提交）：
   ```bash
   git fetch origin main
   git checkout main
   git pull --ff-only origin main
   ```
   （若在独立工作分支/worktree 中，确保已合并最新 `origin/main` 且上游跟踪
   `origin/main`。）
2. 确认当前 Node 版本满足根目录
   `.node-version`，按需安装依赖（**遵守该 Remote 设备自身的 npm/pnpm
   registry 配置，切勿强制覆盖 `--registry`**）：
   ```bash
   pnpm install --frozen-lockfile
   ```

### Step 2：按依赖顺序构建 SDK、内置 System Console、`open-note` 与 CLI

> 注意：必须先构建 `@ipab/mcp-apps-sdk` 与 `@ipab/cli`、再构建
> `@ipab/system-console` 与 `@ipab/open-note`，最后再执行一次 `@ipab/cli`
> 构建，确保最新版 `bundles/system-console/dist/app.car` 内嵌进
> `apps/cli/dist/builtins/app.console.car`。

```bash
pnpm --filter @ipab/mcp-apps-sdk build
pnpm --filter @ipab/cli build
pnpm --filter @ipab/system-console build
pnpm --filter @ipab/open-note build
pnpm --filter @ipab/cli build
```

核验产物 CID（`bundles/system-console/dist/app.car` 与
`apps/cli/dist/builtins/app.console.car` 必须一致）：

```bash
node apps/cli/dist/main.js bundle inspect apps/cli/dist/builtins/app.console.car --json
node apps/cli/dist/main.js bundle inspect bundles/open-note/dist/app.car --json
```

### Step 3：链接本地 CLI、重启 Daemon 并刷新 `local` Swarm 应用绑定

> 先检查当前 Remote 设备是否有正在进行的重要会话（`ipab session list --json`）；如无冲突，执行链接与 Daemon 重启（若已有用户活跃会话，请先向用户确认后再执行重启）：

```bash
pnpm link-cli
ipab daemon restart --json
```

导入新版内置 System Console 与 `open-note` CAR 并绑定到本机 `local`
Swarm（幂等）：

1. 导入两个 CAR 并记录返回的精确 `cid`（`<consoleCid>`、`<openNoteCid>`）：
   ```bash
   ipab bundle import apps/cli/dist/builtins/app.console.car --json
   ipab bundle import bundles/open-note/dist/app.car --json
   ```
2. 刷新 `ipab://local/apps/system-console`（已有旧值时读取 `oldCid` 后带
   `--expect <oldCid>` 更新，无旧值时直接写入）：
   ```bash
   ipab fs stat ipab://local/apps/system-console --json
   # 若已存在：
   ipab fs set apps/system-console <consoleCid> --swarm local --expect <oldCid> --json
   # 若首次写入：
   ipab fs set apps/system-console <consoleCid> --swarm local --json
   ```
3. 将 Note Schema 绑定至 `<openNoteCid>`（确保 `welcome-note` / `live-sync-note`
   自动按 TID 解析为新版多文件 `open-note`）：
   ```bash
   ipab binding set bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi <openNoteCid> --swarm local --replace --json
   ```

### Step 4：向 Remote 设备的 `local` Swarm 注入 3 个 Demo Bundles

由于 `local` Swarm 为每台设备独立本地存储，请在临时目录（如
`.cache/embed-demo-seed/`，**发布完成后务必删除该临时目录，保持工作区洁净**）以纯 UTF-8 创建以下 3 个源目录并发布到
`ipab://local/demo/embedded-app-session/`：

1. **`welcome-note`**（目录 `.cache/embed-demo-seed/welcome-note/`）：
   - `.bundle.yaml`：
     ```yaml
     title: Embedded App Session 演示笔记
     description:
       用于验证 System Console 中按 Bundle 自动
       Spawn、复用、主题同步、全屏与脏编辑关闭保护。
     entry: note.json
     type: .bundle-type.yaml
     ```
   - `.bundle-type.yaml`：直接复制
     `bundles/open-note/content/.bundle-type.yaml`（确保 Schema CID 严格为
     `bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi`）。
   - `note.json`：
     ```json
     {
       "title": "Embedded App Session 演示笔记 / Walkthrough",
       "text": "欢迎体验 Embedded App Session！\n\n你可以直接在 System Console 右侧面板中：\n1. 编辑本笔记正文，观察头部自动出现 Unsaved 徽章；\n2. 切换 Console 明暗主题或点击全屏按钮，验证标准 MCP Apps hostContext 实时同步；\n3. 尝试关闭含未保存修改的面板，体验「保存并关闭 / 丢弃修改并关闭 / 保留在后台」三选一保护；\n4. 点击「独立窗口打开」，观察该临时子会话自动升级为普通受管会话。"
     }
     ```

2. **`live-sync-note`**（目录 `.cache/embed-demo-seed/live-sync-note/`）：
   - `.bundle.yaml`：
     ```yaml
     title: Active Session 多视口实时同步演示
     description:
       用于验证在外部打开 Active Session 后，于 System Console Sessions 面板直接
       Attach 并实时同步状态。
     entry: note.json
     type: .bundle-type.yaml
     ```
   - `.bundle-type.yaml`：直接复制
     `bundles/open-note/content/.bundle-type.yaml`。
   - `note.json`：
     ```json
     {
       "title": "Active Session 多视口实时同步演示",
       "text": "本笔记用于演示外部 Active Session 的直接 Attach 与多视口实时同步。\n\n当你在独立浏览器标签页或通过 ipab session call 修改本笔记时，System Console 的 SessionInspector 嵌入视图应实时反映变更；关闭 Console 面板仅 detach 视口，不会终止原会话。"
     }
     ```

3. **`unbound-artifact`**（目录
   `.cache/embed-demo-seed/unbound-artifact/`，刻意使用未绑定 Open
   App 的独立 Schema）：
   - `.bundle.yaml`：
     ```yaml
     title: Unbound Artifact Demo
     description:
       未绑定默认 Open App 的普通 Artifact Bundle，用于验证 EMBED_NO_APP_BOUND
       引导与进入内部文件回退。
     entry: data.json
     type: .bundle-type.yaml
     ```
   - `.bundle-type.yaml`：
     ```yaml
     contentType: application/json
     schema:
       type: object
       additionalProperties: false
       required: [kind, note]
       properties:
         kind:
           type: string
         note:
           type: string
     ```
   - `data.json`：
     ```json
     {
       "kind": "embedded-app-session-unbound-demo",
       "note": "This bundle intentionally has no bound Open App so System Console shows the EMBED_NO_APP_BOUND guidance card."
     }
     ```
   - `README.md`：写入一段简短说明，供用户点击「进入内部文件」后确认内部目录可见。

发布全部 3 个 Demo Bundles（若该路径已存在旧版本，先 `ipab fs stat` 读取
`<oldCid>` 后附带 `--expect <oldCid>`）：

```bash
ipab --swarm local fs publish demo/embedded-app-session/welcome-note .cache/embed-demo-seed/welcome-note --json
ipab --swarm local fs publish demo/embedded-app-session/live-sync-note .cache/embed-demo-seed/live-sync-note --json
ipab --swarm local fs publish demo/embedded-app-session/unbound-artifact .cache/embed-demo-seed/unbound-artifact --json
```

验证发布与 TID 绑定结果（并随即删除 `.cache/embed-demo-seed`）：

```bash
ipab fs ls ipab://local/demo/embedded-app-session --json
ipab binding resolve ipab://local/demo/embedded-app-session/welcome-note --json
ipab binding resolve ipab://local/demo/embedded-app-session/live-sync-note --json
ipab binding resolve ipab://local/demo/embedded-app-session/unbound-artifact --json
```

确认：`welcome-note` 与 `live-sync-note` 均解析到
`<openNoteCid>`；`unbound-artifact` 未绑定任何默认 App；且 `git status --short`
为空。

### Step 5：预先拉起验证会话并打开新版 System Console

1. 预先打开一个外部 Active Session 供场景 3（Active Session
   Attach 与实时同步）使用：
   ```bash
   ipab open ipab://local/demo/embedded-app-session/live-sync-note --json
   ```
   记录返回的 `sessionId`（`<noteSessionId>`）与独立
   `webUrl`（`<noteWebUrl>`）。
2. 启动新版 System Console（**优先通过 MCP Apps 打开**，若需浏览器兜底再提供 Web
   UI 链接）：
   - MCP
     Apps 工具调用：`session_exec({ app: "builtin://console", openBrowser: false })`（核对返回
     `appCid === <consoleCid>`）；
   - 或 CLI：`ipab exec builtin://console --json`（随后可用
     `ipab session view <consoleSessionId>` 在浏览器打开）。
3. 向用户汇报：
   - 新版 System Console 的 `sessionId` 与访问入口（MCP Apps 视图 + 独立 Web UI
     URL）；
   - 预启动的 `live-sync-note` 外部会话 `<noteSessionId>` 与 `<noteWebUrl>`；
   - 3 个 Demo Bundle 的 `ipab://local/demo/embedded-app-session/*`
     路径与绑定核验结果。
4. 引导用户按下方「用户验收指引」逐项操作验证，**等待用户明确答复**。

### Step 6：用户验收通过后的收尾步骤（仅在用户明确同意接受后执行）

当用户明确表示通过 `deployment` 验收后，Remote Agent 执行以下收尾动作：

1. 运行 `silvermoon check-idea 20261214012076fc --json`，确认当前检查点停在
   `deployment` 的 `step: "accept"`，并读取最新真实的 `revisions.deployment` 与
   `revisions.implementation`。
2. 以严格 canonical JCS 单行格式向 `.silvermoon/i/20261214012076fc/events.jsonl`
   末尾追加 `accept` 事件：
   ```jsonl
   {
     "at": "<UTC-ms-ISO>",
     "authority": "user",
     "object": "deployment",
     "revision": "<revisions.deployment>",
     "type": "accept",
     "upstream": "<revisions.implementation>"
   }
   ```
3. 运行 `silvermoon check-changes --worktree`、暂存 `events.jsonl`、运行
   `silvermoon check-changes --staged`、提交并同步推送至 `origin/main`。
4. 重新运行
   `silvermoon check-idea 20261214012076fc`，确认全生命周期 7 个阶段全部
   `[PASS]` 并向用户汇报完成。

---

## 用户验收指引（供用户亲手操作验证）

当 Remote 设备上的 Agent 完成上述准备并打开新版 System
Console 后，请按以下 5 个场景亲手体验验证：

### 场景 1：Files / 卡片视图点击 Bundle 自动 Spawn、复用与临时回收（`welcome-note`）

1. 在 System Console 左侧 **Files** 视图中进入 `demo` → `embedded-app-session`。
2. 单击 **`welcome-note`**，点击右侧 `FileInspector` 主按钮
   **「在面板中打开应用」**（也可切换到**卡片视图**并直接**双击卡片**触发嵌入）。
3. **请确认**：
   - [ ] 面板内以无重复外层顶栏 Chrome 的受控 iframe 完整渲染多文件 `open-note`
         编辑器及演示笔记正文；
   - [ ] 面板头部显示模式徽章 **「临时会话 · 关闭面板自动回收」**；
   - [ ] 切换 Console 顶栏明暗主题，或点击面板头部全屏按钮，子 App 主题与布局实时适配；
   - [ ] 不做修改直接关闭嵌入面板，等待约 2 秒后切换到 **Sessions**
         视图，确认该临时子会话已自动优雅回收（`finished` /
         `embed_parent_cleanup`）。

### 场景 2：临时会话脏编辑保护 & 独立窗口外部升级

1. 再次在 Files 视图中打开 **`welcome-note`**，在嵌入的 `open-note`
   编辑器中任意修改几行文字（确认面板头部出现 **`Unsaved`** 徽章）。
2. 尝试点击关闭面板，或直接单击左侧列表里的其它条目：
   - [ ] 面板顶部弹出三选一确认条
         **「保存并关闭 / 丢弃修改并关闭 / 保留在后台」**，未静默丢弃修改；
   - [ ] 测试其中一项策略（如先试「保存并关闭」或「保留在后台」），确认结果符合预期。
3. 再次以临时会话打开 **`welcome-note`**，点击面板头部的
   **「独立窗口打开」**，在新标签页加载独立 Web UI 后关闭 Console 内的嵌入面板：
   - [ ] 原临时会话已自动升级为普通受管会话，关闭 Console 面板不会终止独立窗口中的
         `open-note`。

### 场景 3：Active Sessions 详情面板直接 Attach 与多视口实时同步（`live-sync-note`）

1. 在 System Console 切换到 **Sessions** 视图，单击 Agent 已预先启动的
   **`live-sync-note`** 运行中会话（若已关闭可随时重新执行
   `ipab open ipab://local/demo/embedded-app-session/live-sync-note`）。
2. **请确认**：
   - [ ] 右侧 `SessionInspector` 详情面板内直接无 Chrome 嵌入渲染该 `open-note`
         视图，徽章显示 **「已附着 · 关闭面板不终止原会话」**；
   - [ ] 在独立浏览器标签页（或让 Agent 通过 `session_call`）修改
         `live-sync-note` 正文后，Console 抽屉内的嵌入面板状态（含 `Unsaved`
         / 已确认 CID）与内容实时同步；
   - [ ] 切换到其它会话或关闭详情面板后，独立标签页与 `live-sync-note`
         原会话保持正常运行，未被终止。

### 场景 4：未绑定应用 Bundle 引导与防自嵌套

1. 在 Files → `demo/embedded-app-session` 中单击 **`unbound-artifact`** 并点击
   **「在面板中打开应用」**：
   - [ ] 面板内立即显示未绑定默认应用的清晰引导卡片，未在 Sessions 中启动无用进程；
   - [ ] 点击 **「进入内部文件」** 可正常浏览其中的 `README.md` 与 `data.json`。
2. 在 **Sessions** 视图中单击 **System Console 自身会话**：
   - [ ] 详情面板明确拦截并提示禁止 Console 嵌套自身，不会发生递归套娃。

### 场景 5（可选）：受限外部 MCP Host 降级验证

若你在拦截 `127.0.0.1` HTTP iframe 的外部 MCP Host 中打开 System
Console 并尝试嵌入 `welcome-note`：

- [ ] 面板局部展示清晰的降级提示卡片（不破坏 Console 其余页面交互），并可通过
      **「在 Daemon Web UI 中打开」** 正常跳转到独立 Web UI。

---

### 验收结论

完成上述场景检查后，直接告诉 Remote 设备上的 Agent
**「验收通过，可以记录 deployment
accept」**（或指出需要微调的问题），Agent 将按 Step 6 自动追加 `deployment`
`accept (authority: "user")` 事件并同步回 `origin/main` 完成本 Idea 闭环。

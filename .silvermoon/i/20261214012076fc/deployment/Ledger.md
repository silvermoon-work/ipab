# 部署记录（Ledger）：可嵌入的子 App Session 渲染（Embedded App Session）

> Idea：`20261214012076fc`；alias：`embedded-app-session`。
> 当前验收策略：`consensus`（默认；待用户亲手操作验证并明确同意后再追加
> `accept`）。

## 部署内容（部署了哪些东西）

### 1. 代码与构建产物

- **实现提交**：`b3deb6a6`（`@ipab/mcp-apps-sdk`）、`2ae1427a`（`@ipab/cli`）、`05f8d4be`（`@ipab/system-console`）、`270212df`（独立
  `code-review` 7 项边界问题修复）。
- **已构建并校验的本地可运行产物**（位于本 worktree
  `D:\Code\ipab.worktrees\embedded-app-session-rendering`）：
  - `@ipab/cli`：`apps/cli/dist/main.js`（内含
    `EmbedSessionManager`、`SessionRegistry` 嵌入扩展、静态资产动态 `frame-src`
    门禁、Surface B `/ui/sessions/:id/embed` 无 Chrome 端点、System Console
    `"embed-session"` 宿主端口及 `"ipab.embed/v1"` KernelChannel）
  - `@ipab/mcp-apps-sdk`：`packages/mcp-apps-sdk/dist/`（内含
    `createEmbeddedSessionHostBridge`、纯 HTTP(S) 降级状态机与旧版
    `EmbeddedView` `@deprecated` 标注）
  - `@ipab/system-console`：`bundles/system-console/dist/app.car`（CID
    `bafybeiglhmlltmxazr6rq2znntl2q5xuip7fkzhfvtgjsjrew4tbbbleyi`，内含 4 个
    `console_embed_*` App-Only 工具与 `<EmbeddedSessionFrame>` UI）
  - `@ipab/open-note`：`bundles/open-note/dist/app.car`（CID
    `bafybeidwd7exsoa5npvd7uyz5yiqp4z7ru6lqcqh4phfpvcl3asg7lxiy4`）
- **对现有本机环境的保护**：未覆盖全局 `ipab` 链接（原
  `0.1.0-rc.23`），也未停止或干扰正在运行的系统 Daemon（原 14 个活跃视口保持完好）。如需切换全局
  `ipab` 至本次构建版本，可由用户在合适时机显式执行
  `pnpm link-cli && ipab daemon restart`；或在当前 worktree 中通过
  `node apps/cli/dist/main.js` 直接启动体验。

### 2. 已注入本机 `local` Swarm 的交互式 Demo Bundles

已向本机 `local` Swarm 的 `ipab://local/demo/embedded-app-session/`
目录注入 3 个演示用 Artifact Bundle（未修改任何既有 `demo/*` 条目）：

| Demo Bundle URI                                           | Artifact CID                                                  | Schema CID                                                    | 本机 `local` Swarm 默认解析 App                                                     | 用途                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `ipab://local/demo/embedded-app-session/welcome-note`     | `bafybeie3z5anzgybur5nw7n6cmbs3wxxlcfdj4bmcivdrprgr62oqrm754` | `bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi` | `bafybeievo2kmusyn3kb7hyz463rwlg25zzsoixqmvq6kgrsopkqpquvxcq`（多文件 `open-note`） | Files 面板「在面板中打开应用」自动 Spawn / 复用 / 宽限回收 / 脏保存  |
| `ipab://local/demo/embedded-app-session/live-sync-note`   | `bafybeies6cencwdxg3fclud7dsqowcowwaei3nz5av7q23g3hxedhx4oqy` | `bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi` | `bafybeievo2kmusyn3kb7hyz463rwlg25zzsoixqmvq6kgrsopkqpquvxcq`（多文件 `open-note`） | 外部打开 Active Session 后，在 Console 抽屉 Attach 并验证多视口同步  |
| `ipab://local/demo/embedded-app-session/unbound-artifact` | `bafybeiae3b6vcj2mz4buq53hrft5sk7dgx3gbzchra6zrfmjcbo2ubwfz4` | `bafyreib3msg7rv3qkbwqdr3quf3ios2i7axx4jey2k4bkqjavfrby4wjb4` | 无（刻意未绑定）                                                                    | 验证未绑定默认应用时前置返回 `EMBED_NO_APP_BOUND` 与「进入内部文件」 |

## Agent 自测记录（验了哪些东西）

在隔离临时 `stateDir`（环回端口 `55135`）使用本 worktree 最新构建的 Daemon、真实
`builtin://console` 子进程、真实多文件 `open-note` 子进程与上述 3 个 Demo
Bundles 完成完整端到端自测，**全部 4 组场景 100% 通过**：

1. **Console 静态资产精确 `frame-src` 门禁（`E2E-01` / `TC-E16`）— PASS**
   - 使用 `Host: 127.0.0.1:55135` 与 `Host: localhost:55135`
     分别请求 Console 静态资产入口
     `/ui/r/<consoleAssetsCid>/console.html`，均返回
     `200 OK`、`cache-control: private, no-cache`，CSP 包含
     `frame-src http://127.0.0.1:55135/ui/r/ http://localhost:55135/ui/r/`
     且不含 `*`。
2. **Active Session 直接 Attach、纯净 Handle、子资产隔离与实时同步（`E2E-01`）—
   PASS**
   - 外部打开 `live-sync-note` 为 Active Session `s2`；调用 Console 工具
     `console_embed_open({ kind: "session", sessionId: "s2" })`：
     - 返回 `uiKind: "mcp-app"`、`attachMode: "attach"`、`frameUrl` 指向
       `/ui/r/<openNoteAssetsCid>/editor.html`、`embedShellUrl` 含
       `/embed?embedToken=`，且句柄不含 `dirty` / `confirmedCid`；
     - `GET frameUrl` 返回 `200 OK` HTML 且子资产 CSP 保持
       `frame-src 'none'`（深度 1 物理不可继续套娃）；
     - `console_embed_rpc` 调用 `read_entry` 返回
       `"Active Session 多视口实时同步演示"`；
     - 外部对 `s2` 调用 `update_note` 修改正文后，`console_embed_events`
       实时推送 `dirty: true` 快照；
     - 调用 `console_embed_detach` 返回 `outcome.kind === "detached"`，目标 `s2`
       仍保持存活（未被终止）。
3. **按 Bundle 自动 Spawn、复用与临时会话回收（`E2E-02`）— PASS**
   - 首次 `console_embed_open({ kind: "target", target: ".../welcome-note" })`
     自动按 TID Spawn 多文件 `open-note` 会话
     `s3`（`attachMode: "ephemeral_spawn"`，`frameUrl` 返回 `200 OK`）；
   - 再次打开同一目标复用 `s3`（`attachMode: "attach"`）；
   - 卸载全部嵌入附着后，`s3`
     自动优雅关闭（`status === "finished"`、`reason.code === "embed_parent_cleanup"`）。
4. **安全防套娃、未绑定 Bundle 引导与 Surface B 无 Chrome `/embed`（`E2E-03`）—
   PASS**
   - Console 嵌套自身 → 拦截返回 `EMBED_CYCLE_DETECTED`；
   - Console 尝试以 `appCid: "builtin://console"` 打开目标 → 拦截返回
     `EMBED_SELF_APP_FORBIDDEN`；
   - 打开 `unbound-artifact` → 前置拦截返回 `EMBED_NO_APP_BOUND`
     且未启动任何新进程；
   - `GET handle.embedShellUrl` →
     `200 OK`、`x-frame-options: SAMEORIGIN`、`cache-control: no-store`、CSP 含
     `frame-ancestors 'self'`、HTML 无 `<header class="host-bar">` 且含
     `window.history.replaceState` 剥离 `?embedToken=`。
5. **仓库全量质量门禁（`E2E-05`）— PASS**
   - 在提交 `270212df` 上运行 `VITEST_MAX_WORKERS=1 pnpm check`
     全量通过（`format-check`、`build` 19/19、`lint-package` 20/20、`typecheck`
     31/31、`eslint --max-warnings=0`、`test-ci` 38/38）。

## 用户验收指引

> **前置提醒**：由于本机当前运行的旧版系统 Daemon（`0.1.0-rc.23`）承载了你现有的 14 个视口，以下提供两种无损体验方式（二选一）：
>
> - **方式 A（推荐，直接升级本机 `ipab` 并重启 Daemon，直接复用已注入的
>   `ipab://local/demo/embedded-app-session/`）**：
>   ```powershell
>   cd D:\Code\ipab.worktrees\embedded-app-session-rendering
>   pnpm link-cli
>   ipab daemon restart
>   ```
> - **方式 B（不替换全局 `ipab`，临时使用本 worktree 的 CLI 与本机 `local`
>   Swarm 同目录运行）**：
>   先确认本机 Daemon 已停止或改用独立 `--state-dir` 后运行
>   `node apps/cli/dist/main.js exec builtin://console`。

### 场景 1：Files / Bundles 面板点击 Bundle 自动 Spawn、复用与临时回收（`welcome-note`）

1. 打开 System Console（`ipab exec builtin://console` 并打开输出的 Web UI
   URL，或通过 MCP Apps 打开 Console）。
2. 在左侧 Files 视图进入 `demo` → `embedded-app-session`，单击
   **`welcome-note`**。
3. 在右侧 `FileInspector` 中点击主按钮 **「在面板中打开应用」**（或双击
   `welcome-note` 行）。
4. **预期现象**：
   - 面板内直接以无重复顶栏 Chrome 的受控 iframe 渲染多文件 `open-note`
     编辑器，加载演示笔记正文；
   - 头部显示徽章 **「临时会话 · 关闭面板自动回收」**；
   - 切换顶栏明暗主题或点击全屏按钮，子 App 实时跟随变化；
   - 未编辑直接关闭面板（等待 ~1.5s 宽限期），前往 Active
     Sessions 确认该临时会话已自动回收（`finished` / `embed_parent_cleanup`）。

### 场景 2：临时会话脏编辑保护与外部升级

1. 再次从 Files 面板打开
   **`welcome-note`**，在嵌入编辑器中修改任意文字（头部出现 `Unsaved` 徽章）。
2. 尝试关闭嵌入面板或切换到另一条目：
   - **预期现象**：顶部弹出三选一确认条
     **「保存并关闭 / 丢弃修改并关闭 / 保留在后台」**，不会静默丢失修改。
3. 也可以点击嵌入面板头部的 **「独立窗口打开」**：
   - **预期现象**：新标签页打开独立 `open-note` Web
     UI，该临时子会话自动升级为普通受管会话；此时关闭 Console 嵌入面板不会终止该独立窗口的会话。

### 场景 3：Active Sessions 详情抽屉直接 Attach 与多视口实时同步（`live-sync-note`）

1. 先在终端外部启动一个运行中的 `open-note` 会话：
   ```powershell
   ipab open ipab://local/demo/embedded-app-session/live-sync-note
   ```
   （记下输出的 `sessionId` 和独立 Web UI 链接并在浏览器另开标签页查看。）
2. 在 System Console 切换到 **Active Sessions**，单击刚打开的 `live-sync-note`
   会话打开右侧详情抽屉。
3. **预期现象**：
   - 抽屉内直接嵌入渲染该运行中的 `open-note` UI，无重复顶栏 Chrome，徽章显示
     **「已附着 · 关闭面板不终止原会话」**；
   - 在独立标签页（或通过
     `ipab session call`）修改笔记内容，Console 抽屉内的嵌入状态与内容实时同步；
   - 关闭抽屉或切换到其它 Session，原 `live-sync-note`
     独立窗口与会话保持运行不受任何影响。

### 场景 4：未绑定应用 Bundle 与防自嵌套

1. 在 Files → `demo/embedded-app-session` 中单击 **`unbound-artifact`** 并点击
   **「在面板中打开应用」**：
   - **预期现象**：立即呈现清晰的引导提示（未绑定默认打开应用），不会启出无用后台进程，点击
     **「进入内部文件」** 可直接浏览其中的 `README.md` 与 `data.json`。
2. 在 Active Sessions 列表中查看 System Console 自身会话：
   - **预期现象**：不允许 Console 嵌入自身（前端不触发自嵌套，服务端对任何自嵌套请求拦截返回
     `EMBED_CYCLE_DETECTED` / `EMBED_SELF_APP_FORBIDDEN`）。

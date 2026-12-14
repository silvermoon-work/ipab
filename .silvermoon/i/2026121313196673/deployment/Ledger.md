# 部署记录（Ledger）：US-01 方便地浏览和查找当前 Swarm 中的内容

> **Idea ID**：`2026121313196673`
>
> **最终验收提交**：`c9c8f68`（含实现 `65b5998` 及验收反馈精修
> `38e78df`、`b6347fa`、`04cfe59`、`c9c8f68`）
>
> **CLI 版本 / 环境**：`@ipab/cli@0.1.0-rc.22` · Node `v26.14.0` ·
> macOS（独立 worktree
> `/Users/weiwei/Code/ipab.worktrees/us-01-requirements-discussion-setup`）
>
> **阶段状态**：**用户已通过本机真实 MCP
> Apps（`ui://ipab/system-console`，Session `s52`，最终内置 App CID
> `bafybeifprvnm3wunmsplabsi45d5sh4qtq2vtbf7fxjnervdm2furhtjq4`）亲手体验并明确验收通过，授权直接推送至
> `origin/main`。**

## 部署内容（部署了哪些东西）

- **内置 System Console Bundle 产物（对应 TC-22）**：
  - 独立 Bundle CAR：`bundles/system-console/dist/app.car`（`2,796,062` 字节 /
    ~2.7 MiB）。
  - CLI 内置打包 CAR：`apps/cli/dist/builtins/app.console.car`（`2,796,062`
    字节 / ~2.7 MiB）。
  - SHA-256 精确一致：`85ad597b4be0b22b50e25f181ceafaead2183349348a4f262fcb022ae9338944`。
  - 运行时 App
    CID：`bafybeiamegiumze7m3knb5s3tkoeftxetopzbollrzq6sn3agzll76y5im`（Schema
    CID：`bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`，View
    URI：`ui://ipab/system-console`）。
  - 单文件前端产物：`bundles/system-console/dist/prepared-app/resources/mcp/console.html`（`898,849`
    字节 / ~878 KiB），已核查无任何外部 CDN `<script>`/`<link>`
    引用，支持完全离线自包含运行。
- **隔离边界与回滚说明**：
  - 本次 `deployment` 自测**未执行**
    `pnpm link-cli`，未修改全局 CLI 链接，未触碰用户默认
    `--state-dir`、本机已有 Swarm、运行中 Daemon 或浏览器 Sessions；因此无需回滚本机环境。
  - 所有实测均通过当前 worktree 构建出的
    `node apps/cli/dist/main.js --state-dir <ISOLATED_DIR>` 运行。

## Agent 自测记录（验了哪些东西）

在完全独立的私有临时目录（`chmod 700`）启动隔离 Daemon，全程零干扰用户既有环境，逐项完成 TC-22 与 TC-23 对应端到端验证：

1. **Profile 与测试夹具写入（`local` Swarm）**：
   - 执行
     `profile --name "Wei (Test)" --description "US-01 Deployment Verification" --json`，确认账户 Profile 持久化生效。
   - 使用 `bundle build` 组装 Content Bundle
     `design-kit.car`（CID：`bafybeib3n37tsa5k4ivd2ga5edmt2pmfaudpfw63lhihd6erlna3f2eu5e`，`title: "UI Design Kit"`，`description: "Cross-platform component tokens and accessibility guidelines"`，内部含
     `manifest.json`、`guide.md`、`tokens/palette.json` 及 `.bundle.yaml` /
     `.bundle-type.yaml`），并通过 `fs set` 写入 `kits/design-kit`。
   - 通过 `fs set` 写入嵌套目录与不同路径同名文件：`docs/architecture/readme.md`
     与 `docs/guides/readme.md`。
2. **离线启动内置 `builtin://console` Session**：
   - 执行
     `node apps/cli/dist/main.js --state-dir <DIR> --json exec --no-open builtin://console`，成功拉起活跃会话
     `s1`（`status: "active"`）。
   - 确认运行 `appCid`
     与构建产物精确一致（`bafybeiamegiumze7m3knb5s3tkoeftxetopzbollrzq6sn3agzll76y5im`），`viewUri`
     为
     `ui://ipab/system-console`，并完整暴露 US-01 新增只读工具：`console_profile`、`console_fs_ls`、`console_fs_stat`、`console_fs_search`。
3. **真实 MCP 工具端到端验证（`session call s1 ...`）**：
   - **`console_profile`**：返回
     `displayName: "Wei (Test)"`，未暴露公钥或敏感凭据。
   - **`console_fs_ls`（根目录 / 子目录 / Bundle 内部）**：
     - 根目录 `path: ""` 返回 `docs`、`ipab`、`kits`（`isInsideBundle: false`,
       `parentPath: null`）；
     - 子目录 `path: "docs"` 返回 `architecture`、`guides`；`path: "kits"` 返回
       `design-kit`（`kind: "bundle"`, `title: "UI Design Kit"`,
       `description: "Cross-platform component tokens and accessibility guidelines"`）；
     - 进入 Bundle 内部 `path: "kits/design-kit"` 返回
       `isInsideBundle: true`、`parentPath: "kits"`，仅列出
       `tokens`、`guide.md`、`manifest.json` 共 3 项，**确认隐藏 `.bundle.yaml`
       与 `.bundle-type.yaml`**；
     - 进入 Bundle 子目录 `path: "kits/design-kit/tokens"` 返回
       `palette.json`（`kind: "file"`, `size: 41`）。
   - **`console_fs_stat`（Bundle 与普通文件详情）**：
     - `path: "kits/design-kit"` 返回
       `kind: "bundle"`、`title: "UI Design Kit"`、`description`、完整
       `schemaCid` 与
       `contentLink: "ipfs://bafybeib3n37tsa5k4ivd2ga5edmt2pmfaudpfw63lhihd6erlna3f2eu5e"`；
     - `path: "kits/design-kit/guide.md"` 返回 `kind: "file"`、`size: 64` 与
       `contentLink: "ipfs://bafkreifvzw6avygs5omdhaag6zbuq7qsebtbkopnyc5giqdf6zberzblna"`。
   - **`console_fs_search`（全 Swarm 搜索）**：
     - `q: "accessibility"`：`scope: "entire-swarm"`，精准命中 Bundle
       `kits/design-kit`（命中 `description` 简介）；
     - `q: "palette"`：`scope: "entire-swarm"`，精准命中 Bundle 内部普通文件
       `kits/design-kit/tokens/palette.json`（`kind: "file"`）；
     - `q: "readme.md"`：`scope: "entire-swarm"`，同时命中不同路径下的同名文件
       `docs/architecture/readme.md` 与 `docs/guides/readme.md`（及内置模板中的
       `README.md`）。
4. **真实 Web UI 与 `ui://ipab/system-console` 资源核查（`curl`）**：
   - 通过 `session view s1 --no-open --json` 获取回环宿主地址
     `webUrl`（`/ui/sessions/s1?token=...`）与视图资源地址
     `frameUrl`（`/ui/r/bafybeic675n57s4pekvgssp6fkzi22x65x6f7w6ytdqxxbicekyxd2qjwi/console.html`）。
   - 访问 `webUrl`：返回 `HTTP/1.1 200 OK`、`29,706`
     字节 HTML，`Cache-Control: no-store`、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、严格 nonce
     CSP 及 `HttpOnly; SameSite=Strict` 会话 Cookie；页面包含 `console.html`
     iframe，**确认不包含 Daemon Bearer Token**（`daemonTokenPresent: false`）。
   - 访问 `frameUrl`（对应 `ui://ipab/system-console`）：返回
     `HTTP/1.1 200 OK`、`898,849` 字节（与构建产物 `console.html`
     字节数完全一致），带 `Cache-Control: private, max-age=31536000, immutable`
     与严格 CSP（`default-src 'none'; frame-src 'none'; object-src 'none'`），包含 US-01 视图逻辑标识（`console_fs_ls`/`console_fs_search`/`console_profile`），**确认不包含 Daemon
     Bearer Token**（`daemonTokenPresent: false`）。
5. **非破坏性与隔离清理**：
   - `config get swarm.default --json` 保持 `source: "default"` 未被修改。
   - 执行 `session close s1 --json`（`status: "finished"`）与
     `daemon stop --json`（`running: false, stopped: true, pid: 11276`），删除临时
     `--state-dir`，核查无任何残留测试进程。

## 用户验收指引

以下命令在全新隔离 `--state-dir` 中启动当前 worktree 的新版内置 System
Console，**不会影响**你本机正在运行的 Daemon、Sessions 或默认 Swarm 配置：

```bash
cd /Users/weiwei/Code/ipab.worktrees/us-01-requirements-discussion-setup
STATE_DIR="$(mktemp -d)" && chmod 700 "$STATE_DIR"

# 1. 可选：设置测试 Profile 名称
node apps/cli/dist/main.js --state-dir "$STATE_DIR" profile --name "Wei (Preview)"

# 2. 启动内置 System Console 并自动在浏览器打开 Web UI
node apps/cli/dist/main.js --state-dir "$STATE_DIR" exec builtin://console

# 3. 验收结束后清理本次隔离实例
node apps/cli/dist/main.js --state-dir "$STATE_DIR" daemon stop
rm -rf "$STATE_DIR"
```

### 建议手工验收检查点（对应 TC-23）

1. **顶栏与本机全局视图往返**：确认三段式顶栏（左 `Files` /
   `Sessions`、中 Spotlight 触发框、右合并「Swarm &
   Profile」入口）；通过右上角切换进入 `Overview` / `Swarms` / `Storage` /
   `Diagnostics` 确认「本机全局范围」标注，返回 `Files` 后原目录路径保持不变。
2. **目录浏览与 Bundle 双态交互**：逐层进入目录、使用面包屑与返回上级；单击 Bundle 在右侧
   `FileInspector` 查看 `title`、`description` 与完整 `ipfs://<CID>`
   并测试复制；双击或点击按钮进入 Bundle 内部文件，确认隐藏 `.bundle.yaml` /
   `.bundle-type.yaml`。
3. **Spotlight 全 Swarm 搜索（`⌘K` /
   `Ctrl+K`）**：核对全 Swarm 作用域提示，搜索 Bundle 简介关键词与 Bundle 内部文件路径，使用方向键预览并测试「复制 CID 内容链接」「定位到所在目录」与
   `Esc` 无损返回。
4. **窄屏与非破坏性**：将窗口缩窄至 `<= 760px`
   确认单栏与详情抽屉无横向溢出；确认切换 Swarm 不改写 CLI 默认值。
5. **验收结论**：亲手体验符合预期后，请明确回复接受 `deployment`
   阶段，再记录最终 `accept (authority: "user")` 事件。

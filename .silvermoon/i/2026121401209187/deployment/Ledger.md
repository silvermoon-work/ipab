# 部署记录（Ledger）：Artifact Bundle 声明式卡片预览元数据

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 本轮迭代 `deployment` 阶段已授权为 `delegated` 策略：已完成本机 macOS Daemon
> 与新版内置 System Console 部署、复用并实测 `local` Swarm 中 32 个多形态 Demo
> Bundles，以及
> `TC-D01`、`TC-D02`、`TC-D04`（含 Bundle 内部文件透明展示）最新真实端到端验证。

## 部署内容（部署了哪些东西）

- **部署基线**：当前分支实现提交至 `a75d68fa`（合并主干至 `58fc7a97`，已包含全仓
  `pnpm check`
  通过的全部包产物：`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/app-sdk`、`@ipab/open-sdk`、`@ipab/cli`
  与内置 `@ipab/system-console` CAR，以及 System
  Console 进入 Bundle 内部目录后透明展示全部真实内部文件的迭代变更）。
- **本机运行环境（macOS）**：
  - 使用本 worktree 最新构建的 `node apps/cli/dist/main.js daemon restart`
    干净重启本机 IPAB Daemon（替换此前来自旧 worktree `sync-latest-code`
    的进程）；
  - Daemon 运行状态：`PID = 15722`，`Port = 65020`，`stateDir = /Users/weiwei/.local/share/ipab`，`activeSessions = 0`；
  - 新增路由已在线生效：`GET|HEAD|OPTIONS /ui/preview/thumbnail/<bundleCid>`、`POST /v1/bundles/card-previews`，以及新版内置
    `builtin://console`（含「列表 / 卡片」网格切换、`<ArtifactCard>` 与
    `isInsideBundle` 全量内部文件透明展示）。
- **已验证的 `local` Swarm
  32 个演示 Bundles**（路径：`ipab://local/demo/card-previews/<slug>`，原有
  `/demo/*` 条目完整保留）：
  1. **18 个 `large` 版式多彩 640×360 PNG 卡片**（`01-architecture-map` –
     `18-release-dashboard`）：
     - 显式声明
       `preview: .bundle-preview.yaml`，含不同色板与几何/图表视觉封面、中英文标题与摘要、`alt`、`width: 640`、`height: 360`。
     - 示例：`01-architecture-map`（`bafybeiblyorupgkcoaw3qyztlctjh3hjshecyjqimwjyirq5ydw3jbci4e`）、`18-release-dashboard`（`bafybeib7xsp3vl7yfal3zrhxthvfjkgr2yre7a5i7zr6qg6a6co5fl7dy4`）。
  2. **4 个 `compact`
     版式全白名单 MIME 卡片**（覆盖全部 4 种允许的静态光栅格式）：
     - `19-compact-png`（`image/png`，`bafybeic4e5h6bv2di4ypxll77zoh4klfclcfwuwjvnjzxwvhpull46z2da`）
     - `20-compact-jpeg`（`image/jpeg`，`bafybeigflzrbdur2fhmnxuzqaa7opepaxhzhds7ahmuyhnfnozxpf56oue`）
     - `21-compact-webp`（`image/webp`，`bafybeif7w5fraic3byux4n7uqqfq6cvvql3e77awz4xnqnqb3twbnxp5ky`）
     - `22-compact-avif`（`image/avif`，`bafybeihgno6h5q6sb3gdiwyfdgdwcbxbwvo5grt57i2tadl2vszyxhxokm`）
  3. **4 个自定义 `manifest.preview` 显式路径卡片**（`23-custom-meta-card` –
     `26-custom-nested-thumb`）：
     - 如
       `23-custom-meta-card`（`preview: meta/card.yaml`，`bafybeiape3ug3bwt2s7n6pm67u5ufddttryvgkuu7q4cgs2cpb6isaxwhu`），验证显式引用原则与进入
       Bundle 内部目录后的全量真实文件透明展示。
  4. **2 个图片类 `manifest.entry`
     零重复复用卡片**（`entry === thumbnail.path`）：
     - `27-entry-poster-png`（`bafybeigt4vojyxo4oxwvmmcu2iqzjvuj7fe4ety4zvuhvddzgo4tuoizaa`）、`28-entry-diagram-png`（`bafybeicvkcsvojrfqd6mwgwztmen6c3t326teeuiv7y3vsexctzbwmtquu`）。
  5. **2 个存量无 `preview` 回退样本**（`manifest-fallback`）：
     - `29-legacy-note`（`bafybeiex5gnqcreap6fy546njwud37akwrptfvlmioqhdxun5chudjo6fm`）、`30-legacy-config`（`bafybeifltm2otpmxya2xflfj7gs6hx37jsn2vdbpyslu7xstkm6gf3qhdm`）。
  6. **2 个显式引用对照样本**（`.bundle.yaml` 省略
     `preview`，根目录放置未被引用或损坏的 `.bundle-preview.yaml`）：
     - `31-control-unreferenced-preview`（`bafybeib2plfyjmiac5bygqicepi6q375fkva5sw3s33u7o6ajk4stbosyq`）、`32-control-corrupt-unreferenced`（`bafybeigvhv4a4xdwlgr77dqpz2dclrixxijp7pzdh3u3x6o4xrqpqzwefy`）。
- **回滚方式**：可通过 `ipab fs rm ipab://local/demo/card-previews`
  移除演示目录，并重启原版 `ipab daemon` 即可无痕回退。

## Agent 自测记录（验了哪些东西）

1. **`TC-D01`（批量 32 卡零子进程提取）**：
   - 调用实运行 macOS Daemon 的
     `POST http://127.0.0.1:65020/v1/bundles/card-previews` 批量读取全部 32 个
     `ipab://local/demo/card-previews/*` 目标，返回 `200 OK`、32/32
     保序无错误：28 条 `source: "preview-file"` 且附带有效 `thumbnail.url`，4
     条（`29-legacy-note`、`30-legacy-config`、`31-control-unreferenced-preview`、`32-control-corrupt-unreferenced`）`source: "manifest-fallback"`、`thumbnail: null`、`degradedReason: null`（确认
     `31`/`32` 未隐式加载未引用的 `.bundle-preview.yaml`）。
   - `node apps/cli/dist/main.js daemon status --json` 确认全程
     `activeSessions: 0`（零 Artifact 子进程启动）。
2. **`TC-D02`（缩略图 HTTP 安全响应头、缓存与鉴权）**：
   - 实测 `GET http://127.0.0.1:65020/ui/preview/thumbnail/<bundleCid>`
     覆盖全部 4 种白名单格式：`19-compact-png`（`image/png`，11,705
     B）、`20-compact-jpeg`（`image/jpeg`，11,132
     B）、`21-compact-webp`（`image/webp`，21,636
     B）、`22-compact-avif`（`image/avif`，2,896 B），均返回 `200 OK`
     及全部 8 项安全响应头（精确
     `Content-Type`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=31536000, immutable`、`ETag: "<cid>"`、`Referrer-Policy: no-referrer`、`Cross-Origin-Resource-Policy: cross-origin`、`Access-Control-Allow-Origin: *`）。
   - 实测 `If-None-Match: "<cid>"` 返回 `304 Not Modified`（0 B）；`HEAD` 返回
     `200 OK`（0 B）；未授权 CID
     `bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi` 返回
     `403 Forbidden` 且 `Cache-Control: no-store`。
3. **`TC-D03`（真实 `ipab bundle build` 构建期拦截）**：
   - 正例合法 PNG Bundle 退出码 `0`；
   - 反例 5 项全部以退出码 `1` 清晰拒绝：
     - 含 `<script>` 的
       `.svg`：`Unsupported thumbnail MIME type. [assets/cover.svg]`；
     - `.png`
       伪装 HTML：`Thumbnail file header does not match its declared static raster image type. [assets/fake.png]`；
     - 530
       KiB 超限 PNG：`File exceeds its parsing byte limit. [assets/huge.png]`；
     - `../outside.png`
       路径穿越：`Unsafe bundle-relative path. [../outside.png]`；
     - `assets/.secret.png`
       隐藏点段：`Thumbnail path cannot contain hidden or control path segments. [assets/.secret.png]`。
4. **`TC-D04`（System Console FS 内联预览与 Bundle 内部文件透明展示）**：
   - 打开临时 `builtin://console` 会话（`s67`），调用
     `console_fs_ls`（`identityKey: "local:builtin"`）：
     - 列出 `/demo/card-previews`（`isInsideBundle: false`）：全部 32 个条目均为
       `kind: "bundle"` 且内联返回 `cardPreview`（28 条 `preview-file`、4 条
       `manifest-fallback`，其中 `31-control-unreferenced-preview` 为
       `source: "manifest-fallback"`、`thumbnail: null`、`degradedReason: null`，绝不隐式加载未引用的
       `.bundle-preview.yaml`）；
     - 进入
       `/demo/card-previews/23-custom-meta-card`（`isInsideBundle: true`）：透明返回全部
       5 项
       `["assets", "meta", ".bundle-type.yaml", ".bundle.yaml", "content.json"]`（`.bundle.yaml`
       与 `manifest.type` 所指 `.bundle-type.yaml` 全部可见）；
     - 进入
       `/demo/card-previews/23-custom-meta-card/meta`（`isInsideBundle: true`）：透明返回全部
       2 项 `["card.yaml", "readme.txt"]`（`manifest.preview` 显式声明的
       `meta/card.yaml` 可见）；
     - 进入
       `/demo/card-previews/31-control-unreferenced-preview`（`isInsideBundle: true`）：透明返回全部
       5 项
       `["assets", ".bundle-preview.yaml", ".bundle-type.yaml", ".bundle.yaml", "note.json"]`（`.bundle.yaml`、`.bundle-type.yaml`
       与未被引用的 `.bundle-preview.yaml` 全部可见）。
   - 关闭临时 `builtin://console` 会话 `s67` 后，再次确认 `daemon status --json`
     返回 `activeSessions: 0`（零 Artifact 子进程残留）。

## 用户验收指引

1. **打开新版 System Console**（已在 `http://127.0.0.1:65020` 运行）：
   - 优先通过 MCP Apps 打开
     `builtin://console`（`openBrowser: false`），或在终端执行：
     ```bash
     node apps/cli/dist/main.js exec builtin://console --open-browser
     ```
2. **浏览高密度演示卡片网格（`TC-D01`）**：
   - 在左侧选择 `local` Swarm，进入 `/demo/card-previews` 目录；
   - 点击工具栏视图切换按钮，从「列表」切换到「卡片」网格视图，确认 32 张卡片流畅呈现：
     - `01`–`18` 显示多彩 640×360 大图封面卡片（`large`）；
     - `19`–`22` 显示紧凑卡片（`compact`，覆盖 PNG/JPEG/WebP/AVIF）；
     - `23`–`26`（自定义 `meta/card.yaml` 等路径）与 `27`–`28`（图片复用
       `entry`）正常渲染缩略图；
     - `29`–`30`（存量无 `preview`）与 `31`–`32`（未引用 `.bundle-preview.yaml`
       对照组）均优雅回退为默认紧凑卡片（无缩略图、绝不加载 `31`/`32`
       中的未引用文件）。
   - 检查页面内卡片网格区域无
     `<iframe>`，切到 Sessions 页确认浏览卡片未启动任何新的 Artifact 子进程。
3. **检查详情面板与 Bundle 内部文件透明展示（`TC-D04`）**：
   - 单击任意带图卡片（如 `01-architecture-map`），右侧 `FileInspector`
     顶部显示静态缩略图；
   - 选中 `23-custom-meta-card`
     点击「进入内部文件」，确认根目录透明展示全部真实文件（包括
     `.bundle.yaml`、`.bundle-type.yaml`、`content.json` 与
     `assets/`、`meta/`），进入
     `meta/` 子目录同样透明展示 `card.yaml` 与 `readme.txt`；
   - 选中 `31-control-unreferenced-preview` 点击「进入内部文件」，确认
     `.bundle.yaml`、`.bundle-type.yaml`、未被引用的
     `.bundle-preview.yaml`、`note.json`
     与 `assets/` 全部透明可见，同时上级目录卡片仍为
     `manifest-fallback`（不隐式加载未引用的 `.bundle-preview.yaml`）。
4. **抽查缩略图安全头与缓存（`TC-D02`，可选）**：
   - 打开浏览器 DevTools Network 面板，筛选 `/ui/preview/thumbnail/`，核实 `200`
     响应携带
     `nosniff`、`default-src 'none'; sandbox`、`private, max-age=31536000, immutable`，切出再切回目录命中缓存。

# 部署记录（Ledger）：Artifact Bundle 声明式卡片预览元数据

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 本阶段保持 `consensus` 策略：已完成本机 Daemon 与内置 System Console
> 部署、32 个多形态 Demo Bundles 注入 `local` Swarm 及 `TC-D01`–`TC-D04`
> 真实端到端自测，现提交供用户亲手验收。

## 部署内容（部署了哪些东西）

- **部署基线**：当前分支实现提交至 `abff71f6`（已包含全仓 `pnpm check`
  通过的全部包产物：`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/app-sdk`、`@ipab/open-sdk`、`@ipab/cli`
  与内置 `@ipab/system-console` CAR）。
- **本机运行环境**：
  - 使用本 worktree 最新构建的 `node apps/cli/dist/main.js` 重启空闲本机 IPAB
    Daemon；
  - Daemon 运行状态：`PID = 58816`，`Port = 50705`，`stateDir = C:\Users\leescott.REDMOND\AppData\Local\ipab`；
  - 新增路由已在线生效：`GET|HEAD|OPTIONS /ui/preview/thumbnail/<bundleCid>`、`POST /v1/bundles/card-previews`，以及新版内置
    `builtin://console`（含「列表 / 卡片」网格切换与 `<ArtifactCard>`）。
- **已注入 `local`
  Swarm 的 32 个演示 Bundles**（路径：`ipab://local/demo/card-previews/<slug>`，原有
  `/demo/*` 条目完整保留）：
  1. **18 个 `large` 版式多彩 640×360 PNG 卡片**（`01-architecture-map` –
     `18-release-dashboard`）：
     - 显式声明
       `preview: .bundle-preview.yaml`，含不同色板与几何/图表视觉封面、中英文标题与摘要、`alt`、`width: 640`、`height: 360`。
     - 示例：`01-architecture-map`（`bafybeiddt2dgxdkyk5i7pkomon5jfpvvdcglb36lyfuxungpjh5wv6d7wm`）、`18-release-dashboard`（`bafybeibdaaocwbz5i7u2x2pzauxdj3gr2gszovpgnk6dv5if3sgifxphvu`）。
  2. **4 个 `compact`
     版式全白名单 MIME 卡片**（覆盖全部 4 种允许的静态光栅格式）：
     - `19-compact-png`（`image/png`，`bafybeihypvsffr2mwikziq4aa2ld6djj7tvy5dvthckg63qzf65gz4xwe4`）
     - `20-compact-jpeg`（`image/jpeg`，`bafybeia53tyyjvveuzmth3mqfkyimnyww6h6enukzjfijdphjju5eho5sq`）
     - `21-compact-webp`（`image/webp`，`bafybeibjnko7oabqg3ls3ie64ffjehszlmce257rj4wtezkuzygtmin25a`）
     - `22-compact-avif`（`image/avif`，`bafybeih6v2utifkif7wrrrpc4mz63asiftotoncflpx6yjtljupgxtefdq`）
  3. **4 个自定义 `manifest.preview` 显式路径卡片**（`23-custom-meta-card` –
     `26-custom-nested-thumb`）：
     - 如
       `23-custom-meta-card`（`preview: meta/card.yaml`，`bafybeidg6jyvm46fd3ofxb2tlaio4663yxj3baftqkc7eu6hxmzax3dnuy`），验证显式引用原则与 System
       Console 动态内部文件隐藏。
  4. **2 个图片类 `manifest.entry`
     零重复复用卡片**（`entry === thumbnail.path`）：
     - `27-entry-poster-png`（`bafybeidmdngru2i6k6mz4u4zv2w6di7eduvp4twqwuwf5jjckddnhqedzq`）、`28-entry-diagram-png`（`bafybeihontdjdevjsn4cswhbgh3b6vpp5pxhyzbbroydphlrnjzezqhb54`）。
  5. **2 个存量无 `preview` 回退样本**（`manifest-fallback`）：
     - `29-legacy-note`（`bafybeifdeqbx2lv5qde3fnxqyog7ju65xwthpefyf27kjjj32kqf32v5ta`）、`30-legacy-config`（`bafybeiddhhlvdwg647jpmibiqyxphch4f3wb5ty2sshq2xoaa55ypfczku`）。
  6. **2 个显式引用对照样本**（`.bundle.yaml` 省略
     `preview`，根目录放置未被引用或损坏的 `.bundle-preview.yaml`）：
     - `31-control-unreferenced-preview`（`bafybeibkonrcnr4sk7b53eokm76h35ha2tfjxjsjgrnxmi6z2waupo6gzm`）、`32-control-corrupt-unreferenced`（`bafybeiapfzpoi45ypz5qyp5jegm7mymyldtkbvkjcqo6numjxsxwkivhuu`）。
- **回滚方式**：可通过 `ipab fs rm ipab://local/demo/card-previews`
  移除演示目录，并重启原版 `ipab daemon` 即可无痕回退。

## Agent 自测记录（验了哪些东西）

1. **`TC-D01`（批量 32 卡零子进程提取）**：
   - 调用实运行 Daemon 的 `POST http://127.0.0.1:50705/v1/bundles/card-previews`
     批量读取全部 32 个 `ipab://local/demo/card-previews/*` 目标，返回
     `200 OK`、32/32 保序无错误：28 条 `source: "preview-file"` 且附带有效
     `thumbnail.url`，4 条（`29`–`32`）`source: "manifest-fallback"`、`thumbnail: null`、`degradedReason: null`（确认
     `31`/`32` 未隐式加载未引用的 `.bundle-preview.yaml`）。
   - `node apps/cli/dist/main.js daemon status --json` 确认全程
     `activeSessions: 0`（零子 App 进程启动）。
2. **`TC-D02`（缩略图 HTTP 安全响应头、缓存与鉴权）**：
   - 实测 `GET /ui/preview/thumbnail/<bundleCid>`
     覆盖全部 4 种白名单格式：`image/png`（51,859 B）、`image/jpeg`（136
     B）、`image/webp`（34 B）、`image/avif`（24 B），均返回 `200 OK`
     及全部 8 项安全响应头（精确
     `Content-Type`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=31536000, immutable`、`ETag: "<cid>"`、`Referrer-Policy: no-referrer`、`Cross-Origin-Resource-Policy: cross-origin`、`Access-Control-Allow-Origin: *`）。
   - 实测 `If-None-Match: "<cid>"` 返回 `304 Not Modified`（0 B）；`HEAD` 返回
     `200 OK`（0 B）；未授权 CID 返回 `403 Forbidden` 且
     `Cache-Control: no-store`。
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
4. **`TC-D04`（System Console FS 内联与动态控制文件隐藏）**：
   - 实测 `console_fs_ls` 列出 `demo/card-previews`：全部 32 个 `bundle`
     条目内联返回 `cardPreview`；
   - 进入 `demo/card-previews/23-custom-meta-card`：可见
     `["assets", "meta", "content.json"]`（隐藏
     `.bundle.yaml`、`.bundle-type.yaml`）；进入 `.../meta`：可见
     `["readme.txt"]`（显式声明的 `meta/card.yaml` 被动态隐藏）；
   - 进入 `demo/card-previews/31-control-unreferenced-preview`：可见
     `["assets", ".bundle-preview.yaml", "note.json"]`（未被 `.bundle.yaml`
     引用的 `.bundle-preview.yaml` 不被误藏）。

## 用户验收指引

1. **打开新版 System Console**（已在 `http://127.0.0.1:50705` 运行）：
   - 优先通过 MCP Apps 打开
     `builtin://console`（`openBrowser: false`），或在终端执行：
     ```powershell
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
3. **检查详情面板与动态控制文件隐藏（`TC-D04`）**：
   - 单击任意带图卡片（如 `01-architecture-map`），右侧 `FileInspector`
     顶部显示静态缩略图；
   - 选中 `23-custom-meta-card` 点击「进入内部文件」，确认
     `.bundle.yaml`、`.bundle-type.yaml` 与 `meta/card.yaml` 被动态隐藏；
   - 选中 `31-control-unreferenced-preview` 点击「进入内部文件」，确认未被引用的
     `.bundle-preview.yaml` 保持可见。
4. **抽查缩略图安全头与缓存（`TC-D02`，可选）**：
   - 打开浏览器 DevTools Network 面板，筛选 `/ui/preview/thumbnail/`，核实 `200`
     响应携带
     `nosniff`、`default-src 'none'; sandbox`、`private, max-age=31536000, immutable`，切出再切回目录命中缓存。

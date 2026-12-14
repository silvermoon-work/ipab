# 核心设计：Artifact Bundle 声明式卡片预览元数据（Card Preview Metadata）

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 本文件回应 [research-scope/Spec.md](../research-scope/Spec.md)
> 中标记为
> `[x]`（用户核心关注）的 7 项问题（Q1–Q7）；Agent 补充调研的 5 项问题（Q8–Q12）见
> [Supplemental.md](./Supplemental.md)。
> 并行协作：与可嵌入的子 App Session 渲染 Idea
> `20261214012076fc`（`embedded-app-session`）正交互补，并在 System Console 的
> `FileExplorerView` 通过单一回调 `onOpenEmbeddedBundle(entry: ConsoleFsEntry)`
> 实现零代码耦合衔接。

## 整体架构总览

```text
Artifact Bundle (UnixFS 不可变快照, rootCid)
├── .bundle.yaml              # 实例描述：title, description, entry, type, [新增可选] preview
├── .bundle-type.yaml         # 既有纯类型定义：contentType, schema → TID（绝不改动）
├── .bundle-preview.yaml      # [新增可选] 由 manifest.preview 引用的卡片预览元数据（≤16 KiB, 纯数据 YAML）
├── <entry>                   # 入口内容（批量读卡时默认不读取、不校验 entry）
└── preview/cover.webp        # [新增可选] 静态光栅缩略图（PNG/JPEG/WebP/AVIF, ≤512 KiB）

                    │
                    ▼ 零子进程 · 浅层 UnixFS 读取
    @ipab/bundle: readBundleCardPreview / readBundleCardPreviews / readBundleThumbnail
                    │
        ┌───────────┴──────────────────────────────┐
        ▼ 元数据提取与批量接口                      ▼ 静态缩略图只读安全交付
  apps/cli:                                  apps/cli:
  - system-console-fs.ts (ConsoleFsEntry     - daemon-preview-assets.ts
    内联 cardPreview，零额外往返)              GET|HEAD /ui/preview/thumbnail/<bundleCid>
  - daemon-api.ts / daemon-mcp.ts            - 仅按 canonical bundleCid 寻址（无路径参数）
    fs_stat / fs_get / POST /v1/bundles/     - Session 级授权 CID 白名单 + Loopback Host 校验
    card-previews                            - 强制 magic bytes + MIME 白名单 + nosniff + immutable
        │                                          │
        └───────────────────┬──────────────────────┘
                            ▼
  消费端：bundles/system-console (FileExplorerView 列表/卡片网格切换 + ArtifactCard + FileInspector)
    - 单屏数十～上百张纯声明式卡片：零 <iframe>、零子 App 进程、零自定义代码执行
    - 单击选中看详情；双击/点击「展开完整应用」→ onOpenEmbeddedBundle(entry)
      → 交由 20261214012076fc 挂载单个 <EmbeddedSessionFrame>
```

### 核心设计不变量（Design Invariants）

1. **显式引用原则（Explicit-Only References）**：除唯一运行时根入口
   `.bundle.yaml`
   与纯构建期 `.bundle-ignore`
   外，Bundle 内所有相互引用均必须通过显式路径表达（`.bundle.yaml`
   的 `entry`、`type`、可选 `preview`，以及预览文件内的
   `thumbnail.path`）。任何运行期代码、SDK、Builder
   或消费端均**不得**隐式探测或硬编码 `.bundle-preview.yaml`
   等魔法文件名；即使 Bundle 根目录存在名为
   `.bundle-preview.yaml` 的文件，只要 `.bundle.yaml` 未显式声明
   `preview`，协议层也将其视作普通不透明文件，绝不隐式加载。
2. **纯数据零代码执行**：协议层与渲染层绝不接受或执行 JS、WASM、HTML、CSS、SVG
   脚本或外部远程 URL / `data:` URI；缩略图仅允许本地 Bundle 内静态光栅图像。
3. **存量 100% 向后兼容且 TID 不变**：`.bundle.yaml` 的 `preview`
   为严格可选字段（存量
   Bundle 省略即可，CID 与校验结果零变化）；`.bundle-type.yaml` 绝不改动，既有
   TID（`schemaKey`）计算 100% 保持不变。
4. **构建期严格拒绝、运行期优雅降级**：打包与 App 保存时对非法
   `manifest.preview`
   指向文件或非法缩略图 fail-closed 报错；只读列表渲染与卡片提取对异常元数据或损坏缩略图安全回退至
   `.bundle.yaml` 基础信息，永不拖垮容器视图。
5. **缩略图 HTTP 交付零路径注入面**：Daemon 缩略图端点仅接受
   `<bundleCid>`，由服务端自行沿
   `.bundle.yaml → manifest.preview → thumbnail.path`
   全链路显式解析并校验魔数与上限后返回图片字节，外部调用方无法构造任意文件路径读取
   Bundle 内其他内容；前端消费端只使用接口显式返回的
   `thumbnail.url`，不自行拼接路由。

---

## 用户关注的问题（调研结果）

### 问题 1：元数据载体形态与 `.bundle.yaml` 兼容性

#### 1.1 结论摘要

**选定与 `type: .bundle-type.yaml` 完全对称的显式引用模型**：在 `.bundle.yaml`
新增可选路径引用字段 `preview`（安全相对路径，默认惯例指向
`.bundle-preview.yaml`），预览字段正文独立承载于该 YAML 文件中。

```yaml
# .bundle.yaml
title: Project Plan
description: Q2 milestone plan
entry: plan.json
type: .bundle-type.yaml
preview: .bundle-preview.yaml # 可选；通常为 .bundle-preview.yaml，存量 Bundle 省略
```

#### 1.2 方案对比与代码证据

| 对比维度                    | 方案 A：在 `.bundle.yaml` 内联全部预览字段 | 方案 B：隐式根目录 `.bundle-preview.yaml`（不改 `.bundle.yaml`） | 方案 C（选定）：`.bundle.yaml` 可选 `preview` 路径引用 → `.bundle-preview.yaml`                                                                      |
| --------------------------- | ------------------------------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **与 IPAB 协议对称性**      | `.bundle.yaml` 职责膨胀，混入展示细节      | 引入“隐式魔法文件名”例外，与 `entry`/`type` 显式索引风格不一致   | **完全一致**：打包进产物的全部运行时协议组件（`entry`、`type`、可选 `preview`）均由 `.bundle.yaml` 显式索引（`.bundle-ignore` 为构建期文件不进产物） |
| **存量 Bundle 兼容 & TID**  | 兼容，TID 不变                             | 兼容，TID 不变                                                   | **100% 兼容，TID 不变**：存量 Bundle 省略 `preview`，CID 与既有校验零变化                                                                            |
| **浅层读取探测开销**        | 无额外块读取                               | 存量 Bundle 需额外检查根目录是否存在 `.bundle-preview.yaml`      | **存量 0 探测开销**：读 `.bundle.yaml` 发现无 `preview` 字段即直接返回回退卡片                                                                       |
| **Open App 运行期更新**     | 每次更新缩略图都要改 `.bundle.yaml`        | 直接补丁 `.bundle-preview.yaml`                                  | 已有 `manifest.preview` 时直接补丁目标文件；首次新增时由 Host `deriveBundle` 受控写入 `manifest.preview`（仍禁止 Codec 任意改 `.bundle.yaml`）       |
| **GA 前旧版 `rc.*` 二进制** | 旧版报未知键 `MANIFEST_INVALID`            | 旧版忽略 `.bundle-preview.yaml`                                  | 旧版 `rc.*` 打开**带 `preview` 键的新 Bundle** 会报未知键（IPAB 尚处 GA 前 `rc` 阶段，升版即可；优先换取长期清晰的协议一致性）                       |

#### 1.3 `.bundle.yaml` 校验与控制路径规则更新

1. **`packages/bundle/src/types.ts`（`BundleManifest`）**：
   - 新增可选字段 `readonly preview?: string;`。
2. **`packages/bundle/src/parsing.ts`（`normalizeBundleManifest`）**：
   - 允许键集合从 `{title, description, entry, type}` 扩展为
     `{title, description, entry, type, preview}`，**继续严格拒绝任何其他未知键**；
   - 当提供 `preview` 时：必须为 `string`（拒绝 `null` / `undefined`
     / 非字符串），经
     `safePath(preview)` 校验；
   - 保留控制路径与互斥冲突检查集合扩展为
     `[entry, type, preview(若存在), ".bundle.yaml", ".bundle-ignore"]`（大小写折叠后拒绝相等或父子路径重叠），防止
     `preview` 与 `entry`、`type`、`.bundle.yaml`、`.bundle-ignore` 冲突；
   - 未提供 `preview` 时，归一化结果不含 `preview` 属性，与存量 `BundleManifest`
     结构完全一致。
3. **`apps/cli/src/system-console-fs.ts`（动态内部控制文件隐藏，不硬编码魔法名）**：
   - 遵循显式引用原则，**绝不**将 `".bundle-preview.yaml"` 硬编码进静态的
     `BUNDLE_INTERNAL_HIDDEN_FILES` 集合；
   - 当 `isInsideBundle` 为真、浏览 Bundle 内部目录时，依据所属 Bundle 的
     `.bundle.yaml` 动态构造内部控制路径集合
     `{ ".bundle.yaml", manifest.type, manifest.preview(若有) }`
     并按精确路径隐藏（仅 `.bundle.yaml`
     为固定根入口名），既能隐藏任意自定义路径如
     `meta/card.yaml`，也不会误藏未被 `manifest.preview` 引用的普通文件。
4. **`wiki/artifact-bundle.md`**：
   - 在「实例描述文件（`.bundle.yaml`）」补充可选 `preview`
     字段说明，并新增「可选声明式卡片预览文件（通常为
     `.bundle-preview.yaml`）」小节，明确其不属于
     `.bundle-type.yaml`（不影响 TID）、可选且向后兼容存量 Bundle。

---

### 问题 2：字段模型与网页卡片标准对齐

#### 2.1 结论摘要

参考 **Open Graph Protocol（`ogp.me`）**、**Twitter Cards** 与
**oEmbed**，去掉与
`description` 语义重叠的顶层
`caption`，收束为极简、离线自包含的 4 字段声明模型：
`title`、`description`、`layout`、`thumbnail`（`{ path, alt?, width?, height? }`）。

#### 2.2 标准对齐映射表

| `.bundle-preview.yaml` 字段 | 类型与约束                                   | 业界标准映射                                        | 缺失时的回退语义                                                                |
| --------------------------- | -------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| `title`                     | 可选 `string`（`trim()` 非空，≤ 200 字符）   | `og:title` / `twitter:title` / oEmbed `title`       | 回退至 `.bundle.yaml` 的 `manifest.title`                                       |
| `description`               | 可选 `string`（≤ 1000 字符，拒绝 `null`）    | `og:description` / `twitter:description`            | 回退至 `.bundle.yaml` 的 `manifest.description`（缺省为 `""`）                  |
| `layout`                    | 可选 `"compact" \| "large"`                  | Twitter Cards `summary` / `summary_large_image`     | 解析成 `BundleCardPreview` 时：有有效缩略图默认 `"large"`，否则默认 `"compact"` |
| `thumbnail`                 | 可选严格对象（见下表，拒绝 `null` 与未知键） | `og:image` / oEmbed `thumbnail_*`                   | `null`（渲染层回退至类型图标）                                                  |
| `thumbnail.path`            | 必填 `string`（Bundle 内安全相对路径）       | `og:image`（离线自包含，禁止 `http(s):` / `data:`） | 无（`thumbnail` 存在时必填）                                                    |
| `thumbnail.alt`             | 可选 `string`（≤ 256 字符，拒绝 `null`）     | `og:image:alt` / `twitter:image:alt`                | 归一化为 `""`（渲染层无障碍文本可回退至 `title`）                               |
| `thumbnail.width`           | 可选正整数（`1..16384`）                     | `og:image:width` / oEmbed `thumbnail_width`         | 与 `height` 成对出现；缺省为 `null`                                             |
| `thumbnail.height`          | 可选正整数（`1..16384`）                     | `og:image:height` / oEmbed `thumbnail_height`       | 与 `width` 成对出现；缺省为 `null`                                              |

> 说明：
>
> - **不重复声明 `type` 或 `site_name`**：Artifact 的权威类型身份已由
>   `.bundle-type.yaml`
>   的 `contentType` 与 **TID（`schemaKey`）** 提供，避免元数据漂移。
> - **`width` / `height` 成对约束**：若仅声明其一而缺少另一项，视为
>   `MANIFEST_INVALID`，保证前端预占位宽高比始终完整有效（消除高密度列表/网格 CLS 抖动）。
> - **严格未知键拒绝**：`.bundle-preview.yaml` 顶层与 `thumbnail`
>   对象均拒绝任何未定义键，与 `normalizeBundleManifest` / `normalizeBundleType`
>   保持一致。

#### 2.3 YAML 示例与核心 TypeScript 类型（`@ipab/bundle`）

```yaml
title: Q2 产品里程碑计划
description: 覆盖 M4 交付物、跨设备同步验证与发布窗口安排
layout: large
thumbnail:
  path: preview/cover.webp
  alt: Q2 里程碑甘特图缩略图
  width: 1200
  height: 630
```

```ts
// 注：@ipab/bundle 严格遵守显式引用原则，不导出任何隐式默认预览文件名常量，
// 仅按 .bundle.yaml 中显式声明的 manifest.preview 读取预览元数据文件。
export type BundleCardLayout = "compact" | "large";

export type SafeThumbnailMimeType =
  "image/png" | "image/jpeg" | "image/webp" | "image/avif";

export interface BundlePreviewThumbnail {
  readonly path: string;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
}

export interface BundlePreviewMetadata {
  readonly title?: string;
  readonly description?: string;
  readonly layout?: BundleCardLayout;
  readonly thumbnail?: BundlePreviewThumbnail;
}

export type CardPreviewDegradedReason =
  | "PREVIEW_MANIFEST_MISSING"
  | "PREVIEW_MANIFEST_INVALID"
  | "PREVIEW_MANIFEST_TOO_LARGE"
  | "PREVIEW_UNAVAILABLE"
  | "THUMBNAIL_PATH_INVALID"
  | "THUMBNAIL_MISSING"
  | "THUMBNAIL_EMPTY"
  | "THUMBNAIL_TOO_LARGE"
  | "THUMBNAIL_MIME_UNSUPPORTED"
  | "THUMBNAIL_MAGIC_MISMATCH"
  | "THUMBNAIL_UNAVAILABLE";

export interface ResolvedBundleThumbnail {
  readonly path: string;
  readonly mimeType: SafeThumbnailMimeType;
  readonly bytes: number;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
}

export interface BundleCardPreview {
  readonly cid: string;
  readonly schemaCid: string;
  readonly contentType: string;
  readonly title: string;
  readonly description: string;
  readonly layout: BundleCardLayout;
  readonly thumbnail: ResolvedBundleThumbnail | null;
  readonly source: "preview-file" | "manifest-fallback";
  readonly degradedReason: CardPreviewDegradedReason | null;
}
```

---

### 问题 3：静态缩略图安全边界与校验规则

#### 3.1 安全静态图片 MIME 白名单

仅允许以下 4 种无脚本执行风险的静态光栅图像格式（零 SVG、零 HTML、零动态脚本载荷）：

| 允许 MIME    | 允许扩展名（大小写不敏感） | 魔数（Magic Bytes）强校验规则（纯 TS，零外部依赖）                                                                           |
| ------------ | -------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `image/png`  | `.png`                     | 字节 `0..7` 精确等于 `89 50 4E 47 0D 0A 1A 0A`                                                                               |
| `image/jpeg` | `.jpg`, `.jpeg`            | 字节 `0..2` 精确等于 `FF D8 FF`（且总长 ≥ 4）                                                                                |
| `image/webp` | `.webp`                    | 字节 `0..3` 为 `RIFF`（`52 49 46 46`）且 `8..11` 为 `WEBP`（`57 45 42 50`）                                                  |
| `image/avif` | `.avif`                    | ISOBMFF `ftyp` 盒（字节 `4..7` 为 `66 74 79 70`），`major_brand` 或 `compatible_brands` 含 `avif`，且明确排除动画序列 `avis` |

- **明确禁止 `image/svg+xml`**：SVG 为 XML 文档，可携带
  `<script>`、事件属性、`foreignObject`
  与外部引用，违背「纯数据零自定义代码执行与免复杂净化器」的核心安全边界。
- **明确禁止
  `image/gif`、HTML、JS、PDF、ICO、BMP、未知二进制**：GIF 常含动画，高密度卡片网格中易造成干扰且非现代静态缩略图首选；其余格式一律拒绝。
- **扩展名与魔数双一致校验**：同时根据路径扩展名推断预期 MIME 并检测文件头魔数，两者必须**同时命中白名单且完全一致**，彻底阻断伪装后缀（如
  `cover.png` 内藏 HTML/SVG/JS 多态载荷）。

#### 3.2 路径安全与隐藏控制文件约束

`validateBundleThumbnailPath(path, manifest)` 顺序执行以下强制规则：

1. **调用既有
   `safePath(path)`**（`packages/bundle/src/parsing.ts:37-55`）：拒绝空路径、超
   1024 字符、绝对路径（首尾
   `/`）、空段、`.`、`..`、`\`、`:`、`%`、`?`、`#`、C0/DEL 控制字符及孤立 UTF-16 代理项。
2. **禁止任何隐藏点路径段**：路径按 `/` 切分后的任一段不得以 `.` 开头（即拒绝
   `.bundle.yaml`、`.bundle-type.yaml`、`.bundle-preview.yaml`、`.bundle-ignore`、`.env`、`assets/.secret.png`
   等全部隐藏/控制文件）。
3. **禁止与类型文件及预览元数据文件冲突**：路径（大小写折叠后）不得等于
   `manifest.type` 或 `manifest.preview`（若有），也不得与它们形成父子目录重叠。
4. **允许复用图片类
   `manifest.entry`**：若某个 Artifact 本身就是一张符合白名单且 ≤512 KiB
   的静态图片（例如 `entry: diagram.png`、`contentType: image/png`），允许
   `thumbnail.path` 直接指向
   `diagram.png`，避免在 Bundle 内重复存储两份相同图片字节。

#### 3.3 体积上限（纳入 `BundleLimits`）

| 限制项                          | `BundleLimits` 字段名   | 默认值                               | 允许自定义上限 | 理由                                                                    |
| ------------------------------- | ----------------------- | ------------------------------------ | -------------- | ----------------------------------------------------------------------- |
| `.bundle-preview.yaml` 最大字节 | `previewManifestBytes`  | **16 KiB**（`16_384`）               | ≤ 64 KiB       | 卡片文本元数据极轻，16 KiB 绰绰有余并可防 YAML 炸弹                     |
| 静态缩略图最大字节              | `previewThumbnailBytes` | **512 KiB**（`524_288`）             | ≤ 2 MiB        | 1200×630 WebP/AVIF/JPEG 缩略图通常 30–180 KiB；512 KiB 可防百卡同屏 OOM |
| 静态缩略图最小字节              | 固定下限                | **1 字节**（实际需满足魔数最小头长） | 固定           | 拒绝 0 字节空文件                                                       |

---

### 问题 4：免子进程批量提取与缩略图安全交付链路

#### 4.1 `@ipab/bundle` 零子进程读取 API

现有
`openBundle(..., { shallow: true })`（`packages/bundle/src/bundle.ts:327-355`）仍会读取并按 JSON
Schema 校验 `manifest.entry`（最高可达 8
MiB）。为满足高密度列表单屏数十～上百张卡片的性能目标，新增两条轻量只读导出（不读取
`manifest.entry`，除非 `thumbnail.path === manifest.entry`）：

1. **`readBundleCardPreview(rootCid, options)`**：
   - 验证根 CID 为 UnixFS 目录，读取 `.bundle.yaml`（`parseBundleManifest`）与
     `manifest.type`（`parseBundleType` + `encodeSchema` 得真实 `schemaCid` /
     `contentType`）；
   - 检查 `manifest.preview`：
     - 未声明：直接返回
       `source: "manifest-fallback"`（**仅 3 次浅层块读取，零额外目录探测，完全跳过
       `entry`**）；
     - 已声明：读取并解析 `manifest.preview` 指向的 YAML 文件（≤16 KiB）；若声明
       `thumbnail`，有界读取缩略图字节（≤`previewThumbnailBytes`）并校验路径、尺寸、扩展名与魔数；
   - 支持 `mode: "graceful" | "strict"`（默认 `"graceful"`
     用于运行期渲染，`"strict"` 用于构建期/校验期）。
2. **`readBundleCardPreviews(rootCids, options)`**：
   - 批量提取接口，内置 **CID 去重**、**有界并发**（默认
     `concurrency: 8`）、保持输入顺序及单条目错误隔离（单条缺块/损坏不影响同批其余卡片）。
3. **`readBundleThumbnail(rootCid, options)`**：
   - 按 `rootCid` 读取 `.bundle.yaml` → `manifest.preview`
     → 严格校验所声明的静态缩略图，返回
     `{ bytes: Uint8Array, mimeType: SafeThumbnailMimeType, path: string, alt: string, width: number | null, height: number | null }`
     或在未声明/无缩略图/校验失败时抛出结构化 `ContentBundleError`（供 Daemon
     HTTP 端点 fail-closed 映射状态码）。

#### 4.2 Daemon 专用只读缩略图交付端点（不复用运行态 `/ui/r/`）

调研确认：`apps/cli/src/daemon-static-assets.ts` 的 `/ui/r/<cid>/<path>` 依赖
`registry.hasActiveAssetBundleCid(cid)`，仅对**已启动的 App
Session 资产包**开放。高密度卡片场景不能为每张卡片假造 App
Session。因此新增独立的只读缩略图交付模块
**`apps/cli/src/daemon-preview-assets.ts`**（挂载于 `daemon.ts`）：

- **路由**：`GET | HEAD | OPTIONS /ui/preview/thumbnail/<bundleCid>`
  - URL **不含任何文件路径段**，彻底消除 HTTP 层的路径穿越与任意文件读取面；
  - 将 `<bundleCid>` 规范化为 CIDv1，未通过 CID 语法校验返回 `400`。
- **安全门禁**：
  1. **Loopback `Host` 强校验**：复用
     `allowedLoopbackHost`（`daemon-static-assets.ts:119-132`），拒绝非本机绑定端口的 Host 头（防 DNS
     Rebinding），失败返回 `403`；
  2. **作用域绑定 CID 授权白名单（`PreviewThumbnailRegistry`）**：防止本机无关进程任意枚举本地 IPFS 存储中未访问过的 CID。当受权查询（`console_fs_ls`/`console_fs_stat`/`console_fs_search`、`fs_stat`/`fs_get`、`POST /v1/bundles/card-previews`）返回包含有效缩略图的
     `bundleCid` 时，将该 `bundleCid`
     注册到当前活跃会话（或 Daemon 短期预览授权 LRU 表，默认上限 2,048 条，随宿主 Session 关闭回收）；未授权 CID 返回
     `403`；
  3. **只读内容校验**：调用 `readBundleThumbnail(canonicalCid, ...)`
     进行魔数、MIME 白名单与 512 KiB 上限验证，返回 `200`（带
     `Content-Type`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=31536000, immutable`、`ETag`、`Cross-Origin-Resource-Policy: cross-origin`、`Access-Control-Allow-Origin: *`）；详见
     [Supplemental.md](./Supplemental.md) 补充问题 9。
- **既有 App 静态资产 CSP 同步放行**：
  - 调研发现 `apps/cli/src/daemon-static-assets.ts:123` 当前为
    `img-src data: blob: ${scopedSource};`（其中 `scopedSource` 为
    `${origin}/ui/r/${safeCid}/`）。
  - 需在 `buildStaticAssetCsp` 中将 `img-src` 精准扩展为：
    `img-src data: blob: ${scopedSource} ${origin}/ui/preview/thumbnail/;`
  - **仅放行 `img-src`**，绝不放宽
    `script-src`、`style-src`、`connect-src`、`frame-src` 或 `object-src`。

#### 4.3 Daemon 元数据查询与批量接口扩展

1. **System Console 零额外往返内联**（`apps/cli/src/system-console-fs.ts`）：
   - `ConsoleFsEntry` 新增可选字段 `cardPreview: ConsoleCardPreview | null`：
     ```ts
     export interface ConsoleCardPreviewThumbnail {
       readonly mimeType: SafeThumbnailMimeType;
       readonly bytes: number;
       readonly alt: string;
       readonly width: number | null;
       readonly height: number | null;
       readonly url: string; // e.g. "http://127.0.0.1:<port>/ui/preview/thumbnail/<bundleCid>"
     }

     export interface ConsoleCardPreview {
       readonly title: string;
       readonly description: string;
       readonly layout: "compact" | "large";
       readonly thumbnail: ConsoleCardPreviewThumbnail | null;
       readonly source: "preview-file" | "manifest-fallback";
       readonly degradedReason: string | null;
     }
     ```
   - `inspectConsoleFsEntry` 对目录型 Bundle 改用 `readBundleCardPreview`（跳过
     `entry` 解析）提取 `title`、`description`、`schemaCid` 与
     `cardPreview`；当存在有效 `thumbnail` 时同步向 `PreviewThumbnailRegistry`
     注册该 `bundleCid` 并拼接 `url`。
   - `console_fs_ls`、`console_fs_stat` 与 `console_fs_search` 均自动携带
     `cardPreview`，无需前端为每个卡片单独再发 N 次 stat 请求。
2. **通用 Daemon HTTP &
   MCP 只读接口**（`apps/cli/src/daemon.ts`、`daemon-api.ts`、`daemon-mcp.ts`）：
   - 新增受 bearer token + loopback Origin 保护的批量只读端点
     `POST /v1/bundles/card-previews`，请求体
     `{ targets: string[], swarm?: string }`（单次最多 100 条），返回
     `{ items: Array<BundleCardPreviewResult> }`，供通用容器 App / CLI /
     SDK 零子进程批量获取卡片元数据与缩略图 URL。
   - 既有 MCP `fs_stat` 与 `fs_get`（查看 Bundle 清单模式）在返回对象中补充可选
     `cardPreview` 字段，保持既有字段完全兼容。

---

### 问题 5：存量回退与异常安全降级语义

| 场景                                                                                          | 构建期 / `openBundle` 严格校验 / `OpenSession.save` | 运行期只读提取 `readBundleCardPreview`（`graceful`）                                                                           | HTTP 端点 `GET /ui/preview/thumbnail/<cid>` |
| --------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| 存量 Bundle 未在 `.bundle.yaml` 声明 `preview`                                                | **通过**（100% 兼容）                               | 回退 `.bundle.yaml`：`source: "manifest-fallback"`, `thumbnail: null`, `layout: "compact"`, `degradedReason: null`             | `404`（无缩略图，`no-store`）               |
| `manifest.preview` 指向的文件不存在                                                           | **拒绝**（`REFERENCE_INVALID`）                     | 回退 `.bundle.yaml`：`source: "manifest-fallback"`, `thumbnail: null`, `degradedReason: "PREVIEW_MANIFEST_MISSING"`            | `404`                                       |
| 预览 YAML 语法错误 / 未知键 / 非法类型 / 仅填 `width` 缺 `height`                             | **拒绝**（`MANIFEST_INVALID`）                      | 回退 `.bundle.yaml`：`source: "manifest-fallback"`, `thumbnail: null`, `degradedReason: "PREVIEW_MANIFEST_INVALID"`            | `404`                                       |
| 预览 YAML 超过 16 KiB                                                                         | **拒绝**（`LIMIT_EXCEEDED`）                        | 回退 `.bundle.yaml`：`degradedReason: "PREVIEW_MANIFEST_TOO_LARGE"`                                                            | `413`                                       |
| `thumbnail.path` 含 `..` / 绝对路径 / 隐藏点文件 / 冲突 `manifest.type` 或 `manifest.preview` | **拒绝**（`PATH_INVALID`）                          | 保留有效 `title`/`description`，丢弃缩略图：`thumbnail: null`, `layout: "compact"`, `degradedReason: "THUMBNAIL_PATH_INVALID"` | `404`                                       |
| `thumbnail.path` 目标文件不存在                                                               | **拒绝**（`REFERENCE_INVALID`）                     | 保留文本，`thumbnail: null`, `degradedReason: "THUMBNAIL_MISSING"`                                                             | `404`                                       |
| 缩略图后缀非白名单（如 `.svg` / `.html` / `.gif`）                                            | **拒绝**（`CONTENT_INVALID`）                       | 保留文本，`thumbnail: null`, `degradedReason: "THUMBNAIL_MIME_UNSUPPORTED"`                                                    | `415`                                       |
| 缩略图魔数与后缀不符或含脚本伪装（如 `.png` 实为 HTML/SVG）                                   | **拒绝**（`CONTENT_INVALID`）                       | 保留文本，`thumbnail: null`, `degradedReason: "THUMBNAIL_MAGIC_MISMATCH"`                                                      | `415`                                       |
| 缩略图 0 字节或超过 512 KiB                                                                   | **拒绝**（`CONTENT_INVALID` / `LIMIT_EXCEEDED`）    | 保留文本，`thumbnail: null`, `degradedReason: "THUMBNAIL_EMPTY"` / `"THUMBNAIL_TOO_LARGE"`                                     | `413` / `404`                               |
| 离线缺少 `manifest.preview` 或缩略图块（但 `.bundle.yaml` 可读）                              | **拒绝**（`CONTENT_UNAVAILABLE`）                   | 保留可用文本，`thumbnail: null`, `degradedReason: "PREVIEW_UNAVAILABLE"` / `"THUMBNAIL_UNAVAILABLE"`                           | `503`（`no-store`）                         |

> 关键点：在 `openBundle` 默认路径下如何校验 `manifest.preview`？
>
> - **完整校验（`openBundle` 非 shallow 模式与
>   `validateContentBundle`、`encodeBundleCar`、`deriveBundle`）**：当
>   `.bundle.yaml` 声明了 `preview`
>   时，必须存在对应文件并自动执行严格预览与缩略图校验，挂载
>   `bundle.preview: BundlePreviewMetadata | null`；未声明 `preview` 时为
>   `null`，对存量 Bundle 零影响。
> - **`shallow: true` 模式**：`openBundle` 保持轻量不强制读取缩略图大块，由专用
>   `readBundleCardPreview` 承担卡片预览读取与优雅降级。

---

### 问题 6：消费端批量渲染与并行 Idea `20261214012076fc` 的交互衔接

#### 6.1 首个消费端：System Console 文件浏览器卡片视图

在 `bundles/system-console/src/shared/` 落地真实消费端闭环：

1. **新增纯声明式组件 `ArtifactCard.tsx`**：
   - 仅接收纯数据 `ConsoleFsEntry`（含可选 `cardPreview`）与交互回调，**零
     `<iframe>`、零 `dangerouslySetInnerHTML`、零自定义脚本执行**；
   - 支持两种版式：
     - `large`：顶部固定 16:9（或依据声明 `width / height`
       限幅计算）缩略图容器 + 下方标题、最多 2 行截断描述与类型/CID 徽章；
     - `compact`：左侧小缩略图或 `EntryKindIcon`
       占位 + 右侧标题、单行描述与类型徽章；
   - 缩略图使用原生
     `<img src={url} alt={alt || title} width={width ?? undefined} height={height ?? undefined} loading="lazy" decoding="async" />`（**`url`
     必须取自接口显式下发的 `cardPreview.thumbnail.url`，严禁组件内部自行拼接
     `/ui/preview/thumbnail/` 路径**），内置
     `onError` 状态切换为类型图标兜底（绝不展示破碎图片图标）。
2. **扩展 `FileExplorerView.tsx`**：
   - 在顶部工具栏增加视图切换控件：**列表（`list`） / 卡片（`cards`）**（保持既有列表视图全部测试与交互零回归）；
   - 卡片网格视图使用自适应 CSS
     Grid（`grid-template-columns: repeat(auto-fill, minmax(240px, 1fr))`）高密度渲染当前目录全部条目（Bundle 渲染为声明式
     `<ArtifactCard>`，目录/文件渲染为轻量统一条目卡）；
   - 单击卡片：仅选中条目并更新右侧 `FileInspector`（**不启动任何 App
     Session**）；
   - 双击卡片（或聚焦按 `Enter`）：
     - 目录条目：进入子目录；
     - Bundle 条目：优先触发 `onOpenEmbeddedBundle(entry)`（若宿主已挂载
       `20261214012076fc`）；未提供回调时回退为选中并在 `FileInspector`
       中聚焦（或按既有行为进入内部目录）。
3. **增强 `FileInspector.tsx`**：
   - 当选中的 `kind === "bundle"` 存在有效 `cardPreview.thumbnail`
     时，在详情顶部展示静态预览图（同样纯 `<img>` + `onError` 回退）；若存在
     `degradedReason`，仅在折叠元信息区以温和提示展示降级原因，不影响正常浏览。

#### 6.2 与并行 Idea `20261214012076fc`（`embedded-app-session`）的精确解耦边界

与 `.silvermoon/i/20261214012076fc/technical-spec/Spec.md` 第 7.4 节完全对齐：

```ts
export interface FileExplorerViewProps {
  // ...既有 props 保持不变
  readonly onOpenEmbeddedBundle?: (entry: ConsoleFsEntry) => void;
}
```

- **职责正交**：本 Idea（`2026121401209187`）负责高密度列表/网格中的声明式卡片数据契约、安全缩略图交付与
  `<ArtifactCard>` 渲染；`20261214012076fc` 负责 `onOpenEmbeddedBundle`
  被触发后的 Attach-or-Spawn 会话管理与 `<EmbeddedSessionFrame>` 挂载。
- **独立可合并、独立可验证**：`onOpenEmbeddedBundle`
  为可选 prop，两套 Idea 无论谁先合并至 `main`
  均可独立通过全部测试与验收标准；两者都合并后仅需在 `ConsoleApp`
  传入该回调即可形成「默认百卡轻渲染 → 双击展开完整交互 App」的完整体验。

---

### 问题 7：构建期与运行期产出约定（Builder & Open SDK）

#### 7.1 `@ipab/bundle-builder` 与 CLI `ipab bundle build`

1. **`@ipab/bundle-builder` 辅助 API**：
   - 导出
     `encodePreviewManifest(preview: BundlePreviewMetadata): Uint8Array`：先用
     `@ipab/bundle` 的 `normalizeBundlePreview`
     严格校验结构与路径，再序列化为规范
     UTF-8 YAML（单文档、LF 结尾），供编程式构建直接写入 `memoryTree` /
     `fileTree`。
   - 导出
     `withBundleCardPreview(tree: ReadonlyFileTree, input: { readonly previewPath: string; readonly preview: BundlePreviewMetadata; readonly thumbnailBytes?: Uint8Array }): ReadonlyFileTree`：不可变包装辅助函数，要求调用方**显式指定
     `previewPath`**（不做隐式默认路径回退；示例与文档可采用
     `.bundle-preview.yaml`
     命名惯例），向输入树写入预览文件及可选缩略图字节，并同步更新 `.bundle.yaml`
     中的 `preview: <previewPath>` 引用字段（完整保留既有
     `title`/`description`/`entry`/`type`）。
   - `encodeBundleCar` 内部调用 `openBundle`（非 shallow 模式），自动对
     `manifest.preview`
     与所引用缩略图执行严格校验；违规（路径穿越、文件缺失、SVG、魔数伪装、超 512
     KiB 等）直接中止打包并抛出 `ContentBundleError`。
2. **CLI `apps/cli/src/authoring.ts`（`selectedTree` 与 `buildBundle`）**：
   - 解析 `.bundle.yaml` 后，若声明了 `manifest.preview`：
     - 解析其引用的 `thumbnail.path`（若存在），在 `selectedTree` 中禁止
       `.bundle-ignore` 误排除 `manifest.preview` 或 `thumbnail.path`（与
       `.bundle.yaml`、`manifest.entry`、`manifest.type` 保护策略完全一致）；
     - 在 `buildBundle` 中禁止 `--output` 覆盖 `manifest.preview` 或
       `thumbnail.path`（即使指定 `--replace`）。

#### 7.2 `@ipab/open-sdk`（`OpenSession.save` 与 `deriveBundle`）

1. **新增导出 `createCardPreviewPatch`**：
   ```ts
   export interface CardPreviewPatchInput {
     readonly previewPath: string; // 必填显式路径（例如 ctx.bundle.manifest.preview），禁止隐式默认文件名
     readonly preview: BundlePreviewMetadata;
     readonly thumbnailBytes?: Uint8Array;
   }

   export function createCardPreviewPatch(
     input: CardPreviewPatchInput,
   ): OpenFilePatch;
   ```
   - 要求显式传入 `previewPath`（杜绝当原 Bundle 声明自定义 `manifest.preview`
     如
     `meta/card.yaml` 时因漏传路径而静默写出孤立文件造成脱节），校验
     `previewPath`
     与 `preview`（若传 `thumbnailBytes` 同时校验存在
     `preview.thumbnail.path`、字节非空且魔数/后缀匹配允许的静态图片 MIME 白名单与 512
     KiB 上限），返回
     `{ [previewPath]: yamlBytes, ...(thumbnailBytes ? { [preview.thumbnail.path]: thumbnailBytes } : {}) }`。
2. **`OpenSession.save` 与 `deriveBundle` 双场景兼容闭环**：
   - 核查 `packages/open-sdk/src/session.ts:440-491` 与
     `apps/cli/src/space.ts:150-216`：
     - **继续严格禁止 Codec 直接写 `.bundle.yaml` 与
       `manifest.type`**，彻底杜绝 Codec 意外篡改 `entry`/`type` 或破坏 TID；
     - **场景 A（原 Bundle 已在 `.bundle.yaml` 声明
       `preview`）**：Codec 显式传入
       `previewPath: ctx.bundle.manifest.preview` 调用
       `createCardPreviewPatch`，直接覆盖更新预览文件与缩略图，零 `.bundle.yaml`
       变更；
     - **场景 B（存量 Bundle 原无 `preview` 字段、App 保存时首次附带预览）**：在
       `OpenSession` / `OpenStorage.save` / `deriveBundle` 扩展可选受控参数
       `previewPath?: string`（同时允许 `BundleCodec.save` 返回 `OpenFilePatch`
       或
       `{ files: OpenFilePatch; previewPath: string }`，其中首次声明必须显式给出
       `previewPath` 且 `files` 包含该路径），由 Host 侧 `deriveBundle`
       在保留原始
       `title`/`description`/`entry`/`type` 不变的前提下安全写入
       `manifest.preview = previewPath` 并与 `files` 原子提交；
     - 派生结束后 `deriveBundle` 自动执行 `openBundle` 完整校验并验证
       `schemaKey`（TID）不变，保障 App 保存产出的一切预览元数据与缩略图均满足安全边界。

---

## 实现文件改动清单（供 `implementation` 阶段对齐）

| 模块 / 文件                                                                                                           | 改动摘要                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/bundle/src/types.ts`                                                                                        | `BundleManifest` 新增可选 `preview?: string`；新增 `BundleCardLayout`、`SafeThumbnailMimeType`、`BundlePreviewThumbnail`、`BundlePreviewMetadata`、`ResolvedBundleThumbnail`、`BundleCardPreview`、`CardPreviewDegradedReason`；`BundleLimits` 新增 `previewManifestBytes`（16 KiB）与 `previewThumbnailBytes`（512 KiB）；`ContentBundle` 新增 `preview: BundlePreviewMetadata | null` |
| `packages/bundle/src/preview.ts`（新增）                                                                              | 实现 `ALLOWED_THUMBNAIL_MIME_TYPES`、`validateBundleThumbnailPath`、`detectSafeThumbnailMime`、`parseBundlePreview`、`normalizeBundlePreview`、`readBundleCardPreview`、`readBundleCardPreviews`、`readBundleThumbnail`（严格只按 `manifest.preview` 显式读取，不导出隐式默认路径）                                                                                             |
| `packages/bundle/src/parsing.ts`、`bundle.ts`、`index.ts`                                                             | `normalizeBundleManifest` 支持可选 `preview` 字段并纳入控制路径（仅硬编码 `.bundle.yaml`、`.bundle-ignore`）与 `entry`/`type` 互斥冲突检查；`openBundle` 非 shallow 模式严格校验 `manifest.preview` 指向文件及缩略图；更新导出                                                                                                                                                  |
| `packages/bundle-builder/src/preview.ts`（新增）与 `index.ts`                                                         | 导出 `encodePreviewManifest` 与 `withBundleCardPreview`（要求显式 `previewPath` 并同步更新 `.bundle.yaml` 的 `preview` 引用）                                                                                                                                                                                                                                                   |
| `packages/open-sdk/src/preview.ts`（新增）、`declarations.ts`、`session.ts`、`host.ts`、`index.ts`                    | 导出 `createCardPreviewPatch`（显式 `previewPath`）；支持场景 A（更新已有 `manifest.preview`）与场景 B（Host 受控写入显式 `manifest.preview` 而不放开 Codec 任意改 `.bundle.yaml`）                                                                                                                                                                                             |
| `apps/cli/src/space.ts`、`authoring.ts`                                                                               | `deriveBundle` 支持受控 `previewPath` 写入 `.bundle.yaml`；`selectedTree` / `buildBundle` 保护 `manifest.preview` 及引用的 `thumbnail.path` 不被 `.bundle-ignore` 误过滤或被 `--output` 覆盖                                                                                                                                                                                    |
| `apps/cli/src/daemon-preview-assets.ts`（新增）                                                                       | 实现 `PreviewThumbnailRegistry`（会话/LRU 作用域授权）与 `GET\|HEAD\|OPTIONS /ui/preview/thumbnail/<bundleCid>` 安全缩略图端点                                                                                                                                                                                                                                                  |
| `apps/cli/src/daemon-static-assets.ts`                                                                                | `buildStaticAssetCsp` 的 `img-src` 精准放行 `${origin}/ui/preview/thumbnail/`                                                                                                                                                                                                                                                                                                   |
| `apps/cli/src/daemon.ts`、`daemon-api.ts`、`daemon-mcp.ts`                                                            | 挂载 `/ui/preview/thumbnail/<bundleCid>`、新增 `POST /v1/bundles/card-previews` 批量接口、在 `fs_stat`/`fs_get` 附带可选 `cardPreview`                                                                                                                                                                                                                                          |
| `apps/cli/src/system-console-fs.ts`                                                                                   | 基于 `.bundle.yaml` 动态隐藏 `{".bundle.yaml", manifest.type, manifest.preview}`（不硬编码 `.bundle-preview.yaml`）；`inspectConsoleFsEntry` 用 `readBundleCardPreview` 提取并缓存 `cardPreview` 且注册授权缩略图 CID                                                                                                                                                           |
| `bundles/system-console/src/shared/model.ts`、`ArtifactCard.tsx`（新增）、`FileExplorerView.tsx`、`FileInspector.tsx` | 扩展 `ConsoleFsEntry.cardPreview`，实现纯声明式 `<ArtifactCard>`（只消费显式 `thumbnail.url`）、列表/卡片网格切换、双击触发 `onOpenEmbeddedBundle` 回调及 Inspector 缩略图展示                                                                                                                                                                                                  |
| `wiki/artifact-bundle.md`                                                                                             | 更新 `.bundle.yaml` 可选 `preview` 字段说明，文档化声明式卡片预览文件规范、显式引用原则、安全边界与 TID 不变量                                                                                                                                                                                                                                                                  |

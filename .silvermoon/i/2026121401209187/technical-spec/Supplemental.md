# 补充设计：Artifact Bundle 声明式卡片预览元数据（Card Preview Metadata）

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 本文件记录 [research-scope/Spec.md](../research-scope/Spec.md)
> 中标记为
> `[ ]`（Agent 补充调研）的 5 项问题（Q8–Q12）的调研结果与工程约束，与核心设计
> [Spec.md](./Spec.md) 配套。

## 其他补充问题（调研结果）

### 补充问题 8：浅层 UnixFS 读取与高密度批量性能预算

#### 8.1 调研事实

- 核查
  `apps/cli/src/system-console-fs.ts:49-141`：此前列表渲染对每个目录型 Bundle 调用
  `openBundle(canonical, { resolveCid, shallow: true })`，而 `openBundle` 的
  `shallow: true`
  路径（`packages/bundle/src/bundle.ts:327-355`）仍会读取并按 JSON Schema 校验
  `manifest.entry`（最高可达 8
  MiB），在单屏百卡列表中引入无谓的 I/O 与 CPU 开销。
- 核查 `docs/swarm-inspection-cache.md` 与
  `apps/cli/src/swarm.ts`：仓内此前并无针对
  Bundle 元数据解析结果的通用缓存层（`swarm-inspection-cache`
  仅缓存 Swarm 成员与连接态）。

#### 8.2 设计结论

1. **最小块读取路径（`readBundleCardPreview`）**：
   - 存量无 `manifest.preview` 的 Bundle：仅读 **3 个块**（UnixFS 根目录块 +
     `.bundle.yaml` + `manifest.type`），彻底跳过 `manifest.entry`
     读取、Schema 校验及预览文件探测；
   - 已在 `.bundle.yaml` 声明 `preview` 且带缩略图的 Bundle：仅读
     **4 个元数据/首块**（+ `manifest.preview`
     指向文件 + 有界读取缩略图文件验证体积与魔数），单图上限 512 KiB。
2. **批量并发与 CID 去重**：
   - `readBundleCardPreviews(rootCids, { concurrency = 8 })`
     对同一批次内的重复 canonical CID
     自动去重合并为单次读取，并将并发度限定在 `8`（上限 `32`），避免单次 `ls`
     瞬间打满本地
     SQLite/磁盘或网络块解析器。
3. **不可变 CID 内存 LRU 缓存（Daemon 层）**：
   - 在 `apps/cli` 维护轻量的进程内 `BundleCardPreviewCache`（LRU 上限
     **512 条**，仅缓存纯文本元数据与缩略图校验摘要，**不缓存缩略图二进制字节**，单条内存占用 <
     2 KiB，总内存 < 1 MiB）。
   - **零过期失效复杂度**：Artifact Bundle 根 CID 为不可变内容寻址，同一
     `rootCid` 的卡片元数据永久不变，无需 TTL 失效逻辑。
   - **仅缓存确定性结果**：仅当完整读取并确定结果（`degradedReason` 非
     `PREVIEW_UNAVAILABLE` /
     `THUMBNAIL_UNAVAILABLE`）时写入缓存；离线缺块或瞬时 I/O 错误绝不缓存，确保网络恢复或块同步后立即可见。

---

### 补充问题 9：缩略图 HTTP 响应头、不可变缓存与作用域隔离

#### 9.1 安全响应头矩阵

`GET | HEAD /ui/preview/thumbnail/<bundleCid>`（`apps/cli/src/daemon-preview-assets.ts`）必须返回以下固定安全头：

| 响应头                         | `200 OK` 值                               | 错误响应（`400/403/404/413/415/503`） | 作用                                                                                               |
| ------------------------------ | ----------------------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `Content-Type`                 | 校验后的精确白名单 MIME（`image/png` 等） | `application/json; charset=utf-8`     | 杜绝错误 MIME 与 `image/svg+xml`                                                                   |
| `X-Content-Type-Options`       | `nosniff`                                 | `nosniff`                             | 禁止浏览器内容嗅探执行脚本                                                                         |
| `Content-Security-Policy`      | `default-src 'none'; sandbox`             | `default-src 'none'`                  | 即使被直接在新标签页打开，也处于无脚本隔离沙箱                                                     |
| `Cache-Control`                | `private, max-age=31536000, immutable`    | `no-store`                            | 利用 CID 不可变性实现浏览器零重复拉取；错误永不缓存                                                |
| `ETag`                         | `"<canonicalBundleCid>"`                  | 省略                                  | 配合条件请求（`If-None-Match` → `304`）                                                            |
| `Referrer-Policy`              | `no-referrer`                             | `no-referrer`                         | 不泄漏宿主页面 URL                                                                                 |
| `Cross-Origin-Resource-Policy` | `cross-origin`                            | `same-origin`                         | 允许运行在 `sandbox="allow-scripts allow-forms"`（`null` origin）内的 App iframe 通过 `<img>` 加载 |
| `Access-Control-Allow-Origin`  | `*`                                       | 省略                                  | 与 `/ui/r/` 保持一致，避免跨沙箱源加载受阻                                                         |

#### 9.2 作用域绑定授权表（`PreviewThumbnailRegistry`）

- 维护 `Map<scopeId, Set<canonicalBundleCid>>`（`scopeId` 对应活跃 Session
  ID 或短期 Daemon API
  读取作用域），加上每作用域 **2,048 条** 的 FIFO/LRU 上限：
  - 当 System Console 会话调用
    `console_fs_ls`/`console_fs_stat`/`console_fs_search`
    返回含有效缩略图的 Bundle 时，将其 `bundleCid` 注册至当前 Console 会话的
    `scopeId`；
  - 当该会话关闭/终止时，清除对应 `scopeId`
    的授权集合（其他仍持有该 CID 的活跃会话不受影响）；
  - 通用 `POST /v1/bundles/card-previews`
    调用注册至一个有界全局临时 LRU 池（上限 2,048 条，Daemon 退出即清空）；
  - 这样既无需把 bearer token 拼进 `<img src>`
    URL（避免通过浏览器历史/DevTools 泄漏），又阻止了未授权进程按猜测 CID 探测本地 IPFS 存储。

#### 9.3 既有静态资产 CSP 精准扩展

- `apps/cli/src/daemon-static-assets.ts:123` 当前为：
  `img-src data: blob: ${scopedSource};`
- 调整为：
  `img-src data: blob: ${scopedSource} ${previewThumbnailSource};`
  （其中 `previewThumbnailSource = ${origin}/ui/preview/thumbnail/`，仅当
  `hasValidPort && safeCid !== null` 时生效，否则保持 `'none'`）。
- 仅修改 `img-src`，对 `script-src`、`style-src`、`frame-src`、`connect-src`
  等零放宽。

---

### 补充问题 10：未适配 App 在 `OpenSession.save` 下的预览保留与更新边界

#### 10.1 调研事实

- `packages/open-sdk/src/session.ts:440-491` 中 `deriveCurrentBundle`
  仅拒绝补丁修改 `.bundle.yaml`
  与 `bundle.manifest.type`，未限制 `.bundle-preview.yaml` 或缩略图文件。
- `apps/cli/src/space.ts:150-216` 中 `deriveBundle` 会自动保留原 Bundle 中未被
  `OpenFilePatch`
  覆盖的所有文件，然后调用 `openBundle` 重新校验派生结果并确认
  `schemaKey`（TID）不变。

#### 10.2 工程约定与边界

1. **未感知预览元数据的存量 App**：
   - 其 `BundleCodec.save()` 仅输出入口文件（如 `note.json`）补丁；
   - `deriveBundle` 自动保留既有 `.bundle.yaml`（含 `preview`
     字段）、`manifest.preview`
     文件与静态缩略图，不会破坏保存流程或误删原有封面。
2. **支持预览的 App**：
   - 当原 Bundle 已有 `manifest.preview` 时，显式传入
     `previewPath: bundle.manifest.preview` 调用
     `createCardPreviewPatch({ previewPath: bundle.manifest.preview, preview, thumbnailBytes })`
     生成标准补丁随入口文件一并返回；
   - 当原 Bundle 尚无 `manifest.preview` 字段、App 希望首次新增预览时，通过
     `OpenSavePatch` **显式**指定 `previewPath`（并在 `files`
     中包含该路径），由 Host 侧 `deriveBundle` 在完整保留原有
     `title`/`description`/`entry`/`type` 的前提下安全写入
     `manifest.preview`（仍严禁 Codec 直接修改
     `.bundle.yaml`，也不依赖任何隐式默认文件名）；
   - **作者层路径稳定建议**：由于当前 `OpenFilePatch`
     为覆盖写入语义（不支持文件删除），若原预览已声明了
     `thumbnail.path`，建议 App 复用已声明的显式 `thumbnail.path`
     原地覆盖更新，避免在 Bundle 内残留孤儿历史图片文件。
3. **保存期强守卫**：
   - 若 App 产出的 `.bundle-preview.yaml` 或缩略图违规（如误写 `.svg`、超过 512
     KiB、路径越界），`createCardPreviewPatch` 在客户端前置报错，同时
     `deriveBundle` 在服务端通过 `openBundle`
     再次 fail-closed 拒绝，防止损坏快照进入 Checkpoint。

---

### 补充问题 11：跨宿主（Daemon Web UI vs 外部 MCP Host）缩略图交付适配

1. **Daemon 本地浏览器 Web UI 与非受限 MCP Apps Host（主路径）**：
   - 直接通过
     `<img src="http://127.0.0.1:<port>/ui/preview/thumbnail/<bundleCid>" loading="lazy" decoding="async" />`
     加载，享受浏览器 HTTP `immutable` 强缓存与零 JSON 体积膨胀。
2. **拦截 `127.0.0.1` 子资源的受限外部 MCP Apps Host（优雅回退路径）**：
   - 遵循不按 `hostInfo.name` 猜测宿主、基于运行时事件降级的原则：当
     `<ArtifactCard>` 中
     `<img>` 触发 `onError` 时，自动切换为静态类型图标 + `title` + `description`
     紧凑卡片展示，不显示破图图标，不阻塞列表交互。
   - **禁止批量内联 Base64**：`console_fs_ls` / `POST /v1/bundles/card-previews`
     绝不在列表响应中批量内联 base64 图片字节，避免单屏 100 张卡片导致 JSON-RPC 载荷暴涨至数十 MB。若后续需要在受限外部 MCP
     Host 的**单条详情面板（`FileInspector`）**
     中额外显示缩略图，可作为按需单条工具扩展，不影响首期高密度卡片列表架构。

---

### 补充问题 12：仓内内置 Bundle 与测试样本覆盖范围

1. **不破坏既有固定 CID 的内置样本**：
   - 保持 `bundles/open-note/content` 与 `bundles/open-note/content-v2`
     原有文件与 CID 不变，避免破坏既有回归测试中对内置示例 CID 的断言，同时自然保留它们作为「存量无
     `.bundle-preview.yaml` 回退样本」。
2. **新增最小确定性测试样本（Fixture）**：
   - 在 `@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/open-sdk`、`apps/cli` 与
     `bundles/system-console`
     测试套件中构造纯内存/临时目录的确定性测试夹具（含真实最小合法 1×1
     PNG、JPEG、WebP、AVIF 字节序列），系统覆盖：
     - **正例**：PNG/JPEG/WebP/AVIF 缩略图 + 完整
       `title`/`description`/`layout`/`alt`/`width`/`height`；省略部分可选字段的回退；`thumbnail.path`
       复用合法图片类 `manifest.entry`；单批次 60+ 卡片零子进程并发提取与渲染。
     - **存量兼容**：无 `.bundle-preview.yaml`
       的存量 Bundle 校验与 TID 与改动前 100% 字节一致。
     - **安全反例**：`..` 路径穿越、绝对路径 `/etc/passwd`、隐藏控制路径
       `.bundle.yaml` / `.bundle-preview.yaml` /
       `assets/.hidden.png`、`image/svg+xml`（含 `<script>`）、`.png`
       后缀伪装 HTML/SVG 载荷、0 字节图片、>512 KiB 超限图片、>16 KiB 超限
       `.bundle-preview.yaml`、未授权 CID 与非法 `Host` 头访问
       `/ui/preview/thumbnail/<cid>`。

# 测试范围：Artifact Bundle 声明式卡片预览元数据（Card Preview Metadata）

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 本文按 BDD 树形结构列出「实现测试（自动化）」与「部署测试（端到端／手工）」的用例清单与简短描述；具体前置条件、步骤与预期结果在
> `test-spec` 阶段按单用例文件展开。

## 实现测试（自动化）

- **协议解析、显式引用与存量兼容（`@ipab/bundle`）**
  - **`.bundle.yaml` 可选 `preview` 字段与显式引用不变量**
    - `TC-C01`：验证存量无 `preview` 字段的 `.bundle.yaml`
      解析、完整校验与 TID（`schemaKey`）计算 100% 保持不变。
    - `TC-C02`：验证 `.bundle.yaml` 显式声明 `preview`（含
      `.bundle-preview.yaml` 与自定义路径如
      `meta/card.yaml`）时规范化通过，且拒绝未知键、`preview: null`、非法路径及与
      `entry`/`type`/`.bundle.yaml`/`.bundle-ignore` 的相等或父子冲突。
    - `TC-C03`：验证显式引用原则——当 Bundle 根目录存在名为
      `.bundle-preview.yaml` 的文件但 `.bundle.yaml` 未声明 `preview`
      时，协议层绝不隐式加载该文件，仍按存量回退处理。
  - **预览 YAML 字段模型与网页卡片标准对齐**
    - `TC-C04`：验证 `parseBundlePreview` / `normalizeBundlePreview` 正确解析
      `title`、`description`、`layout`（`"compact" | "large"`）及
      `thumbnail`（`{ path, alt?, width?, height? }`），校验长度与范围约束及
      `width`/`height` 成对约束，并严格拒绝 `caption` 等未知键及 `null` 值。
    - `TC-C05`：验证缺省字段的覆盖与回退优先级（预览 `title`/`description` 覆盖
      `.bundle.yaml`；省略时回退 `.bundle.yaml`；省略 `layout`
      时有有效缩略图解析为 `"large"`、否则 `"compact"`；省略 `alt` 归一化为
      `""`）。
  - **静态缩略图安全边界（路径、MIME 白名单、魔数、体积）**
    - `TC-C06`：验证合法静态光栅缩略图（PNG、JPEG、WebP、AVIF）通过扩展名与文件头魔数双一致校验，并支持图片类 Artifact 将
      `thumbnail.path` 指向合法的 `manifest.entry` 避免字节重复。
    - `TC-C07`：验证 `validateBundleThumbnailPath`
      拒绝路径穿越（`..`）、绝对路径、控制/特殊字符、隐藏点路径段（`.bundle.yaml`、`.bundle-preview.yaml`、`assets/.hidden.png`）及与
      `manifest.type`/`manifest.preview` 的冲突。
    - `TC-C08`：验证非白名单格式（含 `<script>` 的
      `image/svg+xml`、`image/gif`、`text/html`、动画 AVIF
      `avis`）与扩展名/魔数不匹配的多态伪装载荷（如 `.png`
      实为 HTML/SVG）均被明确拒绝。
    - `TC-C09`：验证体积上限边界——超过 16
      KiB 的预览 YAML、0 字节缩略图、超过 512 KiB 的缩略图均被拒绝，且自定义
      `BundleLimits` 上限参数校验生效。
  - **零子进程浅层读取、批量提取与优雅降级**
    - `TC-C10`：验证 `readBundleCardPreview`（`graceful` 模式）跳过
      `manifest.entry` 读取与 Schema 校验，在存量无 `preview`
      场景下仅完成最小浅层块读取并返回 `source: "manifest-fallback"`。
    - `TC-C11`：验证 `readBundleCardPreview`（`graceful`
      模式）对预览文件缺失/损坏/超限/离线缺块及缩略图路径非法/缺失/空文件/超限/MIME 非法/魔数不符/离线缺块均安全回退并返回精确的
      `degradedReason`，绝不崩溃。
    - `TC-C12`：验证 `readBundleCardPreviews` 批量提取 60+ Artifact
      Bundle（含重复 CID 与坏条目）时自动去重、按有界并发执行、保持输入顺序且单条故障隔离。
    - `TC-C13`：验证 `openBundle`（非 shallow 模式）与 `validateContentBundle`
      对声明 `manifest.preview` 的 Bundle 执行 fail-closed 严格校验并挂载
      `bundle.preview`，而 `openBundle(..., { shallow: true })`
      保持轻量不强制读取缩略图块。
- **构建期与运行期产出链路（`@ipab/bundle-builder`、`@ipab/open-sdk`、`apps/cli`）**
  - **Builder 与 CLI 打包保护**
    - `TC-C14`：验证 `encodePreviewManifest` 与 `withBundleCardPreview` 要求显式
      `previewPath`，同步写入预览文件、可选缩略图及 `.bundle.yaml` 的 `preview`
      引用，并经 `encodeBundleCar`
      产出合法 CAR 且 TID 不变；违规缩略图在打包期 fail-closed 中止。
    - `TC-C15`：验证 CLI `authoring.ts`（`selectedTree` 与 `buildBundle`）在
      `.bundle.yaml` 声明 `preview` 时保护 `manifest.preview` 与
      `thumbnail.path` 不被 `.bundle-ignore` 误过滤，也不被 `--output`（含
      `--replace`）覆盖。
  - **Open SDK 保存与 Host `deriveBundle` 闭环**
    - `TC-C16`：验证未适配预览的存量 App 通过 `OpenSession.save`
      仅修改入口内容时，`deriveBundle` 完整保留原有 `.bundle.yaml`（含
      `preview`）、预览文件与缩略图且 TID 不变。
    - `TC-C17`：验证支持预览的 App 通过 `createCardPreviewPatch`（显式
      `previewPath`）原地更新已有 `manifest.preview` 与缩略图，以及存量无
      `preview` 的 Bundle 通过 `OpenSavePatch` 显式 `previewPath` 由 Host
      `deriveBundle` 受控写入 `manifest.preview`（继续严禁 Codec 直接修改
      `.bundle.yaml` 与 `manifest.type`）。
- **Daemon 安全交付、元数据查询与缓存（`apps/cli`）**
  - **只读缩略图端点 `/ui/preview/thumbnail/<bundleCid>` 与 CSP**
    - `TC-C18`：验证 `GET`/`HEAD`/`OPTIONS /ui/preview/thumbnail/<bundleCid>`
      对已授权 CID 返回精确白名单
      `Content-Type`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`、`Cache-Control: private, max-age=31536000, immutable`、`ETag`（支持
      `If-None-Match` 返回 `304`）、`Referrer-Policy: no-referrer`
      与 CORS/CORP 头。
    - `TC-C19`：验证 `/ui/preview/thumbnail/<bundleCid>`
      拒绝非法 Host 头（403）、未授权或会话关闭后回收的 CID（403）、非法 CID 格式（400）、无缩略图/路径非法（404）、体积超限（413）、非法 MIME/魔数伪装（415）与离线缺块（503），且错误响应强制
      `Cache-Control: no-store`。
    - `TC-C20`：验证 `buildStaticAssetCsp` 仅在 `img-src` 精准放行
      `${origin}/ui/preview/thumbnail/`，对
      `script-src`、`style-src`、`frame-src`、`connect-src`、`object-src`
      零放宽。
  - **批量查询、缓存与 System Console 文件系统集成**
    - `TC-C21`：验证 `POST /v1/bundles/card-previews`（单次上限 100 条、bearer
      token + loopback Origin 鉴权）与 MCP `fs_stat` / `fs_get` 零子进程返回
      `cardPreview` 并授权缩略图 CID；验证进程内 `BundleCardPreviewCache`（LRU
      512）命中不可变 CID 且不缓存瞬时离线缺块。
    - `TC-C22`：验证 `apps/cli/src/system-console-fs.ts` 在
      `console_fs_ls`、`console_fs_stat`、`console_fs_search` 中为 Bundle 内联
      `cardPreview`
      并注册会话作用域缩略图 CID；同时验证进入 Bundle 内部目录（`isInsideBundle`）时透明展示全部真实内部文件，不隐藏
      `.bundle.yaml`、`manifest.type`、`manifest.preview` 及未被引用的
      `.bundle-preview.yaml`。
- **System Console 声明式卡片渲染与并行 Idea 衔接（`bundles/system-console`）**
  - **高密度卡片网格、降级与双击展开契约**
    - `TC-C23`：验证 `FileExplorerView`
      支持「列表 / 卡片」视图切换，高密度渲染数十张 `<ArtifactCard>`（含
      `large`/`compact` 版式、存量无图回退、仅消费显式 `thumbnail.url` 与
      `<img>` `onError` 降级），页面零 `<iframe>`
      且零子 App 进程，同时既有列表视图零回归。
    - `TC-C24`：验证单击卡片仅更新右侧
      `FileInspector`（含顶部静态缩略图与温和降级提示），双击 Bundle 卡片（或聚焦按
      `Enter`）触发可选回调 `onOpenEmbeddedBundle(entry)` 衔接
      `20261214012076fc`；未提供回调时稳定回退不报错。

## 部署测试（端到端／手工）

- **本地 Daemon + System Console 真实 Swarm 端到端验证**
  - **高密度卡片浏览与缩略图安全交付**
    - `TC-D01`：向本地 Swarm 发布包含带 PNG/WebP/AVIF 缩略图的 Bundle、自定义
      `manifest.preview` 路径的 Bundle、存量无 `preview` Bundle 及含未引用
      `.bundle-preview.yaml` 的 Bundle（总计 ≥30 条），在真实 Daemon Web UI /
      System Console 中切换卡片网格视图，验证流畅展示、零子 App 进程启动与零
      `<iframe>`。
    - `TC-D02`：在浏览器 DevTools 验证缩略图请求经
      `/ui/preview/thumbnail/<bundleCid>` 返回 `nosniff`、`sandbox` CSP 与
      `immutable`
      缓存，二次返回目录命中浏览器缓存；未授权 CID 直接访问返回 403。
  - **CLI 构建反例拦截与展开交互闭环**
    - `TC-D03`：通过真实 `ipab bundle build`
      分别构建合法带预览 Bundle 与违规 Bundle（`.svg` 缩略图、`.png`
      伪装 HTML、超 512 KiB 图片、`..`
      路径穿越），验证合法产物发布后卡片正常显示、违规产物在构建期即被清晰报错拒绝。
    - `TC-D04`：在 System Console 卡片视图中单击卡片查看 `FileInspector`
      静态缩略图、进入 Bundle 内部目录核对全部真实内部文件（含
      `.bundle.yaml`、`manifest.type`、`manifest.preview`）均透明可见，并验证双击卡片触发完整应用展开衔接入口。

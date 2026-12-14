# 测试规格（索引）：Artifact Bundle 声明式卡片预览元数据（Card Preview Metadata）

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 本索引承接 [test-scope/Spec.md](../test-scope/Spec.md) 的 BDD
> 分组结构，共覆盖 28 条独立测试用例（24 条自动化实现测试 `TC-C01`–`TC-C24` 与 4
> 条端到端／手工部署测试 `TC-D01`–`TC-D04`），对应需求规格
> [requirements/Spec.md](../requirements/Spec.md) 与技术规格
> [technical-spec/Spec.md](../technical-spec/Spec.md)、[technical-spec/Supplemental.md](../technical-spec/Supplemental.md)。

## 公共测试环境与前置条件

- **运行时与工具链**：根目录 `.node-version` 指定的 Node.js LTS 版本与
  `package.json` 声明的 `pnpm` 版本；在工作树根目录通过 `pnpm test`
  或分包 Vitest 命令单次运行。
- **确定性图像夹具（内存/临时目录）**：统一准备最小合法 1×1 静态光栅图像字节序列，避免引入外部二进制资源或破坏既有内置样例 CID：
  - PNG：`89 50 4E 47 0D 0A 1A 0A` 开头；
  - JPEG：`FF D8 FF` 开头且总长 ≥ 4 字节；
  - WebP：`RIFF....WEBP` 头部；
  - AVIF：ISOBMFF `ftyp` 盒含 `avif` 品牌（且不含动画品牌 `avis`）；
  - 反例载荷：含 `<script>` 的 SVG 字节、GIF89a 字节、`ftypavis` 动画
    AVIF 字节、HTML 字节、0 字节空文件、超 512 KiB（`524_289` B）与超 16
    KiB（`16_385` B）边界载荷。
- **既有基线样本保护**：`bundles/open-note/content` 与
  `bundles/open-note/content-v2` 保持原样不变，用于验证存量无 `preview`
  字段的回退与既有 CID / TID（`schemaKey`）回归。
- **核心验证不变量**：
  - **显式引用原则**：除 `.bundle.yaml`（运行时根入口）与
    `.bundle-ignore`（构建期）外，一切预览元数据与缩略图必须沿
    `.bundle.yaml → manifest.preview → thumbnail.path` 显式索引，严禁隐式探测
    `.bundle-preview.yaml`。
  - **TID 不变性**：`.bundle-type.yaml` 不受卡片预览影响，同一类型 Bundle
    的 `schemaKey`（`schemaCid`）100% 一致。
  - **零代码执行与零子进程**：批量卡片提取与卡片网格渲染不得启动任何 App
    子进程，不得挂载 `<iframe>`，不得允许 SVG/HTML/脚本进入缩略图交付链路。
- **部署测试环境（`TC-D01`–`TC-D04`）**：本地已构建的 `ipab` CLI 与 Daemon
  服务、独立临时 `stateDir`（避免污染用户真实本地 Swarm）、支持 DevTools
  的现代浏览器（Chromium / Edge / Firefox）。

## 实现测试（自动化）

- **协议解析、显式引用与存量兼容（`@ipab/bundle`）**
  - **`.bundle.yaml` 可选 `preview` 字段与显式引用不变量**
    - [TC-C01：存量无 `preview` 字段的 `.bundle.yaml` 解析、校验与 TID 不变性](./cases/TC-C01.md)
    - [TC-C02：`.bundle.yaml` 显式 `preview` 字段规范化、非法值与路径冲突拒绝](./cases/TC-C02.md)
    - [TC-C03：显式引用原则——未声明 `manifest.preview` 时绝不隐式加载根目录 `.bundle-preview.yaml`](./cases/TC-C03.md)
  - **预览 YAML 字段模型与网页卡片标准对齐**
    - [TC-C04：`parseBundlePreview` 与 `normalizeBundlePreview` 字段模型、范围与严格未知键校验](./cases/TC-C04.md)
    - [TC-C05：预览元数据缺省字段的覆盖与回退优先级（`title`/`description`/`layout`/`alt`）](./cases/TC-C05.md)
  - **静态缩略图安全边界（路径、MIME 白名单、魔数、体积）**
    - [TC-C06：合法静态光栅缩略图（PNG/JPEG/WebP/AVIF）双一致校验与复用图片类 `manifest.entry`](./cases/TC-C06.md)
    - [TC-C07：`validateBundleThumbnailPath` 路径穿越、绝对路径、隐藏点段与控制文件冲突拒绝](./cases/TC-C07.md)
    - [TC-C08：非白名单格式（SVG/GIF/HTML/动画 AVIF）与扩展名/魔数伪装载荷拒绝](./cases/TC-C08.md)
    - [TC-C09：预览 YAML（16 KiB）与缩略图（0 B / 512 KiB）体积上限边界及自定义 `BundleLimits`](./cases/TC-C09.md)
  - **零子进程浅层读取、批量提取与优雅降级**
    - [TC-C10：`readBundleCardPreview`（`graceful`）跳过 `manifest.entry` 浅层读取与存量最小块预算](./cases/TC-C10.md)
    - [TC-C11：`readBundleCardPreview`（`graceful`）11 类异常场景的优雅回退与精确 `degradedReason`](./cases/TC-C11.md)
    - [TC-C12：`readBundleCardPreviews` 60+ 卡片批量去重、有界并发、保序与单条故障隔离](./cases/TC-C12.md)
    - [TC-C13：`openBundle`（非 shallow）/ `validateContentBundle` 严格校验与 `shallow: true` 轻量边界](./cases/TC-C13.md)
- **构建期与运行期产出链路（`@ipab/bundle-builder`、`@ipab/open-sdk`、`apps/cli`）**
  - **Builder 与 CLI 打包保护**
    - [TC-C14：`encodePreviewManifest`、`withBundleCardPreview` 与 `encodeBundleCar` 显式路径及打包期 fail-closed](./cases/TC-C14.md)
    - [TC-C15：CLI `authoring.ts` 保护 `manifest.preview` 与 `thumbnail.path` 免受 `.bundle-ignore` 与 `--output` 破坏](./cases/TC-C15.md)
  - **Open SDK 保存与 Host `deriveBundle` 闭环**
    - [TC-C16：未适配预览的存量 App 执行 `OpenSession.save` 时 `deriveBundle` 完整保留既有预览与缩略图](./cases/TC-C16.md)
    - [TC-C17：支持预览的 App 通过 `createCardPreviewPatch` 更新已有预览及通过受控 `previewPath` 首次新增预览](./cases/TC-C17.md)
- **Daemon 安全交付、元数据查询与缓存（`apps/cli`）**
  - **只读缩略图端点 `/ui/preview/thumbnail/<bundleCid>` 与 CSP**
    - [TC-C18：`GET`/`HEAD`/`OPTIONS /ui/preview/thumbnail/<bundleCid>` 正常交付、条件请求 304 与安全响应头矩阵](./cases/TC-C18.md)
    - [TC-C19：`/ui/preview/thumbnail/<bundleCid>` 鉴权、Host、CID、路径、体积、MIME 与离线错误码及 `no-store` 策略](./cases/TC-C19.md)
    - [TC-C20：`buildStaticAssetCsp` 仅精准扩展 `img-src` 放行 `/ui/preview/thumbnail/` 且其余指令零放宽](./cases/TC-C20.md)
  - **批量查询、缓存与 System Console 文件系统集成**
    - [TC-C21：`POST /v1/bundles/card-previews`、MCP `fs_stat`/`fs_get` 与 `BundleCardPreviewCache` 缓存语义](./cases/TC-C21.md)
    - [TC-C22：`system-console-fs.ts` 内联 `cardPreview`、会话作用域授权注册与 Bundle 内部动态控制文件隐藏](./cases/TC-C22.md)
- **System Console 声明式卡片渲染与并行 Idea 衔接（`bundles/system-console`）**
  - **高密度卡片网格、降级与双击展开契约**
    - [TC-C23：`FileExplorerView` 列表/卡片切换、数十张 `<ArtifactCard>` 零 iframe 渲染与 `onError` 降级](./cases/TC-C23.md)
    - [TC-C24：单击更新 `FileInspector`（缩略图与降级提示）及双击/回车触发 `onOpenEmbeddedBundle` 衔接与无回调回退](./cases/TC-C24.md)

## 部署测试（端到端／手工）

- **本地 Daemon + System Console 真实 Swarm 端到端验证**
  - **高密度卡片浏览与缩略图安全交付**
    - [TC-D01：真实 Swarm 发布 ≥30 条多形态 Bundle 并在 System Console 卡片视图验证流畅展示与零子进程/零 iframe](./cases/TC-D01.md)
    - [TC-D02：浏览器 DevTools 验证缩略图端点安全响应头、不可变缓存命中与未授权 CID 403 拦截](./cases/TC-D02.md)
  - **CLI 构建反例拦截与展开交互闭环**
    - [TC-D03：真实 `ipab bundle build` 校验合法带预览 Bundle 发布及违规预览/缩略图在构建期拦截](./cases/TC-D03.md)
    - [TC-D04：System Console 卡片选中查看 `FileInspector`、内部目录动态控制文件隐藏与双击展开衔接闭环](./cases/TC-D04.md)

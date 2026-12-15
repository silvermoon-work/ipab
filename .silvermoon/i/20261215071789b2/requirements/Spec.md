# 需求规格：Bundle Preview 协议演进（`thumbnail` 与多页/可矢量化 `snapshots`）

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。
> 前置基础：承接 `2026121401209187`（`artifact-card-preview`）已落地的
> `.bundle-preview.yaml`（由 `.bundle.yaml` 的 `preview`
> 字段显式声明）与单张静态光栅
> `thumbnail` 预览能力。

## 问题背景

在 `ipab-incubator` 为 UML Studio 接入 `@ipab/bundle@0.1.0-rc.14` /
`@ipab/open-sdk@0.1.0-rc.6` 的 Bundle
Preview 能力并完成验收后，现有「单张静态光栅
`thumbnail`」模型在以下两类高频场景下暴露出明显局限：

1. **嵌入文档动态缩放的清晰度问题**：当把 UML 图、架构图、流程图等矢量内容 Bundle
   嵌入到 Markdown、报告或幻灯片时，展示尺寸会随容器宽度、分栏排版、缩放比例和打印输出动态变化；固定分辨率的光栅
   `thumbnail` 在放大或高 DPI 场景下会发糊，而矢量 SVG（Safe Static
   SVG）可以无损缩放且通常体积更小。
2. **多页 / 多视图 Bundle 的完整离线速览与精确引用问题**：例如
   **Slides**（多页幻灯片）、**UML Studio**（同一文档包含 State +
   Sequence 等多个视图）、多 Sheet 表格或多页文档，单张
   `thumbnail`
   只能挑选 1 张主图，既无法在详情页离线翻页/切换浏览，也无法在外部文档中按稳定标识精确嵌入指定页或指定视图。

同时，列表卡片/网格的高密度并发浅读场景仍需要维持轻量、小体积、纯静态光栅图的性能与极简安全边界。因此需要建立**双层静态预览原语**，在保持现有预览清单 100% 向后兼容的前提下，区分
`thumbnail` 与 `snapshots`。

## 目标与预期结果

1. **建立 `thumbnail` + `snapshots` 双层静态预览协议**：
   - **`thumbnail`（单张卡片/网格兜底图）**：继续服务于 System Console / Swarm
     列表 Grid 与客户端兜底展示；保持现有轻量、严格小体积与纯静态光栅图（PNG /
     JPEG / WebP / 静态 AVIF）约束不变，确保高密度并发浅读的性能与极简安全边界。
   - **`snapshots`（有序多条详细静态快照，按需浅读）**：服务于详情页多页/多视图离线速览（如 Slides 逐页翻看、UML 切换查看状态图与时序图）以及外部文档按稳定
     `id` 精确嵌入；支持有序条目及每条包含
     `id`、`title`、`path`、`alt`、`width`、`height` 等元数据；列表页默认不读取
     `snapshots` 内容块，仅在详情查看或外部引用时按需浅读。
2. **在 `snapshots` 层支持 Safe Static SVG 与高分光栅图并存**：
   - 定义并落地 **Safe Static SVG**（`image/svg+xml`）静态安全校验规则：严格拒绝
     `<script>`、`on*`
     事件处理器、`<foreignObject>`、可执行/危险 URI 以及外部资源引用等不安全载荷；
   - 宿主交付与渲染层强制非脚本执行边界（例如 `<img>` 渲染、严格 CSP 与
     `X-Content-Type-Options: nosniff`），同时继续支持高分静态光栅图（PNG / JPEG
     / WebP / 静态 AVIF）。
3. **存量 Bundle 100% 向后兼容与优雅回退**：
   - 仅含 `title` / `description` / `layout` / `thumbnail`
     的既有预览清单完全兼容；不改变 `.bundle.yaml` 的显式 `preview`
     引用机制，不影响存量 Bundle 校验与 TID 计算不变量；
   - 未声明 `snapshots` 的 Bundle 在详情页与外部引用场景下可优雅回退至
     `thumbnail` 或基础元数据。
4. **内核、构建/SDK、Daemon/CLI 与跨消费端公共渲染组件闭环**：
   - `@ipab/bundle` 提供 `snapshots` 清单解析/校验、浅层元数据摘要以及按 `id`
     按需浅读单条快照字节的标准 API；
   - `@ipab/bundle-builder` 与 `@ipab/open-sdk` 提供声明与写入 `thumbnail` +
     `snapshots`（含 Safe Static SVG）的构建与运行期辅助能力；
   - `@ipab/cli`（Daemon 静态快照安全交付端点、作用域鉴权、缓存与 authoring 路径保护）提供统一的只读快照交付；
   - 提供**可跨消费端复用的公共 `snapshots` 展示/渲染组件**（不局限于 System
     Console，面向所有需要渲染 Bundle `snapshots` 的宿主、App 与文档视图），并在
     System Console（`FileInspector` 详情多页/多视图切换预览，`ArtifactCard`
     列表保持仅用 `thumbnail`）中接入验证端到端闭环。

## 范围与非目标

### 本次范围

- 扩展现有预览清单协议（`.bundle.yaml` 的 `preview` 所指向的 YAML 清单），新增
  `snapshots` 字段模型、稳定 `id`
  规范、条数/体积/尺寸/路径校验规则及向后兼容语义，并更新
  `wiki/artifact-bundle.md`；
- 在 `@ipab/bundle` 中实现 Safe Static SVG 静态安全校验、`snapshots`
  清单解析与按 `id`
  按需浅读 API，确保批量卡片读取（`readBundleCardPreviews`）不拉取任何
  `snapshots` 字节块；
- 在 `@ipab/bundle-builder` 与 `@ipab/open-sdk` 中扩展预览构建与
  `createCardPreviewPatch` 等辅助能力，支持同时产出或更新 `thumbnail` 与多条
  `snapshots`；
- 在 `@ipab/cli` 中扩展 Daemon 预览资产交付端点（按 Bundle CID 与快照 `id`
  作用域安全交付，含安全响应头与缓存策略）及 authoring 路径保护；
- 设计并实现可复用的公共 `snapshots`
  展示/渲染组件（具体包归属、组件形态与展示模式在技术规格阶段收敛），支持多页/多视图切换、单条按
  `id` 嵌入展示、安全 `<img>` 渲染与无 `snapshots` 回退；
- 在 `bundles/system-console`
  的详情检查器（`FileInspector`）中接入该公共组件验证多条
  `snapshots`
  的有序翻页/切换预览与无损 SVG 展示，同时确保列表卡片（`ArtifactCard`）维持仅读
  `thumbnail`；
- 覆盖协议校验、Safe Static
  SVG 正反例、按需浅读、SDK/Builder、Daemon 交付、公共渲染组件与 Console
  集成的自动化单元测试与集成测试。

### 明确非目标

- **不改变 `thumbnail` 的纯静态光栅约束**：`thumbnail`
  不支持 SVG、动图或放宽为高分大图，继续守住高密度列表渲染的性能与安全基线。
- **不支持可执行或交互式 SVG**：`snapshots`
  中的 SVG 严格限定为静态只读矢量图，禁止脚本、事件处理与外部资源加载；复杂交互仍由完整 App
  Session `<iframe>` 承担。
- **不改变 TID 计算与存量 Bundle 校验**：预览清单仍不进入
  `.bundle-type.yaml`，不要求存量 Bundle 重新打包。
- **不内置通用服务端无头浏览器截图/渲染引擎**：`thumbnail` 与 `snapshots`
  均由 App 或构建期显式生成。
- **不直接在本仓修改下游仓库（`ipab-incubator` /
  `ipab-slides`）代码**：本 Idea 聚焦 `silvermoon-work/ipab`
  内的协议、SDK/Builder、CLI/Daemon 与 System Console 闭环。

## 验收标准

1. **协议与向后兼容**：`thumbnail` + `snapshots` 双层协议与 Safe Static
   SVG 规则落地至 `wiki/artifact-bundle.md` 与 `@ipab/bundle`；既有不含
   `snapshots` 的预览清单测试与存量 Bundle 校验/TID 行为 100% 保持通过。
2. **按需浅读隔离**：批量列表读取（`readBundleCardPreviews` /
   `fs_ls`）只解析预览清单元数据，不读取 `snapshots`
   指向的任何图像内容块；仅在显式按 `id` 请求快照或打开详情时按需浅读目标块。
3. **Safe Static SVG 安全边界完备**：包含 `<script>`、`on*`
   事件属性、`<foreignObject>`、危险 URI（如 `javascript:`、非法
   `data:`）或外部引用（如 `http(s)://`
   外部资源）的 SVG 被静态校验明确拒绝或安全降级；合法 Safe Static
   SVG 通过校验后，Daemon 以 `image/svg+xml`、`X-Content-Type-Options: nosniff`
   及严格 CSP 交付，前端仅通过 `<img>` 渲染。
4. **多页/多视图端到端闭环与公共组件复用**：可通过 `@ipab/bundle-builder` 与
   `@ipab/open-sdk`
   生成包含 `thumbnail` 与多条 `snapshots`（覆盖 Safe Static
   SVG 与静态光栅图）的 Bundle；公共 `snapshots`
   渲染组件可独立被任意消费端复用（支持多页/多视图切换、单条按
   `id` 展示与回退态）；System Console 列表卡片仅渲染
   `thumbnail`，详情检查器接入该公共组件正确呈现 `snapshots` 的顺序切换、
   `title`/`alt` 与回退态。
5. **质量门禁**：全部新增与既有单元测试、集成测试及仓库根 `pnpm check` 通过。

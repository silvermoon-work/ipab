# 核心设计：Bundle Preview 协议演进（`thumbnail` 与多页/可矢量化 `snapshots`）

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。
> 配套补充设计见 [Supplemental.md](./Supplemental.md)。
> 本文聚焦回答 `research-scope` 中用户标记为 `[x]` 的两项核心关注问题：
>
> 1. **`snapshots` 清单 Schema 与向后兼容设计**
> 2. **跨消费端展示形式与公共渲染组件设计**

---

## 1. `snapshots` 清单 Schema 与向后兼容设计

### 1.1 双层静态预览原语定位

在现有 `.bundle.yaml` 的显式 `preview` 字段所指向的预览清单（通常为
`.bundle-preview.yaml`）中，确立职责正交的双层静态预览原语：

| 原语        | 服务场景                                  | 允许格式                                    | 读取时机                                              | 体积基线（默认 / 上限）                 |
| ----------- | ----------------------------------------- | ------------------------------------------- | ----------------------------------------------------- | --------------------------------------- |
| `thumbnail` | 列表卡片 / 网格 / 客户端单图兜底          | 仅静态光栅（PNG / JPEG / WebP / 静态 AVIF） | 列表页卡片展示按需浅读                                | 512 KiB / 2 MiB（保持不变）             |
| `snapshots` | 详情多页/多视图速览、文档按 `id` 精确嵌入 | 静态光栅 + **Safe Static SVG**（`.svg`）    | 列表页**绝不读取字节**；仅详情/嵌入时按 `id` 按需浅读 | 光栅 1 MiB / 4 MiB；SVG 512 KiB / 2 MiB |

### 1.2 YAML 清单 Schema 扩展

现有顶层允许键为 `title`、`description`、`layout`、`thumbnail`（严格拒绝未知键与
`null`）。本演进仅新增**一个可选顶层键 `snapshots`**：

```yaml
# 示例 1：UML Studio（矢量多视图）
title: 订单域架构设计
description: 包含订单状态机与支付回调时序图
layout: large
thumbnail:
  path: preview/thumb.png
  alt: 订单域架构缩略图
  width: 640
  height: 360
snapshots:
  - id: state-order
    title: 订单状态机
    path: preview/state-order.svg
    alt: 订单从创建、支付到履约的状态流转图
    width: 1200
    height: 800
  - id: seq-payment
    title: 支付回调时序图
    path: preview/seq-payment.svg
    alt: 网关、订单服务与账务服务的支付回调交互时序
    width: 1440
    height: 900
```

```yaml
# 示例 2：Slides（多页幻灯片）
title: Q4 产品路线图
layout: large
thumbnail:
  path: preview/cover.webp
  width: 640
  height: 360
snapshots:
  - id: slide-01
    title: 封面：Q4 目标
    path: preview/slides/01.webp
    width: 1920
    height: 1080
  - id: slide-02
    title: 核心指标复盘
    path: preview/slides/02.svg
    width: 1920
    height: 1080
```

### 1.3 字段约束与校验规则

顶层 `snapshots`（可选）：

- 类型：YAML 序列（数组），不可为 `null` 或非数组类型；
- 长度：`0..64`（默认上限 `64` 条，可配置上限 `128` 条；允许空数组 `[]`
  并在规范化后视作无快照，方便自动化生成链路在尚无页面/视图时保持稳定输出）；
- 顺序语义：数组顺序即为自然展示顺序，`snapshots[0]`
  为默认首张展示快照，不引入冗余的 `order` 或 `default` 字段。

单条 `snapshots[i]` 对象（严格白名单键，拒绝未知键与 `null`）：

| 字段     | 必选 | 类型    | 约束与语义                                                                                                                                                                                                                        |
| -------- | ---- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`     | 是   | string  | 稳定标识符，匹配 `^[a-z0-9][a-z0-9._-]{0,63}$`（1–64 字符，URL 安全免转义，大小写不歧义）；**在同一清单的 `snapshots` 内必须唯一**，重复 `id` 视为清单非法。                                                                      |
| `path`   | 是   | string  | 安全 Bundle 相对路径（沿用 `safePath`、禁止 `.` 开头隐藏段、禁止与 `manifest.type` / `manifest.preview` 冲突；允许复用 `manifest.entry` 或 `thumbnail.path`）；扩展名必须为 `.png`、`.jpg`、`.jpeg`、`.webp`、`.avif` 或 `.svg`。 |
| `title`  | 否   | string  | 非空（去首尾空白后长度 `1..200`，禁止孤立 UTF-16 代理项）；用于视图切换器/翻页标题；省略时 UI 回退为 `id` 或页码（如 `1 / N`）。                                                                                                  |
| `alt`    | 否   | string  | 无障碍替代文本（`0..256` 字符，禁止孤立代理项）；省略或为空时渲染层回退为 `title` 或 `id`。                                                                                                                                       |
| `width`  | 否   | integer | `1..16384` 安全整数；必须与 `height` **成对出现**，用于渲染前预留宽高比防布局抖动（CLS），对光栅图与 SVG `viewBox` 均适用。                                                                                                       |
| `height` | 否   | integer | `1..16384` 安全整数；必须与 `width` **成对出现**。                                                                                                                                                                                |

**刻意不放入 YAML 的字段**：

- **不声明 `mimeType`**：与 `thumbnail`
  一致，MIME 类型由文件扩展名确定并在按需读取字节时通过魔数 / Safe Static
  SVG 校验双重核验，避免清单声明与真实内容漂移。

### 1.4 TypeScript 类型演进与向后兼容

在 `@ipab/bundle`（`packages/bundle/src/types.ts`）中平滑扩展：

```ts
export type SafeSnapshotMimeType = SafeThumbnailMimeType | "image/svg+xml";

export interface BundlePreviewSnapshot {
  readonly id: string;
  readonly path: string;
  readonly title?: string;
  readonly alt?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface BundlePreviewMetadata {
  readonly title?: string;
  readonly description?: string;
  readonly layout?: BundleCardLayout;
  readonly thumbnail?: BundlePreviewThumbnail;
  readonly snapshots?: readonly BundlePreviewSnapshot[];
}

export interface BundleCardPreviewSnapshot {
  readonly id: string;
  readonly path: string;
  readonly title: string | null;
  readonly alt: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly mimeType: SafeSnapshotMimeType;
}
```

- `BundleCardPreview` 新增
  `readonly snapshots: readonly BundleCardPreviewSnapshot[]`：对不含 `snapshots`
  的存量 Bundle 稳定返回空数组 `[]`，既有消费端零破坏；
- `.bundle.yaml` 的 `preview` 显式引用规则、TID 计算（仅依赖
  `.bundle-type.yaml`）及存量 Bundle 校验 100% 不变；
- 仅在 `snapshots` 存在时才参与 `snapshots` 校验，旧版仅含
  `title`/`description`/`layout`/`thumbnail` 的清单无需任何迁移。

---

## 2. 跨消费端展示形式与公共渲染组件设计

### 2.1 消费端全景与架构选型

调研本仓及下游消费端技术栈发现明显的异构性：

- `bundles/system-console`、`bundles/swarm-explorer`：React 19 + 独立 CSS；
- `bundles/hub-ui`：React 19 + Tailwind 4 + Radix UI；
- `bundles/open-note`、MCP Apps、外部 Markdown/报告/静态导出宿主、第三方 Open
  App：**框架无关**（Vanilla DOM、Vue、Svelte 等均有需求）；
- 现有发布包
  `@ipab/web-app-sdk`、`@ipab/open-sdk`、`@ipab/mcp-apps-sdk`、`@ipab/app-sdk`
  均不依赖 React。

如果仅在 `bundles/system-console` 内写 React 组件，Swarm Explorer、Hub UI、Open
Note 及所有第三方文档/笔记宿主都无法复用，且各消费端容易各自手写 SVG 渲染逻辑而破坏安全边界（例如误用
`innerHTML` 或 `<object>`）。

**核心选型结论：分层设计——「框架无关 Web Component 核心 + 极薄 React 包装」**

1. **核心层：标准 Custom Element `<ipab-bundle-snapshots>`（零运行时依赖 +
   Shadow DOM）**
   - 原生支持 React、Vanilla HTML/JS、Vue、Svelte、静态文档等任意 Web 宿主；
   - **Shadow DOM 天然样式隔离**：不受 System Console 全局 CSS 或 Hub UI
     Tailwind 4 Reset 污染，通过 CSS Custom
     Properties（`--ipab-snapshot-bg`、`--ipab-snapshot-border`、`--ipab-snapshot-fg`、`--ipab-snapshot-accent`、`--ipab-snapshot-radius`
     等）无缝继承宿主明/暗主题；
   - **安全渲染内聚**：组件内部**强制仅通过
     `<img loading="lazy" decoding="async">`** 渲染所有光栅图与 Safe Static
     SVG，绝不注入 SVG DOM，从公共组件层统一守住无脚本执行边界。
2. **React 适配层：可选子路径 `/react` 导出 `<BundleSnapshotsView />`**
   - 仅将 `react` 声明为可选 `peerDependency`；
   - 内部直接挂载
     `<ipab-bundle-snapshots>`（或共享同一纯逻辑状态机 + 轻量 React 渲染），为 System
     Console、Swarm Explorer、Hub UI 提供完整的 TypeScript
     Props 与事件回调体验。

### 2.2 包归属方案对比与建议

| 方案                                                     | 优点                                                                                                    | 缺点                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **方案 A（推荐）：独立轻量包 `@ipab/bundle-preview-ui`** | 职责单一、命名直观；System Console、Swarm Explorer、Hub UI、Open App 与外部文档宿主平等依赖，无语义耦合 | 需新增一个 workspace package（遵循既有单包构建与发版规范）  |
| 方案 B：放入 `@ipab/web-app-sdk/preview` 子路径          | 无需新增 npm 包                                                                                         | 语义混杂（纯文档宿主/Hub UI 引入 `web-app-sdk` 语义不自然） |

**建议采用方案 A（`@ipab/bundle-preview-ui`）**，提供两个清晰入口：

- `@ipab/bundle-preview-ui`：导出
  `IpabBundleSnapshotsElement`、`registerBundleSnapshotsElement()`
  及纯数据契约类型；
- `@ipab/bundle-preview-ui/react`：导出 `<BundleSnapshotsView />` React 组件。

> 若希望首期进一步收紧发包面，也可在评审时选择方案 B，两者的组件 API、展示模式与 Shadow
> DOM 实现完全一致。

### 2.3 三种正交展示形式（`mode`）

不同宿主对 `snapshots` 的展示诉求不同，公共组件通过单一 `mode`
属性覆盖全部高频场景：

1. **`gallery`（默认 · 多页/多视图交互速览）**
   - **典型宿主**：System Console `FileInspector`、Swarm
     Explorer 详情栏、Bundle 详情弹窗；
   - **布局与交互**：
     - **主画布区**：`object-fit: contain` 自适应容器，利用 `width`/`height`
       计算 `aspect-ratio` 预留空间防止抖动；对 `image/svg+xml`
       默认提供浅色/中性画布底衬（可通过 CSS 变量覆盖），保证深色模式下透明背景的 UML/架构图线条清晰可读；
     - **导航控制条**（仅当 `snapshots.length > 1` 时显示）：
       - `上一张` / `下一张` 按钮 + 页码指示（`1 / N`）+ 键盘 `ArrowLeft` /
         `ArrowRight` 切换；
       - 视图选择器：条目数较少（如 `≤ 6` 且存在
         `title`）时以紧凑标签/胶囊条展示各视图标题（适合 UML State /
         Sequence 切换）；条目较多（如 Slides
         20 页）时自动切换为下拉选择器或紧凑页码跳转；
     - **按需懒加载**：同一时刻仅挂载当前激活项的
       `<img src>`，用户翻页/切换时才触发目标 snapshot 的按需浅读请求。
2. **`single`（单条精确嵌入，按 `snapshotId` 指定）**
   - **典型宿主**：Markdown 文档、报告、笔记（Open
     Note）、幻灯片中精确嵌入某张架构图或某页 Slide；
   - **布局与交互**：
     - 无翻页控制条，纯画布随父容器宽/高响应式无损缩放（SVG 清晰锐利，打印友好）；
     - 可选 `showCaption` 控制是否显示 `title` 说明栏；
     - 若指定的 `snapshotId` 不存在（例如 Bundle 演化后该视图被移除）：根据
       `missingPolicy`（默认 `"placeholder"` 展示明确缺失提示；可选
       `"fallback-first"` 回退至 `snapshots[0]` 或 `thumbnail`）。
3. **`strip`（横向胶片 / 多图速览带）**
   - **典型宿主**：宽屏详情页、多页 Slides 概览、多视图并列对照；
   - **布局与交互**：
     - 有序横向滚动条，每项显示缩略卡片（`<img loading="lazy">`
       进入视口才按需请求）+ `title`/序号；
     - 点击某项派发 `snapshot-select`
       事件，宿主可据此联动主画布或跳转打开完整 App。

### 2.4 统一回退态与宿主无关的数据契约

为确保组件既能跑在 Daemon Web
UI（`/ui/preview/snapshot/<cid>/<id>`），也能跑在 MCP Apps Host、Hub
UI 或离线导出 HTML 中，组件**不硬编码任何 Daemon URL**，采用宿主无关的数据契约：

```ts
export interface SnapshotDisplayItem {
  readonly id: string;
  readonly src?: string;
  readonly title?: string | null;
  readonly alt?: string;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly mimeType?: SafeSnapshotMimeType;
}

export interface BundleSnapshotsViewProps {
  readonly mode?: "gallery" | "single" | "strip";
  readonly snapshots: readonly SnapshotDisplayItem[];
  readonly activeId?: string; // 受控或 single 模式目标 snapshot id
  readonly defaultActiveId?: string; // 非受控初始项，默认 snapshots[0].id
  readonly thumbnail?: {
    readonly src: string;
    readonly alt?: string;
    readonly width?: number | null;
    readonly height?: number | null;
  } | null;
  readonly resolveSnapshotSrc?: (
    item: SnapshotDisplayItem,
  ) => string | Promise<string>;
  readonly missingPolicy?: "placeholder" | "fallback-first";
  readonly showCaption?: boolean;
  readonly emptyLabel?: string;
  readonly onSelect?: (snapshotId: string) => void;
  readonly onOpenApp?: () => void; // 可选：衔接双击/按钮展开完整 App Session
}
```

**统一回退与边界行为**：

1. **`snapshots` 为空但有 `thumbnail`**：自动回退渲染单张
   `thumbnail`（隐藏翻页器），确保存量 Bundle 无需消费端写重复分支；
2. **`snapshots` 与 `thumbnail` 均为空**：展示简洁中性空态（无破图）；
3. **单条快照网络/校验失败（`img.onerror`）**：仅当前项切换为带重试按钮的失败占位态，不影响切换到其他合法快照；
4. **列表卡片严格隔离**：`ArtifactCard`（高密度列表/网格）**不引入**
   `<ipab-bundle-snapshots>`，继续仅渲染 `thumbnail`，保证列表页零 `snapshots`
   字节读取。
5. **与 System
   Console 集成**：`bundles/system-console/src/shared/FileInspector.tsx`
   直接接入 `<BundleSnapshotsView mode="gallery" />`，将 Daemon 返回的
   `cardPreview.snapshots`（附带 `/ui/preview/snapshot/<cid>/<id>` URL）与
   `cardPreview.thumbnailUrl` 传入即可完成多页/多视图无损预览与存量回退。

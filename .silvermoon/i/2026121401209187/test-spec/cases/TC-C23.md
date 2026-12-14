# TC-C23：`FileExplorerView` 列表/卡片切换、数十张 `<ArtifactCard>` 零 iframe 渲染与 `onError` 降级

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 1、目标 2、验收标准 2、验收标准 3、验收标准 5。
- **覆盖规格**：`technical-spec/Spec.md` 核心设计不变量 2、5，问题 6（6.1
  `ArtifactCard.tsx` 与
  `FileExplorerView.tsx`）；`technical-spec/Supplemental.md` 补充问题 11（跨宿主
  `onError` 回退）。
- **目标模块**：`bundles/system-console/src/shared/`（`ArtifactCard.tsx`、`FileExplorerView.tsx`、`model.ts`）。

## 前置条件与测试数据

在 Vitest + DOM 测试环境中构造模拟 `ConsoleClientPort`，返回包含
**42 个条目**的目录列表：

- 20 个 `layout: "large"` 带显式
  `cardPreview.thumbnail.url`（指向自定义测试 URL，如
  `http://127.0.0.1:43210/ui/preview/thumbnail/<cid>`，含
  `alt`、`width: 1200`、`height: 630`）的 Bundle；
- 10 个 `layout: "compact"`（5 个带小图、5 个无图）的 Bundle；
- 8 个存量无 `preview`（`source: "manifest-fallback"`,
  `thumbnail: null`）的 Bundle；
- 2 个带 `cardPreview.thumbnail === null` 且含 `degradedReason` 的降级 Bundle；
- 1 个普通目录（`kind: "dir"`）与 1 个普通文件（`kind: "file"`）。

另构造 1 个特殊测试条目：其 `cardPreview.thumbnail.url` 为显式自定义测试地址（如
`http://127.0.0.1:43210/custom-endpoint/img`），用于验证组件**严格只消费显式
`thumbnail.url` 而不自行拼接路径**。

## 操作步骤

1. 渲染
   `<FileExplorerView>`，确认默认列表视图（`list`）完整呈现且所有既有列表交互（排序/分页/选中/导航）无回归。
2. 点击顶部工具栏「卡片（`cards`）」视图切换控件，切换到高密度卡片网格视图。
3. 断言 DOM 结构：统计渲染卡片总数、`<img>` 属性、`<iframe>`
   数量，以及是否发起任何 `session_open` / `session_exec` 调用。
4. 对其中一张带缩略图的 `<ArtifactCard>` 的 `<img>` 触发 `error`
   事件（模拟受限 MCP Host 拦截 `127.0.0.1` 子资源）。
5. 切回「列表（`list`）」视图验证切换无报错且选中状态正常维持。

## 预期结果

1. 默认列表视图零回归，全部 42 条条目正常展示。
2. 切换至卡片视图后，自适应网格一次性渲染全部 42 张卡片（含 `large` 与 `compact`
   两种版式，以及目录/文件轻量条目卡）：
   - DOM 中 **`<iframe>` 数量严格为 `0`**；
   - 未触发任何子 App Session 启动请求，无自定义脚本/内联 HTML 注入；
   - 所有缩略图 `<img>` 均具备
     `loading="lazy"`、`decoding="async"`、`alt`（缺省回退至 `title`）及声明的
     `width`/`height`；
   - 特殊测试条目的 `<img src>` 精确等于下发的显式
     `thumbnail.url`，证实组件绝不自行拼接 `/ui/preview/thumbnail/`。
3. 触发 `<img>` `onError`
   后，该卡片平滑切换为静态类型图标（`EntryKindIcon`）兜底，移出破碎
   `<img>`，卡片标题、描述与交互保持完全可用，不影响相邻卡片。
4. 切回列表视图稳定无异常。

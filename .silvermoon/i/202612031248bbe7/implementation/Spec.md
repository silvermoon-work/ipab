# 实现交付物：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

> Idea: `202612031248bbe7` (`slides-sections-and-notes`)
> 阶段: `implementation`
> 上游依据: `technical-spec/Spec.md`、`test-spec/Spec.md`

## 1. 实现提交与变更文件清单

- **实现 Commit（主实现）**：`1f8008319ba3b5257e3346b413a859b412b35b50`（`feat(slides): add sections structure and authoring plan notes across slides-spec and slides-app`）
- **实现 Commit（验收迭代）**：`4ecd2c77794616502c6414e028488b8f12e192c9`（`feat(slides): refine Author View split layout and fix two-column Overview nesting`——将 Plan
  & Outline 改为右侧分栏 + 左侧下方 Speaker Notes 的 Author View、HUD 改为
  `Author View` <-> `Play View` toggle 并移除冗余 `Notes (S)` 按钮、Hide
  HUD 自动恢复全屏 Play View、修复 `two-column` 模板内 `<section>`
  嵌套导致 Overview 拆页）

### 1.1 `packages/slides-spec`

- `packages/slides-spec/src/schemas.ts`：`SLIDE_DECK_PROTOCOL_VERSION` 升级至
  `2`；新增 `SlideDeckSection`、`FlattenedDeckSlide` 与
  `flattenDeckSlides`；`SlideDeckDocument` 移除顶层 `slides`，改用 `sections`
  并新增 Deck/Section/Slide 三层可选 `plan?: string`；`parseSlideDeck` 校验
  `section.id` 唯一性与跨章节 `slide.id` 全局唯一性。
- `packages/slides-spec/src/runtime.ts`：`SlideRenderMeta`
  新增 6 个可选章节上下文字段；`RenderedSlide` 增加
  `sectionId`、`sectionTitle`；`renderDeckSections` 基于 `flattenDeckSlides`
  线性输出带转义 `data-section-id`/`data-section-title` 的
  `<section>`，支持 0 页大纲安全返回，且不读取/输出任何层级 `plan`。
- `packages/slides-spec/src/build.ts`：`assembleSelfContainedDeck` 改为遍历
  `flattenDeckSlides(deck)` 校验模板挂载与 `slide.data`（支持 0 页大纲打包）。
- `packages/slides-spec/src/index.ts`：导出
  `SlideDeckSection`、`FlattenedDeckSlide`、`flattenDeckSlides`。

### 1.2 `bundles/slides-app`

- `bundles/slides-app/src/model.ts`：采用
  `z.literal(SLIDE_DECK_PROTOCOL_VERSION)` 消除硬编码；新增
  `slideDeckSectionSchema`、`upsertSectionInputSchema`、`deleteSectionInputSchema`、`reorderSectionsInputSchema`
  与共享纯函数 `resolveOptionalField`、`applyExactPermutation`；更新
  `slideDeckItemSchema`、`slideDeckDocumentSchema`、`renderedSlideSchema`、`updateDeckMetaInputSchema`、`upsertSlideInputSchema`、`reorderSlidesInputSchema`、`validateDeckSlides`。
- `bundles/slides-app/src/app.ts`：新增
  `upsertSection`、`deleteSection`（默认拒删非空章节，`force: true`
  级联删除）、`reorderSections`；适配 `updateDeckMeta`（三态
  `plan`）、`upsertSlide`（新建必填
  `sectionId`、更新支持省略留原章或指定跨章移动、三态
  `notes`/`plan`）、`deleteSlide`、`reorderSlides`（按 `sectionId`
  章节内精确置换）；注册全部 10 个 Actions 到 `slidesEditor`。
- `bundles/slides-app/src/render.ts`：`RenderedDeckPayload.slides` 补充
  `sectionId`/`sectionTitle`；`resolveDeckAssets` 遍历
  `flattenDeckSlides(model.deck)`；`buildStandaloneHtml` 与 `plan`
  保持彻底隔离。
- `bundles/slides-app/src/mcp.ts`：注册全部 11 个 MCP Tools（新增
  `upsert_section`、`delete_section`、`reorder_sections`
  并更新其余工具 schema 与说明）。
- `bundles/slides-app/src/web.ts`：`getDeckState` 下发 Deck 级 `plan` 与完整
  `sections` 大纲（含空章节与每页递增 `globalIndex`）；`exportHtml` 仅走
  `renderWithAssets -> buildStandaloneHtml`，不携带 `plan`。
- `bundles/slides-app/index.html`、`src/frontend/main.ts`、`src/frontend/style.css`：HUD 新增
  `#hud-section` 与 `#btn-plan`；新增 `#empty-deck-view`
  空大纲占位视图与默认收起的只读 `#plan-panel` 面板（纯 DOM `textContent`
  防 XSS，面板打开时捕获 `Escape`
  关闭不误触发 Overview，不绑定 Reveal.js 键位）；监听
  `reveal.on("slidechanged", ...)` 并在 `destroy()` 解绑；`pollOnce` 支持
  `0 -> N`、`N -> 0`、按 `currentSlideId` 保活与删页回退。
- `bundles/slides-app/README.md`：同步更新格式、Actions、MCP Tools 与 Web
  UI 说明。

### 1.3 `bundles/slides-templates`

- `bundles/slides-templates/example/deck.yaml`：升级为 `version: 2`、`sections`
  结构与三层 `plan` 示例（封面 meta 更新为 `Open Format v2`）。

## 2. 新增、修改与删除的测试用例

- **未删除任何既有测试**；全部迁移并扩充如下（完整覆盖 `test-spec/Spec.md` 的
  `TS-SC-01` ~ `TS-RG-02`）：
  - `packages/slides-spec/test/schemas.test.ts`（修改 + 新增）：迁移至
    `version: 2` + `sections`，新增 `TS-SC-01` ~
    `TS-SC-07`（空大纲合法态、拒旧版 `version: 1` 与顶层
    `slides`、三层严格字段校验、`section.id` 唯一与跨章 `slide.id`
    全局唯一、三层多行 `plan` YAML 往返、`flattenDeckSlides`）。
  - `packages/slides-spec/test/runtime.test.ts`（修改 + 新增）：覆盖 `TS-RN-01`
    ~ `TS-RN-04`（线性展开与章节属性转义、`SlideRenderMeta`
    6 个可选字段注入与单模板兼容、0 页大纲渲染、三层哨兵 `plan` 与 `notes`
    隔离）。
  - `packages/slides-spec/test/build.test.ts`（修改 + 新增）：覆盖 `TS-BD-01` ~
    `TS-BD-03`（多章节 CAR 打包、0 页大纲打包、非首章模板与数据异常检测）。
  - `bundles/slides-app/test/fixtures.ts`（修改 + 新增）：主样例升级为
    `version: 2` 多章节（含空章节与三层哨兵），新增
    `createOutlineOnlyDeck`、`createEmptySectionsDeck` 与哨兵常量。
  - `bundles/slides-app/test/app.test.ts`（修改 + 新增）：覆盖 `TS-AM-01` ~
    `TS-AM-07`（渐进式空章节大纲 -> 页面 -> 重排 -> 持久化闭环、`upsertSection`、`deleteSection`
    默认防误删与 `force: true`、`reorderSections`、`upsertSlide` 跨章移动与三态
    `notes`/`plan`、`deleteSlide`、`reorderSlides`、`updateDeckMeta` 三态 `plan`
    及全部错误分支）。
  - `bundles/slides-app/test/interfaces.test.ts`（修改 + 新增）：覆盖 11 个 MCP
    Tools 清单与新工具调用、`getDeckState` 三层 `plan` 与大纲、`exportHtml`
    哨兵隔离及 0 页大纲 Web RPC。
  - `bundles/slides-app/test/frontend.test.ts`（修改 + 新增）：覆盖 `TS-UI-02` ~
    `TS-UI-06`（`slidechanged` HUD 同步与 `destroy` 解绑、`Plan & Outline`
    面板开关与捕获阶段 `Escape`
    隔离、纯文本防 XSS 渲染、点击章节/页面跳转、0 页空态与按钮禁用、热重载
    `0 -> N` / `slideId` 保活 / 删页回退 / `N -> 0`）。
  - `bundles/slides-templates/test/templates.test.ts`（修改）：覆盖
    `TS-RG-01`（`example/deck.yaml` 的 `version: 2`、`sections`、三层
    `plan`、`data-section-*` 与 `plan` 隔离）。

## 3. 本地实测与覆盖率验证结果

以下验证均基于包含上述实现改动的真实本地运行结果：

- **`@ipab/slides-spec`**：`build` + `typecheck` + `test-coverage`
  **PASS**（24/24 tests；Statements **99.31%**、Branches **91.72%**、Functions
  **100%**、Lines **99.65%**）。
- **`@ipab/slides-templates`**：`build` + `test-coverage` **PASS**（8/8
  tests；Statements **100%**、Branches **100%**、Functions **100%**、Lines
  **100%**）。
- **`@ipab/slides-app`**：`build`（含 Vite 前端打包与 `dist/app.car` 校验）+
  `typecheck` + `test-coverage` **PASS**（16/16 tests；Statements
  **98.55%**、Branches **93.62%**、Functions **97.74%**、Lines **99.58%**）。
- **`@ipab/slide-template-viewer`**：`test` **PASS**（26/26
  tests，零改动回归通过）。
- **全仓 `pnpm check`**（`format-check` + `build` + `lint-package` +
  `typecheck` + `lint --max-warnings=0` + `test-ci`）：**100% PASS**（含全部 41
  个 workspace 项目及 `.silvermoon` 规格文档）。

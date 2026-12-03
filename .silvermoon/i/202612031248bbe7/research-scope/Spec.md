# 调研范围：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

> Idea: `202612031248bbe7` (`slides-sections-and-notes`)  
> 阶段: `research-scope`  
> 依据: `requirements/Spec.md` 及当前工作区源码全量盘点

---

## 1. 全仓库影响面盘点

通过全仓库检索
`@ipab/slides-spec`、`deck.yaml`、`slideDeckType`、`SlideDeckDocument`、`SLIDE_DECK_PROTOCOL_VERSION`、`parseSlideDeck`、`renderDeckSections`、`assembleSelfContainedDeck`、`SlideRenderMeta`、`slides-app`、`slides-templates`、`slide-template-viewer`、`slide-deck`、`slide-template`
等符号，确认影响范围高度集中在 3 个 workspace 包内，其余核心包无直接耦合。

### 1.1 直接受影响的包与文件

| 包                             | 文件路径                                                                                   | 关键符号 / 受影响逻辑                                                                                                                                                                                      | 变更性质                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`packages/slides-spec`**     | `src/schemas.ts`                                                                           | `SLIDE_DECK_PROTOCOL_VERSION`、`SlideDeckItem`、`SlideDeckDocument`、`slideDeckSchema`、`slideDeckType`、`parseSlideDeck`、`stringifySlideDeck`                                                            | 核心破坏性变更：顶层 `slides` 替换为 `sections`（新增 `SlideDeckSection`）；Deck/Section/Slide 三层新增可选 `plan?: string`；校验 `section.id` 唯一性与跨章节 `slide.id` 全局唯一性                                     |
|                                | `src/runtime.ts`                                                                           | `SlideRenderMeta`、`RenderedSlide`、`renderDeckSections`                                                                                                                                                   | 线性遍历 `deck.sections` -> `section.slides`；`<section>` 增加 `data-section-id`、`data-section-title`；向 `SlideRenderMeta` 注入章节上下文；`RenderedSlide` 可补充章节归属；严禁将 `plan` 注入 `<aside class="notes">` |
|                                | `src/build.ts`                                                                             | `assembleSelfContainedDeck`（第 377 行遍历 `deck.slides`）、`buildSlideTemplateBundle`（第 303–310 行构造 `SlideRenderMeta`）                                                                              | `assembleSelfContainedDeck` 改为遍历 `deck.sections` 校验模板引用与 slide data；`buildSlideTemplateBundle` 若 `SlideRenderMeta` 新增字段可选则无需改动                                                                  |
|                                | `src/index.ts`                                                                             | 导出列表                                                                                                                                                                                                   | 补充导出 `SlideDeckSection` 等新增类型                                                                                                                                                                                  |
|                                | `test/schemas.test.ts`、`test/runtime.test.ts`、`test/build.test.ts`                       | 全部 `SlideDeckDocument` 构造与断言                                                                                                                                                                        | 迁移至 `sections` 结构，新增 `plan`、空章节 / 0 页、ID 唯一性、`plan` 与 `notes` 隔离等测试                                                                                                                             |
| **`bundles/slides-app`**       | `src/model.ts`                                                                             | `slideDeckItemSchema`、`slideDeckDocumentSchema`、`renderedSlideSchema`、`renderDeckOutputSchema`、`updateDeckMetaInputSchema`、`upsertSlideInputSchema`、`reorderSlidesInputSchema`、`validateDeckSlides` | 同步 Zod Schema（新增 `slideDeckSectionSchema` 与 section 操作输入 schema；消除 `version: z.literal(1)` 硬编码）；`validateDeckSlides` 改为遍历 `deck.sections`                                                         |
|                                | `src/app.ts`                                                                               | `updateDeckMeta`、`upsertSlide`、`deleteSlide`、`reorderSlides`、`slidesEditor`                                                                                                                            | 适配 `sections` 与三层 `plan`；新增 `upsertSection`、`deleteSection`、`reorderSections` 三个共享 Actions                                                                                                                |
|                                | `src/render.ts`                                                                            | `RenderedDeckPayload`、`renderModelDeck`、`resolveDeckAssets`（第 150 行遍历 `model.deck.slides`）、`buildStandaloneHtml`                                                                                  | `resolveDeckAssets` 改为遍历 `model.deck.sections`；`RenderedDeckPayload` 与 `buildStandaloneHtml` 保持与 `plan` 完全隔离，验证 0 页安全渲染                                                                            |
|                                | `src/mcp.ts`                                                                               | `slidesMcp`（当前 8 个 tools）                                                                                                                                                                             | 新增 `upsert_section`、`delete_section`、`reorder_sections`；更新 `read_deck`、`update_deck_meta`、`upsert_slide`、`reorder_slides` 参数与说明                                                                          |
|                                | `src/web.ts`                                                                               | `deckStateResponseSchema`、`slidesWeb`（`getDeckState`、`exportHtml`）                                                                                                                                     | `getDeckState` 下发 Deck/Section/Slide 三层 `plan` 与完整章节大纲（含空章节）；`exportHtml` 仅走 `renderWithAssets` -> `buildStandaloneHtml`，不携带 `plan`                                                             |
|                                | `index.html`、`src/frontend/main.ts`、`src/frontend/style.css`                             | `FrontendDeckState`、`mountSlidesApp`、`applyDeckDom`、`pollOnce`、`onKeyDown`                                                                                                                             | HUD 显示当前章节上下文与 0 页大纲状态；新增默认收起的只读「规划与大纲」面板（与 `Notes (S)` 分离）；监听 Reveal.js `slidechanged` 并兼容热重载同步                                                                      |
|                                | `README.md`                                                                                | Actions / MCP Tools / Web 功能列表                                                                                                                                                                         | 同步文档                                                                                                                                                                                                                |
|                                | `test/fixtures.ts`、`test/app.test.ts`、`test/interfaces.test.ts`、`test/frontend.test.ts` | 样例 Deck、Action/MCP/Web/HUD 测试                                                                                                                                                                         | 迁移至 `sections` 并覆盖全部新增能力与 0 页/热重载/隔离边界                                                                                                                                                             |
| **`bundles/slides-templates`** | `example/deck.yaml`                                                                        | 示例演示文稿（当前顶层 `slides:` 含 5 页）                                                                                                                                                                 | 迁移为 `sections:` 结构，并可示范 Deck/Section/Slide 级 `plan`                                                                                                                                                          |
|                                | `test/templates.test.ts`                                                                   | `example-deck` 测试（第 309 行 `deck.slides`）；`makeMeta`（第 30–38 行）                                                                                                                                  | 迁移 `deck.slides` 断言为 `deck.sections` 遍历；若 `SlideRenderMeta` 章节字段可选，`makeMeta` 无需改动                                                                                                                  |

### 1.2 明确不受影响的包与文件

- **`packages/slides-spec/src/paths.ts`、`src/theme.ts`**：仅负责相对路径安全检查、`templates/<alias>/template.yaml`
  目录发现与 CSS 变量主题生成，不涉及 Deck 结构或备注字段。
- **`bundles/slides-templates/src/templates/{cover,bullets,two-column,metrics,quote}/*`
  与 `scripts/build.mjs`**：
  - 5 个模板源码仅消费
    `meta.slideIndex`、`meta.slideCount`、`meta.deckTitle`（以及
    `data`、`resolveAsset`），`SLIDE_TEMPLATE_PROTOCOL_VERSION` 保持 `1`
    不变，无需改动。
  - `scripts/build.mjs` 直接透传 `example/deck.yaml` 给
    `assembleSelfContainedDeck`，无需改动。
- **`bundles/slide-template-viewer`（全部源码与测试）**：
  - 仅依赖
    `slideTemplateType`、`parseSlideTemplate`、`renderSlideToHtml`、`validateSlideData`、`buildThemeCss`，完全不依赖
    `slideDeckType` 或 `SlideDeckDocument`。
  - 注意：`src/server/prepare.ts`
    第 87–93 行和第 118–124 行在单模板预览时直接构造 `SlideRenderMeta`；**只要
    `SlideRenderMeta` 新增的章节字段为可选（`?:`），该包零改动**。
- **`packages/open-sdk`、`apps/cli`、`skills/ipab`**：无任何 `deck.yaml` 或
  `slideDeckType` 硬编码；Open SDK 通过 `supportedTypes(slidesApp)`
  自动派生格式 CID。
- **`bundles/slides-app/test/main.test.ts`**：仅验证入口将 `slidesApp` 传给
  `runOpenApp`，不受影响。
- **根目录 `README.md`、`CONTRIBUTING.md`**：仅宏观介绍模块职责，未写
  `deck.yaml` 字段细节，无需强制修改。

---

## 2. 协议、Schema 与包接口调研

### 2.1 `packages/slides-spec/src/schemas.ts` 现状

- **协议常量**：
  - `SLIDE_TEMPLATE_PROTOCOL_VERSION = 1 as const`（本次不改动）
  - `SLIDE_DECK_PROTOCOL_VERSION = 1 as const`
- **标识符与字段约束**：
  - `slide.id`：`pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$"`
  - `slide.template` / `template.id`：`pattern: "^[a-z0-9][a-z0-9-]{0,63}$"`
  - `slideDeckSchema` 与内部对象均开启 `additionalProperties: false`（Ajv
    `Ajv2020`，Draft 2020-12，`allErrors: true`）。
- **Bundle Type 导出**：
  - `slideDeckType: BundleType = Object.freeze({ contentType: "application/yaml", schema: slideDeckSchema })`
- **校验与序列化**：
  - `parseSlideDeck(input: unknown): SlideDeckDocument`：支持对象 /
    YAML 字符串 / UTF-8 `Uint8Array`，执行 Ajv 校验后再遍历 `deck.slides` 检查
    `slide.id` 重复。
  - `stringifySlideDeck(deck: SlideDeckDocument): string`：直接调用 `yaml` 的
    `stringifyYaml(deck)`，对象上任何合法属性（如三层 `plan`）都会无损序列化。

### 2.2 Open SDK 格式匹配与 `.bundle-type.yaml` 机制

- **构建期（`bundles/slides-app/scripts/build.mjs` +
  `packages/open-sdk/src/declarations.ts`）**：
  - `build.mjs` 编译 `src/app.ts` 后调用 `supportedTypes(slidesApp)`，对每个
    `format.type`（即 `slideDeckType`）执行 `encodeSchema(format.type)`
    得到精确的 `typeCid`，并将 `item.type` 传入
    `prepareApp(root, { replace: true, supportedTypes })`。
- **打包期（`packages/slides-spec/src/build.ts`）**：
  - `assembleSelfContainedDeck` 将 `stringifyYaml(slideDeckType)` 写入输出目录的
    `.bundle-type.yaml`，并在 `.bundle.yaml` 中指向 `entry: "deck.yaml"` 与
    `type: ".bundle-type.yaml"`。
- **运行期（`packages/open-sdk/src/host.ts`）**：
  - `createHostStorage` 读取 Bundle 的 `.bundle.yaml` 和
    `.bundle-type.yaml`，计算 `(await encodeSchema(type)).cid.toString()` 并与
    `inspected.schemaCid` 及应用声明的 `supportedTypes` 进行**精确 CID 匹配**。
- **核心推论**：
  - 只要 `slideDeckSchema` 内容改变（顶层 `slides` -> `sections` 及新增
    `plan`），`encodeSchema(slideDeckType).cid` 必然变化，旧版 Deck
    Bundle 天然不会再匹配新版 `slides-app`，无论 `SLIDE_DECK_PROTOCOL_VERSION`
    为 `1` 还是 `2`。

### 2.3 `packages/slides-spec` 其余模块接口现状

- `src/index.ts`（`.` 入口）：导出
  `paths.ts`、`schemas.ts`、`theme.ts`、`runtime.ts` 的全部运行时函数与类型。
- `src/build.ts`（`./build` 入口）：导出
  `buildSlideTemplateModule`、`buildSlideTemplateBundle`、`assembleSelfContainedDeck`
  及对应 Options/Result 类型。
- `src/runtime.ts`：
  - `SlideRenderMeta`：`{ slideId: string; slideIndex: number; slideCount: number; deckTitle: string; templateId: string }`
  - `RenderedSlide`：`{ id: string; template: string; html: string; notes?: string }`
  - `RenderedDeckResult`：`{ sectionsHtml: string; slides: readonly RenderedSlide[]; themeCss: string; templateStyles: readonly { templateId: string; css: string }[] }`
  - `renderDeckSections(options)`：渲染
    `<section data-slide-id="..." data-template="..."><div class="ipab-slide-canvas">${innerHtml}</div>${notesHtml}</section>`，其中
    `notesHtml` 仅来自 `slide.notes`（经 `escapeHtml` 转义）。

---

## 3. 应用层（`bundles/slides-app`）全链路调研

### 3.1 数据流与分层职责

1. **Working Model & Zod Schema（`src/model.ts`）**：
   - `SlidesWorkingModel`：`{ deck: SlideDeckDocument; readonly templates: Readonly<Record<string, MountedTemplateEntry>> }`。
   - `slideDeckDocumentSchema` 当前硬编码了 `version: z.literal(1)`，与
     `SLIDE_DECK_PROTOCOL_VERSION` 存在重复定义。
   - `slidesModel`（`defineModel`）在解析时会调用 `parseSlideDeck` +
     `validateDeckSlides`。
   - `MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024`，`MAX_ASSET_FILE_BYTES = 4 * 1024 * 1024`。
2. **Format 与 Actions（`src/app.ts`）**：
   - `slideDeckFormat.load` 读取 `deck.yaml` 与 `templates/<alias>/*`，调用
     `validateDeckSlides`；`save` 仅写回 `bundle.manifest.entry`（即
     `deck.yaml`），其余挂载模板与资源文件由 `deriveBundle` 保留。
   - 现有 7 个 Actions：`readDeck`、`renderDeck`、`listTemplates`、`updateDeckMeta`、`upsertSlide`、`deleteSlide`、`reorderSlides`。
   - **现状细节**：`updateDeckMeta`
     对可选字段（`description`、`theme`、`reveal`）采用三态语义：`undefined`
     保留原值、`null` 清空、非空值覆盖；但现有 `upsertSlide` 对 `notes` 仅定义了
     `z.string().optional()`，更新已有页面时若未传 `notes` 会覆盖清空原
     `notes`。
3. **渲染与离线导出（`src/render.ts`）**：
   - `renderModelDeck` 调用 `@ipab/slides-spec` 的 `renderDeckSections` 生成
     `RenderedDeckPayload`。
   - `resolveDeckAssets` 递归扫描所有 `slide.data` 中的相对路径字符串，匹配
     `bundle.files` 并转为 `data:<mime>;base64,...` 注入 `assetMap`。
   - `buildStandaloneHtml(rendered)` 仅消费 `RenderedDeckPayload`（不含
     `plan`），内嵌轻量 JS 实现键盘翻页与 `Notes (S)` 面板，且已包含
     `if (!sections.length)` 的 `0 / 0` 空状态分支。
4. **MCP Server（`src/mcp.ts`）**：
   - 现有 8 个 Tools：`read_deck`、`list_templates`、`update_deck_meta`、`upsert_slide`、`delete_slide`、`reorder_slides`、`checkpoint_deck`、`finish_deck`。
   - 全部通过 `runTool` 包装为 JSON 文本返回，异常统一转为
     `{ isError: true, content: [{ type: "text", text: JSON.stringify({ error: message }) }] }`。
5. **Web
   RPC 与前端（`src/web.ts`、`index.html`、`src/frontend/main.ts`、`src/frontend/style.css`）**：
   - `getDeckState` 依次调用 `renderWithAssets` 与 `readDeck`，当前返回
     `RenderedDeckPayload` + `description` + `templates`（尚不包含 `sections`
     与三层 `plan`）。
   - `exportHtml` 仅调用 `renderWithAssets` + `buildStandaloneHtml`，天然不接触
     `readDeck` 返回的 `plan`。
   - 前端依赖 `reveal.js` `6.0.2`（带 `Notes` 插件），通过
     `setInterval(..., 2000)` 轮询 `getDeckState`，当
     `next.revision !== currentRevision` 时重新注入 `slidesContainer.innerHTML`
     并调用 `reveal.configure()` / `reveal.sync()` / `reveal.layout()` /
     `reveal.slide(...)`。
   - **现状缺口**：`frontend/main.ts` 当前**没有监听**
     `reveal.on("slidechanged", ...)`，HUD 仅在 `applyDeckDom`
     时更新总页数，不随翻页动态刷新当前章节或当前页上下文；且 `index.html`
     中无规划/大纲面板节点。

### 3.2 测试体系、构建命令与覆盖率门禁

- **根目录配置（`vitest.config.ts`）**：
  - 使用 V8 coverage，强制四项全局门禁
    **90%**：`branches: 90, functions: 90, lines: 90, statements: 90`。
  - 所有单元测试需带 `{ tags: ["unit"] }`；前端测试使用
    `// @vitest-environment jsdom`。
- **关键验证命令**：
  - 单包开发期验证：
    - `pnpm --filter @ipab/slides-spec build && pnpm --filter @ipab/slides-spec typecheck && pnpm --filter @ipab/slides-spec test-coverage`
    - `pnpm --filter @ipab/slides-templates build && pnpm --filter @ipab/slides-templates test-coverage`
    - `pnpm --filter @ipab/slides-app build && pnpm --filter @ipab/slides-app typecheck && pnpm --filter @ipab/slides-app test-coverage`
    - `pnpm --filter @ipab/slide-template-viewer test`（回归确认零破坏）
  - 提交前全仓门禁：`pnpm check`（含
    `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）。

---

## 4. 关键技术风险与待定设计决策（面向 `technical-spec`）

### 决策 1：协议版本号（`SLIDE_DECK_PROTOCOL_VERSION` 保持 `1` vs 升级 `2`）

| 选项           | 优点                                                                                                                                                                                         | 缺点 / 风险                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| **升级为 `2`** | 在纯 YAML 文本层即可一眼区分破坏性结构变更（`version: 2` = `sections` + `plan`）；旧 `version: 1` 文件直接给出清晰的版本不匹配错误；全仓本就需要迁移所有 fixtures/example/测试，额外成本极低 | 与 `SLIDE_TEMPLATE_PROTOCOL_VERSION = 1` 数字不同（但两者本就是独立协议）；需同步更新示例文案中的 "Open Format v1" |
| **保持为 `1`** | 保持与模板协议同号                                                                                                                                                                           | 脱离 `.bundle-type.yaml` 单独看 `deck.yaml` 时，`version: 1` 对应两套不兼容 Schema，易产生认知混淆                 |

- **调研建议**：倾向升级 `SLIDE_DECK_PROTOCOL_VERSION = 2`，并在
  `bundles/slides-app/src/model.ts` 中改用
  `z.literal(SLIDE_DECK_PROTOCOL_VERSION)` 消除硬编码。同时明确 Open
  SDK 匹配依赖
  `encodeSchema(slideDeckType).cid`，无论版本号如何，旧 Bundle 均不会误匹配新版 App。

### 决策 2：`SlideRenderMeta` 扩展字段的可选性

- **发现**：`bundles/slide-template-viewer/src/server/prepare.ts`（2 处）、`packages/slides-spec/src/build.ts`（`buildSlideTemplateBundle`
  自检 1 处）和 `bundles/slides-templates/test/templates.test.ts`
  均在**无 Deck/Section 上下文**的场景下构造 `SlideRenderMeta`。
- **调研建议**：新增的 6 个章节上下文字段（`sectionId?: string`、`sectionTitle?: string`、`sectionIndex?: number`、`sectionCount?: number`、`slideIndexInSection?: number`、`sectionSlideCount?: number`）在
  `SlideRenderMeta` 中声明为**可选属性**；`renderDeckSections`
  渲染 Deck 时始终完整填充这 6 个字段。这样既有模板、`slide-template-viewer`
  和单模板构建自检全部零破坏。

### 决策 3：0 页大纲状态（空 `sections` 或全部 `section.slides: []`）的边界行为

- **风险点**：
  1. `deck.sections` 本身是否允许为空数组 `[]`？（Schema 若不设
     `minItems: 1`，则连 0 章节的纯 Deck 级 `plan` 草案也合法；需在
     `technical-spec` 明确。）
  2. `reveal.js` `6.0.2` 在 `#slides-container` 内没有任何 `<section>` 时：
     - `reveal.initialize()`、`reveal.getIndices()`、`reveal.slide(0, 0, 0)`、`reveal.toggleOverview()`
       在无 slide DOM 时可能返回 `undefined`/空对象或内部访问 `currentSlide`
       报错；
     - 当轮询从 **0 页 -> N 页**（或 **N 页 -> 0 页**）切换时，`reveal.sync()` /
       `reveal.layout()` / `reveal.slide(0, 0, 0)`
       的时序和空态占位视图切换需严密保护。
  3. `buildStandaloneHtml` 已有 `if (!sections.length)` 的 `0 / 0`
     防护，但需确认 0 页时按下 `ArrowRight`/`ArrowLeft`/`Home`/`End`/`S`
     均不会抛错（目前 `End` 会把 `index = -1`，不过 `render()`
     第一行已早退，安全）。
- **调研建议**：在 Web
  UI 中，0 页状态下可显示独立的空大纲提示层（展示 Deck 标题、章节数、引导打开规划与大纲面板），并禁用/跳过
  `Overview (O)`、`Notes (S)` 和无意义的 `reveal.slide(...)` 调用；对
  `reveal.getIndices()` 做防御性读取（`indices?.h ?? 0`）；同时在
  `frontend.test.ts` 中覆盖 0 页初始化、0 页 -> 有页热重载、有页 ->
  0 页热重载三条路径。

### 决策 4：MCP 工具与 Actions 接口设计权衡

需在 `technical-spec` 中拍板以下细节：

1. **Section 管理的 3 个新 Action / MCP Tool**：
   - `upsert_section`：`{ id, title, description?: string | null, plan?: string | null, index?: number }`。新建时默认
     `slides: []`；更新已有章节时保留其 `slides`，`description`/`plan` 采用
     `undefined` 保留、`null` 清空、`string` 覆盖的三态语义。
   - `delete_section`：`{ id, force?: boolean }`（默认
     `force: false`，仅允许删除 `slides.length === 0`
     的空章节，非空时抛出明确错误提示需先清空页面或传 `force: true` 以防误删）。
   - `reorder_sections`：`{ ids: string[] }`（与现有 `reorder_slides`
     风格一致，要求现有 `section.id` 的精确置换）。
2. **`upsert_slide` 的 `sectionId` 与 `plan` / `notes` 语义**：
   - 新增 slide：必须提供已存在的 `sectionId`（否则报错），可选章节内 `index`。
   - 更新已有 slide：`sectionId` 可选——省略则保留在原章节，传入新 `sectionId`
     则支持跨章节移动（配合可选 `index`）。
   - `plan`（以及是否一并统一 `notes`）：建议 `plan` 支持
     `string | null | undefined`（`undefined`
     在更新已有 slide 时保留原值，`null` 显式清空）；需明确 `notes`
     是保持现状还是同步升级为三态语义（升级为三态可避免 Agent 只更新
     `data`/`plan` 时意外丢失 `notes`，且对既有测试影响可控）。
3. **`reorder_slides` 的参数形态**：
   - 方案 A（推荐，简洁清晰）：`{ sectionId: string, ids: string[] }`，对指定章节内的所有页面执行精确置换；跨章节移动已由
     `upsert_slide` 的 `sectionId` 承担。
   - 方案 B：支持传
     `{ sections: Array<{ sectionId: string, slideIds: string[] }> }`
     一次性跨章节全局重排。
   - 可在 `technical-spec`
     中权衡单一清晰契约（方案 A）与批量跨章节编排（方案 B）。
4. **`section.id` 校验规则**：
   - 建议沿用 `slide.id` 的
     `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`（允许大小写与下划线），与需求规格 3.2.1 一致。

### 决策 5：Web UI 只读「规划与大纲」面板与 Reveal.js 快捷键防冲突

- **Reveal.js 6.0.2 默认快捷键占用**：
  - `O` / `Esc`（概览）、`S`（演讲者视图）、`F`（全屏）、`B` /
    `.`（黑屏）、`?`（帮助）、`Space` / `N` / `P` / `H` / `J` / `K` / `L`
    / 方向键 / `PageUp` / `PageDown` / `Home` / `End`（导航）。
  - 注意现有 `bundles/slides-app/src/frontend/main.ts` 已绑定 `H` 键切换 HUD（未
    `preventDefault`）。
- **风险与建议**：
  - 面板快捷键切忌使用 `P`（Reveal.js 默认为上一页）或 `O`/`S`/`B`/`F`。建议在
    `technical-spec` 中确认使用不与 Reveal.js 冲突的快捷键（如 `G` 或 `Alt+P`
    / 仅使用 HUD 按钮 `Plan & Outline` + `Esc` 关闭面板，并在面板开启时拦截
    `Esc` 或避免误触发 Overview）。
  - 监听 `reveal.on("slidechanged", ...)` 实时刷新 HUD 中的当前章节标题（如
    `Section Title · 2 / 5`）以及只读面板中「当前章节 / 当前页
    `plan`」高亮区；轮询热重载后同步刷新面板内容并尽量按 `slideId`（而非仅按 `h`
    下标）保持当前浏览页面定位。
  - **覆盖率注意**：`vitest.config.ts`
    要求 90% 分支覆盖率，前端面板 DOM 渲染与交互逻辑应保持模块化、简洁、易在
    `jsdom` 下单测覆盖。

### 决策 6：`plan` 与 `notes` / Standalone HTML 的架构级隔离

- **数据路径清晰分离**：
  - `packages/slides-spec/src/runtime.ts` 的 `renderDeckSections` 永不读取
    `deck.plan`、`section.plan`、`slide.plan`，`<aside class="notes">`
    唯一数据源是 `slide.notes`。
  - `bundles/slides-app/src/render.ts` 的 `RenderedDeckPayload` 与
    `buildStandaloneHtml` 不包含任何 `plan` 字段。
  - `bundles/slides-app/src/web.ts` 的 `getDeckState` 通过 `readDeck` 获取
    `deck.plan` 与各 `section`（含
    `id`、`title`、`description`、`plan`、以及其下各 slide 的
    `id`、`template`、`plan`、`globalSlideIndex`）封装为只读大纲结构下发给 Web
    UI，而 `exportHtml` 仅调用 `renderWithAssets` +
    `buildStandaloneHtml`，从类型与数据流层面彻底杜绝 `plan` 泄漏到外发 HTML。

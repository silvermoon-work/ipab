# 技术规格：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

> Idea: `202612031248bbe7` (`slides-sections-and-notes`)  
> 阶段: `technical-spec`  
> 上游依据: `requirements/Spec.md`、`research-scope/Spec.md`

---

## 1. 核心架构决策总览

| 决策项                | 选定方案                                                                               | 理由与约束                                                                                                                                                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 协议版本              | `SLIDE_DECK_PROTOCOL_VERSION = 2 as const`；`SLIDE_TEMPLATE_PROTOCOL_VERSION` 保持 `1` | 顶层 `slides` 移除并替换为 `sections` 属于破坏性结构升级，升为 `version: 2` 在纯 YAML 文本层即可一目了然区分；同时消除 `slides-app/src/model.ts` 中 `z.literal(1)` 硬编码，统一引用 `SLIDE_DECK_PROTOCOL_VERSION`。Open SDK 仍按 `encodeSchema(slideDeckType).cid` 精确匹配 |
| 顶层结构              | 统一为 `Deck -> sections -> slides`，禁止顶层 `slides`                                 | 支持空 `sections: []` 及空 `section.slides: []`，无条件支撑“先搭章节与 `plan`、再细化页面”的渐进式工作流                                                                                                                                                                    |
| 唯一性规则            | `section.id` 在 Deck 内唯一；`slide.id` 跨所有章节**全局唯一**                         | 标识符正则统一沿用 `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`；全局唯一的 `slide.id` 保证 `delete_slide` / `upsert_slide` / DOM `data-slide-id` / 热重载锚定无歧义                                                                                                                  |
| 规划字段              | Deck / Section / Slide 三层均提供可选 `plan?: string`                                  | 与单页演讲者提词 `notes?: string` 语义完全分离；类型与数据流上 `renderDeckSections` 与 `buildStandaloneHtml` 绝不读取 `plan`                                                                                                                                                |
| 模板元数据兼容        | `SlideRenderMeta` 新增 6 个**可选**章节字段                                            | `renderDeckSections` 始终填充；`slide-template-viewer`、`buildSlideTemplateBundle` 与 5 个 Starter 模板零改动兼容                                                                                                                                                           |
| 渲染布局              | 一维线性放映 + `<section>` 章节属性标注                                                | 保持 `← / →` 顺畅翻页不漏页，不引入 Reveal.js 二维垂直栈，不自动生成隐式过渡页                                                                                                                                                                                              |
| Web UI 规划与大纲面板 | 默认收起的只读抽屉 `#plan-panel`，HUD 按钮 `#btn-plan` 开关，打开时 `Escape` 关闭      | 不绑定 `P`/`O`/`S`/`B`/`F` 等 Reveal.js 键位避免冲突；纯 DOM `textContent` 渲染防 XSS；完整展示空章节与三层 `plan`                                                                                                                                                          |

---

## 2. `packages/slides-spec` 详细设计

### 2.1 类型与 Schema（`packages/slides-spec/src/schemas.ts`）

#### 2.1.1 协议常量与 TypeScript 接口

```ts
export const SLIDE_TEMPLATE_PROTOCOL_VERSION = 1 as const;
export const SLIDE_DECK_PROTOCOL_VERSION = 2 as const;

export interface SlideDeckItem {
  readonly id: string;
  readonly template: string;
  readonly notes?: string;
  readonly plan?: string;
  readonly data: unknown;
}

export interface SlideDeckSection {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly plan?: string;
  readonly slides: readonly SlideDeckItem[];
}

export interface SlideDeckDocument {
  readonly version: typeof SLIDE_DECK_PROTOCOL_VERSION;
  readonly title: string;
  readonly description?: string;
  readonly plan?: string;
  readonly theme?: Partial<SlideThemeTokens>;
  readonly reveal?: SlideRevealConfig;
  readonly sections: readonly SlideDeckSection[];
}
```

#### 2.1.2 JSON Schema（Draft 2020-12，`slideDeckSchema`）

- 顶层 `type: "object"`, `additionalProperties: false`,
  `required: ["version", "title", "sections"]`。
- 顶层 `properties`：
  - `version`: `{ const: SLIDE_DECK_PROTOCOL_VERSION }`（即 `2`）
  - `title`: `{ type: "string", minLength: 1 }`
  - `description`: `{ type: "string" }`
  - `plan`: `{ type: "string" }`
  - `theme`: 与现有定义一致
  - `reveal`: 与现有定义一致
  - `sections`:
    ```ts
    {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "slides"],
        properties: {
          id: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$" },
          title: { type: "string", minLength: 1 },
          description: { type: "string" },
          plan: { type: "string" },
          slides: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "template", "data"],
              properties: {
                id: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$" },
                template: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,63}$" },
                notes: { type: "string" },
                plan: { type: "string" },
                data: {},
              },
            },
          },
        },
      },
    }
    ```
- `sections` 与 `section.slides` 均不设 `minItems`，允许空数组 `[]`。
- 顶层不再包含 `slides` 字段；任何传入顶层 `slides` 的文档将被
  `additionalProperties: false` 与 `required: ["sections"]` 严格拒绝。

#### 2.1.3 校验与辅助函数

- `parseSlideDeck(input: unknown): SlideDeckDocument`：
  1. `decodeInput(input)` 解码 YAML 字符串 / UTF-8 `Uint8Array` / 对象。
  2. 执行 `validateDeckDocument(value)`，失败抛出
     `Invalid slide deck document: ${formatAjvErrors(...)}`。
  3. 遍历 `deck.sections` 校验唯一性：
     - `seenSectionIds` 检查重复
       `section.id`，重复抛出：`Invalid slide deck document: duplicate section id "${section.id}"`。
     - `seenSlideIds` 跨所有章节检查重复
       `slide.id`，重复抛出：`Invalid slide deck document: duplicate slide id "${slide.id}"`。
- 新增并导出纯函数
  `flattenDeckSlides(deck: SlideDeckDocument): readonly FlattenedDeckSlide[]`（放在
  `schemas.ts` 或 `runtime.ts` 并从 `index.ts` 导出）：
  ```ts
  export interface FlattenedDeckSlide {
    readonly slide: SlideDeckItem;
    readonly section: SlideDeckSection;
    readonly slideIndex: number;
    readonly slideCount: number;
    readonly sectionIndex: number;
    readonly sectionCount: number;
    readonly slideIndexInSection: number;
    readonly sectionSlideCount: number;
  }
  ```
  统一供
  `renderDeckSections`、`assembleSelfContainedDeck`、`validateDeckSlides`、`resolveDeckAssets`
  复用，消除各处重复双层循环。
- `stringifySlideDeck(deck: SlideDeckDocument): string`：保持
  `stringifyYaml(deck)`，确保 `sections` 与三层 `plan` 往返无损。

### 2.2 渲染契约（`packages/slides-spec/src/runtime.ts`）

#### 2.2.1 `SlideRenderMeta` 与 `RenderedSlide`

```ts
export interface SlideRenderMeta {
  readonly slideId: string;
  readonly slideIndex: number;
  readonly slideCount: number;
  readonly deckTitle: string;
  readonly templateId: string;
  readonly sectionId?: string;
  readonly sectionTitle?: string;
  readonly sectionIndex?: number;
  readonly sectionCount?: number;
  readonly slideIndexInSection?: number;
  readonly sectionSlideCount?: number;
}

export interface RenderedSlide {
  readonly id: string;
  readonly template: string;
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly html: string;
  readonly notes?: string;
}
```

- 6 个章节字段在 `SlideRenderMeta` 中为**可选**，以保证
  `slide-template-viewer`、`buildSlideTemplateBundle` 与 `slides-templates`
  单元测试中的单模板渲染无需改动。
- `renderDeckSections` 在渲染 Deck 时始终完整填入这 6 个字段。

#### 2.2.2 `renderDeckSections` 行为与隔离保证

- 通过 `flattenDeckSlides(deck)` 线性遍历全部页面。
- 每页输出：
  ```html
  <section
    data-slide-id="${escapeHtml(slide.id)}"
    data-template="${escapeHtml(slide.template)}"
    data-section-id="${escapeHtml(section.id)}"
    data-section-title="${escapeHtml(section.title)}"
  >
    <div class="ipab-slide-canvas">${innerHtml}</div>
    ${notesHtml}
  </section>
  ```
- `notesHtml` 仅在 `slide.notes !== undefined` 时生成
  `<aside class="notes">${escapeHtml(slide.notes)}</aside>`；**绝不读取或输出
  `deck.plan`、`section.plan`、`slide.plan`**。
- **0 页大纲状态**（`deck.sections` 为空或所有 `section.slides` 均为空）：
  - `sectionsHtml`: `""`
  - `slides`: `[]`
  - `templateStyles`: `[]`
  - `themeCss`: 正常调用 `buildThemeCss(deck.theme)` 生成。

### 2.3 打包组装与导出（`packages/slides-spec/src/build.ts` & `src/index.ts`）

- `assembleSelfContainedDeck`：改为遍历 `flattenDeckSlides(deck)`，对每页校验
  `mountedManifests.get(slide.template)` 与
  `validateSlideData(templateManifest, slide.data)`；0 页大纲状态下无需挂载任何模板亦可合法打包（但若已挂载模板仍正常复制并校验）。
- `src/index.ts`：补充导出 `SlideDeckSection`、`FlattenedDeckSlide` 类型与
  `flattenDeckSlides` 函数。

---

## 3. `bundles/slides-app` 详细设计

### 3.1 Working Model 与 Zod Schema（`bundles/slides-app/src/model.ts`）

- 引入 `SLIDE_DECK_PROTOCOL_VERSION` 与 `flattenDeckSlides`（来自
  `@ipab/slides-spec`），消除 `version: z.literal(1)` 硬编码，改为
  `version: z.literal(SLIDE_DECK_PROTOCOL_VERSION)`。
- 新增/更新模型 Schema（全部保持 `.strict()`）：
  - `slideDeckItemSchema`：增加 `plan: z.string().optional()`。
  - `slideDeckSectionSchema`：
    ```ts
    export const slideDeckSectionSchema = z
      .object({
        id: z.string().min(1),
        title: z.string().min(1),
        description: z.string().optional(),
        plan: z.string().optional(),
        slides: z.array(slideDeckItemSchema).readonly(),
      })
      .strict();
    ```
  - `slideDeckDocumentSchema`：增加 `plan: z.string().optional()`，将 `slides`
    替换为 `sections: z.array(slideDeckSectionSchema).readonly()`。
  - `renderedSlideSchema`：增加 `sectionId: z.string().min(1)` 与
    `sectionTitle: z.string().min(1)`（**不包含 `plan`**）。
- 新增/更新 Action 输入 Schema（全部 `.strict()`）：
  - `updateDeckMetaInputSchema`：新增 `plan: z.string().nullable().optional()`。
  - `upsertSectionInputSchema`：
    ```ts
    export const upsertSectionInputSchema = z
      .object({
        id: z.string().min(1),
        title: z.string().min(1),
        description: z.string().nullable().optional(),
        plan: z.string().nullable().optional(),
        index: z.number().int().min(0).optional(),
      })
      .strict();
    ```
  - `deleteSectionInputSchema`：
    ```ts
    export const deleteSectionInputSchema = z
      .object({
        id: z.string().min(1),
        force: z.boolean().optional(),
      })
      .strict();
    ```
  - `reorderSectionsInputSchema`：
    ```ts
    export const reorderSectionsInputSchema = z
      .object({
        ids: z.array(z.string().min(1)),
      })
      .strict();
    ```
  - `upsertSlideInputSchema`：
    ```ts
    export const upsertSlideInputSchema = z
      .object({
        id: z.string().min(1),
        sectionId: z.string().min(1).optional(),
        template: z.string().min(1),
        notes: z.string().nullable().optional(),
        plan: z.string().nullable().optional(),
        data: z.unknown(),
        index: z.number().int().min(0).optional(),
      })
      .strict();
    ```
  - `reorderSlidesInputSchema`：
    ```ts
    export const reorderSlidesInputSchema = z
      .object({
        sectionId: z.string().min(1),
        ids: z.array(z.string().min(1)),
      })
      .strict();
    ```
- `validateDeckSlides(deck, templates)`：改为遍历 `flattenDeckSlides(deck)`
  逐页校验挂载模板与 `validateSlideData`。
- 抽离可复用的纯函数工具（便于单测与覆盖率）：
  - `resolveOptionalField(current: string | undefined, patch: string | null | undefined): string | undefined`：统一处理
    `undefined` 保留、`null` 清空、`string` 覆盖的三态语义。
  - `applyExactPermutation<T extends { readonly id: string }>(items: readonly T[], ids: readonly string[], label: string): T[]`：统一用于
    `reorderSections` 与 `reorderSlides` 的精确置换校验与重排，避免重复分支。

### 3.2 Actions 精确语义（`bundles/slides-app/src/app.ts`）

所有 write Action 修改后均通过 `parseSlideDeck(...)` 二次校验并写回
`model.deck`，返回最新的 `SlideDeckDocument`。

1. **`updateDeckMeta`**：
   - `plan` 与 `description` 一致，使用
     `resolveOptionalField(current.plan, input.plan)`；`sections` 保持
     `current.sections`。
2. **`upsertSection`**（新增）：
   - 若 `input.id` 对应章节已存在：
     - 保留其原有 `slides`；
     - `title` 更新为 `input.title`；
     - `description` / `plan` 使用 `resolveOptionalField` 三态更新；
     - 若 `input.index !== undefined`，先从原位置移除再插入
       `Math.min(input.index, sections.length)`。
   - 若 `input.id` 不存在：
     - 创建新章节，默认 `slides: []`，仅在 `description` / `plan` 为 `string`
       时写入字段；
     - 若 `input.index !== undefined` 插入
       `Math.min(input.index, sections.length)`，否则追加到末尾。
3. **`deleteSection`**（新增）：
   - 找不到 `input.id` 抛出 `Section "${input.id}" not found`。
   - 若 `section.slides.length > 0 && input.force !== true`，抛出
     `Section "${input.id}" is not empty (${section.slides.length} slides); pass force: true to delete it and its slides`。
   - 删除该章节后通过 `parseSlideDeck` 校验并保存。
4. **`reorderSections`**（新增）：
   - 调用
     `applyExactPermutation(model.deck.sections, input.ids, "section")`，校验长度匹配、无重复 ID、无未知 ID，按新序保存。
5. **`upsertSlide`**（适配章节与三态备注）：
   - 校验 `model.templates[input.template]` 存在且 `validateSlideData` 通过。
   - 跨章节查找是否已存在 `slide.id === input.id`：
     - **更新已有页面**：
       - 目标章节 ID：`targetSectionId = input.sectionId ?? existingSection.id`；若目标章节不存在则抛错
         `Section "${targetSectionId}" not found`。
       - `notes` / `plan` 均使用
         `resolveOptionalField(existingSlide.notes, input.notes)` 与
         `resolveOptionalField(existingSlide.plan, input.plan)`（避免仅修改
         `data` 或 `plan` 时误清 `notes`）。
       - 若留在原章节：未指定 `index` 原地替换；指定 `index` 移至该章节内
         `Math.min(input.index, targetSlides.length)`。
       - 若跨章节移动：从原章节移除，在目标章节中按
         `index`（未指定则追加至末尾）插入。
     - **新增页面**：
       - 必须提供 `input.sectionId`，否则抛错
         `sectionId is required when creating a new slide "${input.id}"`。
       - 目标章节不存在抛错 `Section "${input.sectionId}" not found`。
       - `notes` / `plan` 为 `string` 时写入，为 `undefined` / `null` 时省略。
       - 按 `index`（未指定则追加至目标章节末尾）插入。
6. **`deleteSlide`**（适配章节）：
   - 跨所有章节查找 `slide.id === input.id`，未找到抛错
     `Slide "${input.id}" not found`；找到后从所属章节的 `slides`
     中移除（即使该章节变为空数组 `[]` 也保留该章节）。
7. **`reorderSlides`**（适配章节内重排）：
   - 查找 `input.sectionId`，未找到抛错
     `Section "${input.sectionId}" not found`。
   - 调用 `applyExactPermutation(section.slides, input.ids, "slide")`
     重排该章节内页面并保存。
8. **`slidesEditor`**：注册全部 10 个 Actions（原有 7 个 +
   `upsertSection`、`deleteSection`、`reorderSections`）。

### 3.3 MCP Tools（`bundles/slides-app/src/mcp.ts`）

在现有 8 个 Tools 基础上新增 3 个 Section 工具，并更新相关工具的 `inputSchema`
与 `description`（共 11 个 Tools）：

| Tool 名            | 映射 Action / 会话方法 | Annotations          | 说明                                                                              |
| ------------------ | ---------------------- | -------------------- | --------------------------------------------------------------------------------- |
| `read_deck`        | `readDeck`             | readOnly, idempotent | 返回完整 `deck`（含 `sections` 与三层 `plan`）和 `templates`                      |
| `list_templates`   | `listTemplates`        | readOnly, idempotent | 不变                                                                              |
| `update_deck_meta` | `updateDeckMeta`       | write, idempotent    | 支持更新/清空 Deck 级 `plan` 及 `title`/`description`/`theme`/`reveal`            |
| `upsert_section`   | `upsertSection`        | write, idempotent    | **新增**：创建（默认空 `slides: []`）或更新章节标题、`description`、`plan` 与位置 |
| `delete_section`   | `deleteSection`        | write, destructive   | **新增**：删除章节（默认仅允许删空章节，传 `force: true` 可级联删除）             |
| `reorder_sections` | `reorderSections`      | write, idempotent    | **新增**：按精确置换重排所有章节                                                  |
| `upsert_slide`     | `upsertSlide`          | write, idempotent    | 适配 `sectionId`（新建必填、更新可选支持跨章移动）与三态 `notes`/`plan`           |
| `delete_slide`     | `deleteSlide`          | write, destructive   | 按全局唯一 `slide.id` 删除页面                                                    |
| `reorder_slides`   | `reorderSlides`        | write, idempotent    | 按 `sectionId` 与该章节内 `ids` 精确置换重排页面                                  |
| `checkpoint_deck`  | `session.checkpoint`   | write, idempotent    | 不变                                                                              |
| `finish_deck`      | `session.finish`       | write, idempotent    | 不变                                                                              |

### 3.4 渲染与 Standalone HTML 隔离（`bundles/slides-app/src/render.ts`）

- `RenderedDeckPayload.slides` 每项新增 `sectionId: string` 与
  `sectionTitle: string`（严禁包含 `plan`）。
- `resolveDeckAssets`：遍历 `flattenDeckSlides(model.deck)` 收集 `slide.data`
  中的资源路径；0 页大纲状态下直接返回 `{}`。
- `buildStandaloneHtml(rendered)`：
  - 仅消费
    `RenderedDeckPayload`，从类型签名与运行时数据流上保证**绝对不含**任何层级的
    `plan`。
  - 0 页大纲状态下维持 `0 / 0`、空进度条、无报错行为。

### 3.5 Web RPC 契约（`bundles/slides-app/src/web.ts`）

- 定义只读大纲/规划响应 Schema（仅用于 `getDeckState`，不用于 `exportHtml`）：
  ```ts
  const deckOutlineSlideSchema = z
    .object({
      id: z.string().min(1),
      template: z.string().min(1),
      plan: z.string().optional(),
      globalIndex: z.number().int().nonnegative(),
    })
    .strict();

  const deckOutlineSectionSchema = z
    .object({
      id: z.string().min(1),
      title: z.string().min(1),
      description: z.string().optional(),
      plan: z.string().optional(),
      slides: z.array(deckOutlineSlideSchema),
    })
    .strict();

  const deckStateResponseSchema = renderDeckOutputSchema
    .extend({
      description: z.string().optional(),
      plan: z.string().optional(),
      sections: z.array(deckOutlineSectionSchema),
      templates: z.array(templateSummarySchema),
    })
    .strict();
  ```
- `getDeckState` 根据 `read.deck.sections` 计算每页递增的 `globalIndex`（空章节
  `slides: []` 完整保留），并附带 `read.deck.plan` 返回。
- `exportHtml` 仅调用 `renderWithAssets(signal)` ->
  `buildStandaloneHtml(rendered)`，不读取 `readDeck`，不传递 `plan`。

### 3.6 Web UI 详细设计（`index.html`, `src/frontend/main.ts`, `src/frontend/style.css`）

#### 3.6.1 DOM 结构增量（`index.html`）

1. **HUD 左侧（`.slides-hud-left`）**：
   - 新增
     `<span id="hud-section" class="hud-badge" hidden></span>`，用于展示当前所处章节标题（有页时展示当前页所属
     `sectionTitle`；0 页时展示章节计数如 `2 sections`）。
2. **HUD 操作区（`.slides-hud-actions`）**：
   - 在 `Notes (S)` 旁新增独立按钮
     `<button type="button" id="btn-plan" title="Toggle deck plan & outline">Plan &amp; Outline</button>`（明确与
     `Notes (S)` 视觉与文案区分）。
3. **空大纲占位视图**：
   - 在 `#reveal-root` 同级增加
     `<section id="empty-deck-view" class="empty-deck-view" hidden>`（包含标题、摘要文本与一个直接打开规划与大纲面板的按钮
     `#btn-empty-open-plan`），当 `state.slides.length === 0`
     时显示此视图并隐藏/不操控 Reveal 翻页。
4. **只读「规划与大纲」面板（默认 `hidden`）**：
   - 新增
     `<aside id="plan-panel" class="plan-panel" aria-label="Deck plan and outline" hidden>`：
     - 顶栏：标题 `Plan & Outline` + 关闭按钮 `#btn-close-plan`；
     - 内容容器 `#plan-panel-body`：由纯 DOM API（`document.createElement` +
       `textContent`）渲染，绝不使用 `innerHTML` 拼接用户文本：
       - **Deck Plan 区块**：展示 `state.plan`（若为空则显示柔和提示
         `No deck-level plan yet.`）。
       - **Sections Outline 区块**：按顺序渲染每个 `section`：
         - 章节头（若该章节有页则可点击跳至该章首页
           `section.slides[0].globalIndex`；若为空章节显示 `0 slides`
           徽标且不可跳转）；
         - 若当前页属于该章节，附加 `.is-current` 高亮样式；
         - 展示 `section.description` 与 `section.plan`（若有）；
         - 展示章节内每页条目（`slide.id`、`slide.template`
           徽标、`slide.plan`；当前页附加 `.is-current` 高亮；点击条目调用
           `navigateToSlide(slide.globalIndex)`）。

#### 3.6.2 交互、快捷键与 Reveal.js 状态同步（`src/frontend/main.ts`）

- **快捷键策略（严防与 Reveal.js 冲突）**：
  - 不绑定 `P`/`O`/`S`/`B`/`F` 等 Reveal.js 已有键位；通过 HUD 按钮
    `#btn-plan`（以及空态按钮 `#btn-empty-open-plan`）开关面板。
  - 当 `#plan-panel` 处于打开状态且按下 `Escape` 时：关闭面板，调用
    `event.preventDefault()` 与
    `event.stopImmediatePropagation()`（在捕获阶段监听），避免误触发 Reveal.js 的
    `Overview` 切换。
  - 原有 `H` 键切换 HUD 行为保留。
- **0 页大纲状态保护**：
  - 当 `state.slides.length === 0` 时：
    - 显示 `#empty-deck-view`，隐藏 `#reveal-root`；
    - 禁用 `#btn-overview` 与 `#btn-notes`（`disabled = true`）；
    - `#hud-section` 显示
      `${state.sections.length} ${state.sections.length === 1 ? "section" : "sections"}`（当
      `sections.length > 0` 时，否则显示 `0 sections`）；
    - 绝不调用 `reveal.slide(...)`、`reveal.toggleOverview()` 或
      `notesPlugin.open()`。
  - 当 `state.slides.length > 0` 时：
    - 隐藏 `#empty-deck-view`，显示 `#reveal-root`；
    - 启用 `#btn-overview` 与 `#btn-notes`；
    - 通过当前线性索引 `activeSlideIndex` 查找
      `state.slides[activeSlideIndex]`，更新 `#hud-section` 文本为
      `slide.sectionTitle` 并刷新 `#plan-panel` 的当前章节/当前页高亮。
- **事件监听与热重载定位**：
  - 初始化后注册
    `reveal.on?.("slidechanged", onSlideChanged)`（兼容测试 mock，在 `destroy()`
    中调用 `reveal.off?.("slidechanged", onSlideChanged)` 清理）。
  - 维护 `currentSlideId: string | undefined` 与 `currentSlideIndex: number`：
    - `pollOnce` 检测到 `next.revision !== currentRevision` 时：
      - 若先前有页，优先在 `next.slides` 中查找同名 `currentSlideId`
        的新下标；若该页被删则退回
        `Math.min(prevIndex, next.slides.length - 1)`；
      - 若从 **0 页 -> N 页**：目标下标为 `0`，执行 `applyDeckDom(next)` ->
        `reveal.configure(...)` -> `reveal.sync()` -> `reveal.layout()` ->
        `reveal.slide(0, 0, 0)`；
      - 若从 **N 页 -> 0 页**：执行 `applyDeckDom(next)` ->
        `reveal.configure(...)` -> `reveal.sync()`，重置
        `currentSlideId = undefined`、`currentSlideIndex = 0`，不调用
        `reveal.slide(...)`。
- **可测试性与 90% 覆盖率设计**：
  - 将大纲 DOM 构建（`renderPlanPanelContent`）、当前页/章节索引解析（`resolveActiveSlideIndex`）抽离为清晰辅助函数，减少冗余防御分支，确保
    `bundles/slides-app/test/frontend.test.ts` 在 `jsdom`
    下完整覆盖 0 页初始化、章节 HUD 刷新、面板开关与 `Escape`
    关闭、点击跳转、以及 `0 -> N` / `N -> 0` / `slideId` 保活热重载分支。

---

## 4. 仓库迁移清单与非破坏性边界

1. **`packages/slides-spec`**：
   - 修改：`src/schemas.ts`、`src/runtime.ts`、`src/build.ts`、`src/index.ts`。
   - 迁移与扩充测试：`test/schemas.test.ts`、`test/runtime.test.ts`、`test/build.test.ts`。
2. **`bundles/slides-app`**：
   - 修改：`src/model.ts`、`src/app.ts`、`src/render.ts`、`src/mcp.ts`、`src/web.ts`、`index.html`、`src/frontend/main.ts`、`src/frontend/style.css`、`README.md`。
   - 迁移与扩充测试：`test/fixtures.ts`、`test/app.test.ts`、`test/interfaces.test.ts`、`test/frontend.test.ts`。
3. **`bundles/slides-templates`**：
   - 迁移 `example/deck.yaml` 为 `version: 2` + `sections` 结构，并加入 Deck /
     Section / Slide 级 `plan` 示例（同时更新封面的 `Open Format v2`
     标牌文本）。
   - 迁移 `test/templates.test.ts` 中 `example-deck` 的 `deck.slides` 断言为
     `deck.sections` 遍历。
4. **保持零改动（仅回归验证）**：
   - `bundles/slide-template-viewer/**`
   - `bundles/slides-templates/src/templates/**`、`bundles/slides-templates/scripts/build.mjs`
   - `packages/slides-spec/src/{paths,theme}.ts`
   - `packages/open-sdk/**`、`apps/cli/**`、`skills/ipab/**`

---

## 5. 关键风险与缓解措施

| 风险                                                                 | 缓解措施                                                                                                                                                             |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reveal.js` 6.0.2 在 0 页 DOM 下调用 `getIndices()` / `slide()` 抛错 | 0 页时隐藏 `#reveal-root`、展示 `#empty-deck-view`、禁用 Overview/Notes 按钮并跳过 `reveal.slide()`；读取 `reveal.getIndices()` 时安全兜底                           |
| `plan` 意外泄漏到演讲者视图或 Standalone HTML                        | 架构级隔离：`renderDeckSections`、`RenderedDeckPayload`、`buildStandaloneHtml` 与 `exportHtml` 的输入输出类型均不含 `plan`，并由单测断言 HTML 不包含任何 `plan` 文本 |
| 面板渲染 `plan` / `title` 时引入 XSS                                 | 全程使用 `document.createElement` 与 `textContent` 构建大纲面板 DOM，严禁将用户文本拼入 `innerHTML`                                                                  |
| 90% 全局分支覆盖率门禁未达标                                         | 抽离 `resolveOptionalField`、`applyExactPermutation`、`flattenDeckSlides` 等共享纯函数，避免重复条件分支，并在 `test-scope` / `test-spec` 中规划完整分支用例         |

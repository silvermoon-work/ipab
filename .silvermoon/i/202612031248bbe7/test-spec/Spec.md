# 测试规格：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

> Idea: `202612031248bbe7` (`slides-sections-and-notes`)  
> 阶段: `test-spec`  
> 上游依据: `technical-spec/Spec.md`、`test-scope/Spec.md`

---

## 1. 测试组织与通用约定

### 1.1 运行环境与标签约束
- **Vitest 套件标签**：所有测试文件的 `describe(...)` 均须显式声明 `{ tags: ["unit"] }`。
- **前端测试环境**：`bundles/slides-app/test/frontend.test.ts` 文件顶部保留 `// @vitest-environment jsdom`，使用 `vi.useFakeTimers()`、真实 `bundles/slides-app/index.html` 与 `createMockReveal`（补充 `on` / `off` 事件监听模拟）。
- **覆盖率门禁**：根 `vitest.config.ts`（`provider: "v8"`）强制 `branches >= 90`、`functions >= 90`、`lines >= 90`、`statements >= 90`，覆盖全部受改动包 `src/**/*.{ts,tsx,mjs}`。

### 1.2 标准化隔离哨兵常量
凡涉及 `plan` / `notes` 隔离断言的用例，统一植入以下 3 个全局唯一哨兵字符串（可在测试文件顶部或 `bundles/slides-app/test/fixtures.ts` 导出复用）：
- `DECK_PLAN_SENTINEL = "DECK_PLAN_SENTINEL_DO_NOT_RENDER"`
- `SECTION_PLAN_SENTINEL = "SECTION_PLAN_SENTINEL_DO_NOT_RENDER"`
- `SLIDE_PLAN_SENTINEL = "SLIDE_PLAN_SENTINEL_DO_NOT_RENDER"`

隔离断言统一要求：
1. `sectionsHtml`、`RenderedSlide` 对象、`RenderedDeckPayload` JSON、`buildStandaloneHtml(...)` 与 `exportHtml` 返回的 `html` 均**不得包含**上述 3 个哨兵；
2. 演讲者提词 `<aside class="notes">...</aside>` 仅包含 `slide.notes`（经 HTML 转义）。

---

## 2. `bundles/slides-app/test/fixtures.ts` 改造方案

在保留 `HERO_TEMPLATE_*`、`BULLETS_TEMPLATE_*`、`SAMPLE_SVG`、`bytesStream`、`createSampleFiles`、`createMemoryBundle`、`createMemoryStorage` 既有导出的基础上，做如下改造：

1. **导出三层哨兵常量**：
   - `DECK_PLAN_SENTINEL`、`SECTION_PLAN_SENTINEL`、`SLIDE_PLAN_SENTINEL`。
2. **升级主样例 `createSampleDeck(): SlideDeckDocument`**：
   - `version` 从硬编码 `1` 改为 `SLIDE_DECK_PROTOCOL_VERSION`（即 `2`）；
   - 增加 Deck 级 `plan: \`Overall arc: ${DECK_PLAN_SENTINEL}\``；
   - 将顶层 `slides` 替换为 2 个 `sections`：
     - `sec-intro`（`title: "Introduction"`，`description: "Context and agenda"`，`plan: \`Opening plan: ${SECTION_PLAN_SENTINEL}\``）：
       - `cover`（`template: "title-hero"`，`notes: "Welcome everyone to the review."`，`plan: \`Cover plan: ${SLIDE_PLAN_SENTINEL}\``，`data: { headline: "Quarterly Architecture Review", subtitle: "Self-contained HTML slides", logo: "./assets/logo.svg" }`）
       - `agenda`（`template: "bullet-list"`，`data: { heading: "Agenda", items: ["Format design", "MCP collaboration", "Offline export"] }`）
     - `sec-deep-dive`（`title: "Deep Dive"`，`description: "Upcoming technical details"`，`plan: "Draft architecture deep dive"`，`slides: []`）——**主样例自带 1 个非空章节 + 1 个空章节**，既保持既有 2 页渲染基线（`cover`、`agenda`），又天然覆盖空章节在 `readDeck`、`getDeckState`、`renderDeck` 与热重载中的行为。
3. **新增 0 页大纲 Fixtures**：
   - `createOutlineOnlyDeck(): SlideDeckDocument`：`version: SLIDE_DECK_PROTOCOL_VERSION`，包含 `plan: DECK_PLAN_SENTINEL` 与 2 个空章节（`sec-opening` 与 `sec-roadmap`，均 `slides: []` 且含 `description` / `plan`），总页数为 `0`。
   - `createEmptySectionsDeck(): SlideDeckDocument`：`version: SLIDE_DECK_PROTOCOL_VERSION`，`plan: "Empty deck plan"`，`sections: []`，总页数为 `0`。
4. **保持存储与文件工厂兼容**：
   - `createSampleFiles(deck = createSampleDeck())` 与 `createMemoryStorage(initialFiles = createSampleFiles())` 签名不变，允许按需传入 `createOutlineOnlyDeck()` 或 `createEmptySectionsDeck()` 构造 0 页大纲会话。

---

## 3. 详细测试用例规格

### 3.1 协议 Schema、唯一性与序列化（`packages/slides-spec/test/schemas.test.ts`）

> 目标文件：`packages/slides-spec/test/schemas.test.ts`  
> 目标套件：`describe("slide template and deck schemas", { tags: ["unit"] }, ...)`（新增 `describe("flattenDeckSlides", { tags: ["unit"] }, ...)`）

| 用例编号 | `test-scope` | 测试目标 | 输入数据 / 前置 Fixture | 操作步骤 | 预期断言 |
| --- | --- | --- | --- | --- | --- |
| `TS-SC-01` | `SC-01` | 合法 `version: 2` 文档解析与协议常量 | 升级后的 `validDeck()`：`version: SLIDE_DECK_PROTOCOL_VERSION`，含 `description`、`plan: DECK_PLAN_SENTINEL`，2 个章节（`sec-intro` 含 `description`、`plan: SECTION_PLAN_SENTINEL` 与 2 页含 `notes`/`plan: SLIDE_PLAN_SENTINEL`；`sec-wrap` 含 1 页） | 1. 分别以对象、`stringifySlideDeck(deck)` YAML 字符串、`TextEncoder` `Uint8Array` 调用 `parseSlideDeck`；2. 读取协议版本常量 | 1. `SLIDE_DECK_PROTOCOL_VERSION === 2`、`SLIDE_TEMPLATE_PROTOCOL_VERSION === 1`；2. 三种输入解析结果均 `toEqual(deck)`；3. 三层 `plan` 与 `sections` 完整保留 |
| `TS-SC-02` | `SC-02` | 空大纲合法态（0 章节 / 单空章节 / 多空章节） | ① `{ version: 2, title: "Empty", sections: [] }`；② `{ version: 2, title: "One Empty", plan: "Draft", sections: [{ id: "s1", title: "Opening", slides: [] }] }`；③ 含 2 个 `slides: []` 章节的文档 | 依次调用 `parseSlideDeck(...)` | 三种空大纲文档均解析成功且不抛错，`sections` 长度分别为 `0`、`1`、`2`，总页数均为 `0` |
| `TS-SC-03` | `SC-03` | 破坏性升级拒绝旧版 `version: 1` 与顶层 `slides` | ① `{ ...validDeck(), version: 1 }`；② `{ version: 2, title: "Legacy", slides: [] }`（缺 `sections` 且含顶层 `slides`）；③ `{ ...validDeck(), slides: [] }`（同时存在 `sections` 与顶层 `slides`） | 依次调用 `parseSlideDeck(...)` | 全部抛出匹配 `/Invalid slide deck document/` 的错误；②/③ 错误信息体现非法附加属性或缺失 `sections` |
| `TS-SC-04` | `SC-04` | 严格字段与格式校验（Deck/Section/Slide 三层） | ① Deck 顶层含未声明字段 `extra: true`；② Section 含未声明字段 `extra: 1`；③ Slide 含未声明字段 `extra: "x"`；④ 非法 `section.id: "Bad Section"`；⑤ 空 `section.title: ""`；⑥ 非法 `slide.id: "bad/id"`；⑦ 非法 `slide.template: "Bad_Tpl"`；⑧ 非法 `reveal.transition: "warp"` | 依次调用 `parseSlideDeck(...)` | 8 组非法输入全部抛出匹配 `/Invalid slide deck document/` 的错误 |
| `TS-SC-05` | `SC-05` | `section.id` 唯一性与 `slide.id` 跨章全局唯一性 | ① 两个章节共享 `id: "dup-sec"`；② 同章节内两页共享 `id: "dup-slide"`；③ `sec-a` 与 `sec-b` 跨章节各含一页 `id: "cross-dup"` | 依次调用 `parseSlideDeck(...)` | ① 抛出 `Invalid slide deck document: duplicate section id "dup-sec"`；② 抛出 `Invalid slide deck document: duplicate slide id "dup-slide"`；③ 抛出 `Invalid slide deck document: duplicate slide id "cross-dup"` |
| `TS-SC-06` | `SC-06` | YAML 往返无损序列化（含空章节与多行 `plan`） | 包含多行 `deck.plan`（`"Line 1\n- Bullet A\n- Bullet B"`）、含空章节 `slides: []` 的 `section.plan`、及含多行 `slide.plan` 与 `slide.notes` 的 `SlideDeckDocument` | 执行 `const yaml = stringifySlideDeck(deck); const roundTripped = parseSlideDeck(yaml);` | `roundTripped` 与原 `deck` 深度相等（`toEqual(deck)`），章节顺序、空 `slides: []` 与三层多行 `plan` 无任何丢失或变形 |
| `TS-SC-07` | `SC-07` | `flattenDeckSlides` 线性展开与索引计算 | ① 多章节混杂空章节：`sec-0`（2 页）、`sec-empty`（0 页）、`sec-2`（1 页）；② 0 页大纲（`sections: []` 与全空章节） | 调用 `flattenDeckSlides(deck)` | ① 返回长度 `3`：`[0]` 为 `{ slideIndex: 0, slideCount: 3, sectionIndex: 0, sectionCount: 3, slideIndexInSection: 0, sectionSlideCount: 2 }`，`[1]` 为 `{ slideIndex: 1, slideCount: 3, sectionIndex: 0, sectionCount: 3, slideIndexInSection: 1, sectionSlideCount: 2 }`，`[2]` 为 `{ slideIndex: 2, slideCount: 3, sectionIndex: 2, sectionCount: 3, slideIndexInSection: 0, sectionSlideCount: 1 }`；② 均返回 `[]` |

---

### 3.2 渲染契约与 `plan`/`notes` 隔离（`packages/slides-spec/test/runtime.test.ts`）

> 目标文件：`packages/slides-spec/test/runtime.test.ts`  
> 目标套件：`describe("slide template loading and rendering", { tags: ["unit"] }, ...)`

| 用例编号 | `test-scope` | 测试目标 | 输入数据 / 前置 Fixture | 操作步骤 | 预期断言 |
| --- | --- | --- | --- | --- | --- |
| `TS-RN-01` | `RN-01` | `renderDeckSections` 多章节线性展开与章节属性转义 | 含 3 个章节的 `SlideDeckDocument`：`sec-1`（`title: 'Intro & <Overview>'`，1 页）、`sec-empty`（`title: "Planned"`，0 页）、`sec-2`（`title: 'Wrap "Up"'`，1 页） | 调用 `renderDeckSections({ deck, templates, host })` | 1. `rendered.slides` 长度为 `2`，每项含 `{ sectionId, sectionTitle }`；2. `sectionsHtml` 仅包含 2 个顶层 `<section>`，无嵌套 `<section><section>`，无 `sec-empty` 过渡页；3. 含 `data-slide-id="..."`、`data-template="hero"`、`data-section-id="sec-1"`、`data-section-title="Intro &amp; &lt;Overview&gt;"` 及 `data-section-title="Wrap &quot;Up&quot;"` |
| `TS-RN-02` | `RN-02` | `SlideRenderMeta` 章节字段完整注入与单模板可选向后兼容 | 自定义探测模板组件，将 `meta` 的 `sectionId`/`sectionTitle`/`sectionIndex`/`sectionCount`/`slideIndexInSection`/`sectionSlideCount` 输出至 `data-*` 属性；分别用于 `renderDeckSections` 与单页 `renderSlideToHtml`（省略 6 个章节字段） | 1. 执行 `renderDeckSections`（2 章节共 3 页，其中第 2 章为第 2 索引含 1 页）；2. 执行 `renderSlideToHtml` 仅传 5 个基础 `meta` 字段 | 1. `renderDeckSections` 每页均收到完整 6 个章节字段且数值与 `flattenDeckSlides` 一致；2. `renderSlideToHtml` 省略 6 个可选字段时正常渲染不抛错 |
| `TS-RN-03` | `RN-03` | 0 页大纲渲染安全输出 | ① `sections: []`；② 2 个 `slides: []` 章节，均含 `theme: { primary: "#123456" }` | 分别调用 `renderDeckSections({ deck, templates, host })` | 两种输入均返回 `sectionsHtml === ""`、`slides` 为 `[]`、`templateStyles` 为 `[]`、`themeCss` 包含 `--slide-primary: #123456;`，且不抛错 |
| `TS-RN-04` | `RN-04` | 三层 `plan` 与 `notes` 严格渲染隔离 | `deck.plan = DECK_PLAN_SENTINEL`，`section.plan = SECTION_PLAN_SENTINEL`，第 1 页 `slide.plan = SLIDE_PLAN_SENTINEL` 且 `slide.notes = 'Check <script> & "quotes" \'single\''`，第 2 页无 `notes` 有 `plan` | 调用 `renderDeckSections({ deck, templates, host })` | 1. `sectionsHtml` 包含 `<aside class="notes">Check &lt;script&gt; &amp; &quot;quotes&quot; &#39;single&#39;</aside>`；2. `sectionsHtml` 与 `JSON.stringify(rendered)` 均不包含 `DECK_PLAN_SENTINEL`、`SECTION_PLAN_SENTINEL`、`SLIDE_PLAN_SENTINEL`；3. `rendered.slides[0]` 不存在 `plan` 属性且 `notes` 为原文本，`rendered.slides[1].notes` 为 `undefined` |

---

### 3.3 打包组装（`packages/slides-spec/test/build.test.ts`）

> 目标文件：`packages/slides-spec/test/build.test.ts`  
> 目标套件：`describe("buildSlideTemplateBundle & assembleSelfContainedDeck", { tags: ["unit"] }, ...)`

| 用例编号 | `test-scope` | 测试目标 | 输入数据 / 前置 Fixture | 操作步骤 | 预期断言 |
| --- | --- | --- | --- | --- | --- |
| `TS-BD-01` | `BD-01` | `assembleSelfContainedDeck` 多章节 Deck 打包 + CAR 验证 | 构建好的 `hero` 模板目录 `tplOutDir`；`deck.yaml` 为 `version: 2` + 2 个章节（含 `deck.plan` / `section.plan` / `slide.plan` 及 `assets/logo.svg`） | 调用 `assembleSelfContainedDeck({ deckYamlPath, assetsDir, templates: { hero: tplOutDir }, outDir, outCar })`，再用 `openCarBundle(outCar)` 打开 | `deckBuilt.cid` 非空；`openedDeck.validation.status === "validated"`；包含 `deck.yaml`、`assets/logo.svg`；`discoverMountedTemplates(openedDeck.files)` 等于 `["hero"]` |
| `TS-BD-02` | `BD-02` | 0 页大纲打包（未挂载模板与已挂载模板） | ① `sections: [{ id: "sec-1", title: "Draft", plan: "TBD", slides: [] }]`，`templates: {}`；② 同上 Deck，`templates: { prebuilt: tplOutDir }` | 分别调用 `assembleSelfContainedDeck` | ① 成功生成 `deck.yaml` 且不报错；② 成功生成且复制并校验 `templates/prebuilt/**` |
| `TS-BD-03` | `BD-03` | 非首章异常模板引用与非法 `slide.data` 中止打包 | ① 第 1 章页面合法、第 2 章页面引用未挂载模板 `"missing-tpl"`；② 第 2 章页面引用已挂载 `"hero"` 但 `data: { heading: "" }`（违反 `minLength: 1`） | 分别调用 `assembleSelfContainedDeck` | ① 拒绝并抛出 `/references unmounted template "missing-tpl"/`；② 拒绝并抛出 `/Invalid slide data for template "hero"/` |

---

### 3.4 Actions、Model 与 MCP 全生命周期（`bundles/slides-app/test/app.test.ts`、`test/interfaces.test.ts`）

> 目标文件 A：`bundles/slides-app/test/app.test.ts`  
> 目标套件：`describe("slideDeckFormat and shared actions", { tags: ["unit"] }, ...)`  
> 目标文件 B：`bundles/slides-app/test/interfaces.test.ts`  
> 目标套件：`describe("MCP and Web interfaces", { tags: ["unit"] }, ...)`

| 用例编号 | `test-scope` | 目标文件与套件 | 输入数据 / 前置 Fixture | 操作步骤 | 预期断言 |
| --- | --- | --- | --- | --- | --- |
| `TS-AM-01` | `AM-01` | `app.test.ts` (`slideDeckFormat and shared actions`) & `interfaces.test.ts` (`MCP and Web interfaces`) | 以 `createOutlineOnlyDeck()` 或 `createEmptySectionsDeck()` 启动 `createOpenSession`（覆盖 Actions 与 MCP 双入口） | 完整渐进式闭环：① `updateDeckMeta` / `update_deck_meta` 写 Deck `plan`；② `upsertSection` / `upsert_section` 建 2 个空章节并写 Section `plan`；③ `upsertSlide` / `upsert_slide` 在章节 1 新增 2 页并写页 `plan` 与 `notes`；④ 更新页 `data` 与 `notes`；⑤ 将 1 页跨章移至章节 2；⑥ `reorderSlides` 与 `reorderSections` 重排；⑦ 修改 `plan` 与内容；⑧ `checkpoint_deck` / `finish_deck` 持久化，从 `savedFiles` 取出 `deck.yaml` 用 `parseSlideDeck` 重载 | 持久化重载后的 `SlideDeckDocument` 符合 `version: 2`，`sections` 顺序、每章 `slides` 归属及 Deck/Section/Slide 三层 `plan` 与最终态完全一致；`templates/*` 与 `assets/logo.svg` 保持未篡改 |
| `TS-AM-02` | `AM-02` | `app.test.ts` (`slideDeckFormat and shared actions`) | `createSampleDeck()` 会话（`sec-intro` 含 2 页、`sec-deep-dive` 含 0 页） | ① 新增 `sec-closing`（省略 `index`、`description: "End"`、`plan: "Wrap"`）；② 新增 `sec-preface`（`index: 0`，省略 `description`/`plan`）；③ 新增 `sec-overflow`（`index: 999` 越界截断）；④ 更新 `sec-intro`（仅改 `title`，省略 `description`/`plan`/`index`）；⑤ 更新 `sec-intro`（`description: null`, `plan: null`, `index: 2`） | ① 追加到末尾且 `slides: []`；② 插到下标 `0` 且 `description`/`plan` 为 `undefined`；③ 截断到末尾；④ 保留原有 2 页 `slides` 及原 `description`/`plan`；⑤ `description`/`plan` 清空为 `undefined`，移动到目标下标且 `slides` 仍完整保留 |
| `TS-AM-03` | `AM-03` | `app.test.ts` (`slideDeckFormat and shared actions`) | `createSampleDeck()` 会话（`sec-intro` 有 2 页、`sec-deep-dive` 有 0 页） | ① `deleteSection({ id: "sec-deep-dive" })`；② `deleteSection({ id: "sec-intro" })`（不传 `force`）；③ `deleteSection({ id: "sec-intro", force: false })`；④ `deleteSection({ id: "sec-intro", force: true })`；⑤ `deleteSection({ id: "missing-sec" })` | ① 成功删除空章节；②、③ 均拒绝并抛出 `Section "sec-intro" is not empty (2 slides); pass force: true to delete it and its slides` 且模型未被破坏；④ 级联删除成功，`sections` 变为空数组 `[]`；⑤ 抛出 `Section "missing-sec" not found` |
| `TS-AM-04` | `AM-04` | `app.test.ts` (`slideDeckFormat and shared actions`) | `createSampleDeck()` 会话 | ① `reorderSections({ ids: ["sec-deep-dive", "sec-intro"] })`；② `reorderSections` 分别传长度不匹配 `["sec-intro"]`、重复 ID `["sec-intro", "sec-intro"]`、未知 ID `["sec-intro", "unknown"]`；③ `reorderSlides({ sectionId: "sec-intro", ids: ["agenda", "cover"] })`；④ `reorderSlides` 分别传未知 `sectionId: "missing-sec"`、长度不匹配 `["cover"]`、重复 ID `["cover", "cover"]`、跨章/未知 ID `["cover", "unknown"]` | ①、③ 成功按序重排；②、④ 全部拒绝并抛出明确错误（匹配 `/exact permutation/i`、`/Duplicate (section\|slide) id/i`、`/Unknown (section\|slide) id/i`、`/Section "missing-sec" not found/`），且失败后模型保持不变 |
| `TS-AM-05` | `AM-05` | `app.test.ts` (`slideDeckFormat and shared actions`) | `createSampleDeck()` 会话 | ① 新建页省略 `sectionId`；② 新建页传不存在的 `sectionId: "ghost"`；③ 新建页传 `sectionId: "sec-intro"`, `index: 1`, `notes: "N1"`, `plan: "P1"`；④ 更新已有页省略 `sectionId`/`notes`/`plan` 仅改 `data`；⑤ 更新已有页在原章传 `index: 0`、`notes: null`、`plan: "P2"`；⑥ 更新已有页传 `sectionId: "sec-deep-dive"`（省略 `index`）跨章移动；⑦ 更新已有页跨章移回 `sec-intro` 并传 `index: 0`；⑧ 更新已有页传不存在的目标 `sectionId: "ghost"` | ① 抛出 `sectionId is required when creating a new slide "..."`；② 抛出 `Section "ghost" not found`；③ 插到 `sec-intro[1]` 且保留 `notes`/`plan`；④ 留在原位且既有 `notes`/`plan` **不被清空**；⑤ 同章移至 `0`、`notes` 清空为 `undefined`、`plan` 更新为 `"P2"`；⑥ 从 `sec-intro` 移除并追加至 `sec-deep-dive` 末尾；⑦ 移至 `sec-intro[0]`；⑧ 抛出 `Section "ghost" not found` |
| `TS-AM-06` | `AM-06` | `app.test.ts` (`slideDeckFormat and shared actions`) | `createSampleDeck()` 会话 | ① `deleteSlide({ id: "cover" })`；② `deleteSlide({ id: "agenda" })`；③ `deleteSlide({ id: "missing-slide" })` | ①、② 跨章精准删除成功，且 `sec-intro` 在删除全部页面后仍以 `slides: []` 保留在 `deck.sections` 中；③ 抛出 `Slide "missing-slide" not found` |
| `TS-AM-07` | `AM-07` | `app.test.ts` & `interfaces.test.ts` | `createSampleDeck()` 会话，分别测 `updateDeckMeta` 与 `slidesMcp(session)` | ① `updateDeckMeta` 测试 `plan` 三态：省略保留 -> `"New Plan"` 覆盖 -> `null` 清空（以及 `description`/`theme`/`reveal`）；② MCP `client.listTools()` 检查 11 个工具清单与 `annotations`；③ `read_deck` 返回内容检查；④ MCP 调用 `upsert_section` / `reorder_sections` / `delete_section`（含非空拒绝返回 `isError: true`） | ① `plan` 严格满足 `undefined` 保留、`string` 覆盖、`null` 清空；② 工具列表精确等于 11 项（新增 `delete_section`、`reorder_sections`、`upsert_section`），`read_deck`/`list_templates` 为 `readOnlyHint: true`，`delete_section`/`delete_slide` 为 `destructiveHint: true`，其余写工具为 `idempotentHint: true`；③ `read_deck` 含完整 `sections` 与三层 `plan`；④ 错误调用返回洁净 MCP `isError: true` |

---

### 3.5 Web RPC 与 Web UI（`bundles/slides-app/test/interfaces.test.ts`、`test/frontend.test.ts`）

> 目标文件 A：`bundles/slides-app/test/interfaces.test.ts`（`describe("MCP and Web interfaces", { tags: ["unit"] }, ...)`）  
> 目标文件 B：`bundles/slides-app/test/frontend.test.ts`（`// @vitest-environment jsdom`，`describe("Slides frontend HUD and live polling", { tags: ["unit"] }, ...)`）

| 用例编号 | `test-scope` | 目标文件与套件 | 输入数据 / 前置 Fixture | 操作步骤 | 预期断言 |
| --- | --- | --- | --- | --- | --- |
| `TS-UI-01` | `UI-01` | `interfaces.test.ts` (`MCP and Web interfaces`) | `createSampleDeck()`（含三层哨兵 `DECK_PLAN_SENTINEL`/`SECTION_PLAN_SENTINEL`/`SLIDE_PLAN_SENTINEL` 与空章节 `sec-deep-dive`） | 1. 调用 `web.handlers.getDeckState.invoke(null, callCtx)`；2. 调用 `web.handlers.exportHtml.invoke(null, callCtx)`；3. 使用 `createOutlineOnlyDeck()` 再次调用 `getDeckState` 与 `exportHtml` | 1. `getDeckState` 返回 `plan` 含 `DECK_PLAN_SENTINEL`，`sections` 长度为 `2`（`sec-intro` 2 页的 `globalIndex` 分别为 `0`、`1`，`sec-deep-dive` 为 `slides: []`），`slides` 每项含 `sectionId`/`sectionTitle` 且**不含 `plan`**；`sectionsHtml` **不含** 3 个哨兵；2. `exportHtml` 返回离线 HTML 包含 `slide.notes` 且**完全不含** 3 个哨兵；3. 0 页大纲 `getDeckState` 返回 `slides: []`、`sectionsHtml: ""`、`sections.length === 2`，`exportHtml` 正常生成 `0 / 0` HTML 不抛错 |
| `TS-UI-02` | `UI-02` | `frontend.test.ts` (`Slides frontend HUD and live polling`) | `makeState` 升级为 2 个有页章节（`sec-1` 含 `s1`、`sec-2` 含 `s2`）；`createMockReveal` 实现 `on(event, fn)` / `off(event, fn)` 与 `emit("slidechanged", { indexh })` | 1. `mountSlidesApp` 初始化（默认页 `0`）；2. 触发 `slidechanged` 切到 `indexh: 1`；3. 调用 `mounted.destroy()` | 1. `#hud-section` 非 hidden 且文本为 `"Section 1"`，面板中 `sec-1` 与 `s1` 带 `.is-current`；2. 触发 `slidechanged` 后 `#hud-section` 实时更新为 `"Section 2"`，面板高亮切换至 `sec-2` 与 `s2`；3. `destroy()` 调用 `spies.off("slidechanged", ...)` 解绑监听 |
| `TS-UI-03` | `UI-03` | `frontend.test.ts` (`Slides frontend HUD and live polling`) | 正常 2 页状态 + 0 页大纲状态 | 1. 验证初始 `#plan-panel.hidden === true`；2. 点击 `#btn-plan` 打开面板；3. 在面板打开时向 `window` 派发 `KeyboardEvent("keydown", { key: "Escape", cancelable: true })`（同时注册冒泡阶段监听器验证是否被拦截）；4. 再次打开后点击 `#btn-close-plan` 关闭；5. 面板关闭时派发 `Escape`；6. 在 0 页状态下点击 `#btn-empty-open-plan` | 1. 初始收起；2. 打开后 `#plan-panel.hidden === false`；3. `Escape` 关闭面板且 `event.defaultPrevented === true`、冒泡监听未触发（不触发 `toggleOverview`）；4. `#btn-close-plan` 正确关闭；5. 面板关闭时 `Escape` 的 `defaultPrevented === false`；6. 0 页态 `#btn-empty-open-plan` 正确打开面板 |
| `TS-UI-04` | `UI-04` | `frontend.test.ts` (`Slides frontend HUD and live polling`) | 构造含 XSS 载荷的 Deck State：`plan: '<script>window.__xss=1</script>'`、章节 `title: '<img src=x onerror=alert(1)>'`、`description: '<b>desc</b>'`、`section.plan: '<svg onload=1>'`、`slide.plan: '<em>p</em>'`；另含 1 个空章节 `slides: []` 与 1 个无 `deck.plan` 场景 | 1. 挂载并打开 `#plan-panel`；2. 检查 `#plan-panel-body` DOM 树与 `textContent`；3. 点击有页章节头与第 2 页条目；4. 尝试点击空章节头；5. 挂载 `plan: undefined` 状态检查默认提示 | 1. `#plan-panel-body.querySelectorAll("script, img, svg, b, em")` 长度为 `0`；恶意字符串以纯文本出现在 `textContent` 中；2. 空章节展示 `"0 slides"` 徽标且不触发 `spies.slide`；3. 点击有页章节头与页条目分别调用 `spies.slide(0, 0, 0)` 与 `spies.slide(1, 0, 0)`；4. 无 `deck.plan` 时展示 `"No deck-level plan yet."` |
| `TS-UI-05` | `UI-05` | `frontend.test.ts` (`Slides frontend HUD and live polling`) | 分别用 0 章节（`sections: []`）、1 个空章节、2 个空章节构造 0 页 `FrontendDeckState` | 1. 挂载 `mountSlidesApp`；2. 检查 `#empty-deck-view`、`#reveal-root`、`#hud-section`、`#btn-overview`、`#btn-notes`；3. 尝试点击 `#btn-overview` / `#btn-notes` | 1. `#empty-deck-view.hidden === false`、`#reveal-root.hidden === true`；2. `#hud-section.textContent` 依次为 `"0 sections"`、`"1 section"`、`"2 sections"`；3. `#btn-overview.disabled === true`、`#btn-notes.disabled === true`；4. 全程 `spies.slide`、`spies.toggleOverview`、`spies.openNotes` 调用次数均为 `0` |
| `TS-UI-06` | `UI-06` | `frontend.test.ts` (`Slides frontend HUD and live polling`) | 初始 0 页大纲状态，配置 `pollIntervalMs: 500`，依次推进 4 次 `revision` 变更 | ① `rev 0 -> 1`（`0 -> 2` 页：`[s1, s2]`）；② `rev 1 -> 2`（重排为 `[s2, s1, s3]`，当前停留在 `s1`）；③ `rev 2 -> 3`（删除 `s1`，变为 `[s2]`，原下标 `1` 越界）；④ `rev 3 -> 4`（清空为 `0` 页大纲） | ① 隐藏 `#empty-deck-view`、显示 `#reveal-root`、`spies.slide(0, 0, 0)`；② 按 `currentSlideId === "s1"` 保活定位调用 `spies.slide(1, 0, 0)`；③ `s1` 被删后回退至 `Math.min(1, 1 - 1) === 0`，调用 `spies.slide(0, 0, 0)`；④ 切回 `#empty-deck-view`、不额外调用 `spies.slide`、`#btn-overview`/`#btn-notes` 重新禁用 |

---

### 3.6 模板样例与零破坏回归（`bundles/slides-templates`、`bundles/slide-template-viewer`）

| 用例编号 | `test-scope` | 目标文件与套件 | 输入数据 / 前置 Fixture | 操作步骤 | 预期断言 |
| --- | --- | --- | --- | --- | --- |
| `TS-RG-01` | `RG-01` | `bundles/slides-templates/test/templates.test.ts` (`describe("Template manifests & built Bundles", { tags: ["unit"] }, ...)`) | 构建后的 `dist/example-deck` 与 `dist/example-deck.car`（源自升级后的 `example/deck.yaml`） | 1. 读取 `dist/example-deck/deck.yaml` 并调用 `parseSlideDeck`；2. 调用 `flattenDeckSlides(deck)` 检查总页数、`notes` 与三层 `plan`；3. 调用 `renderDeckSections` 渲染全部 5 页 | 1. `deck.version === 2`、`deck.sections.length >= 2`、`deck.plan` 非空，至少 1 个 section 与 1 个 slide 含 `plan`；2. `flattenDeckSlides(deck)` 长度为 `5`，每页 `notes` 非空；3. `rendered.slides` 长度为 `5`、`sectionsHtml` 含 `data-section-id` / `data-section-title` / `<aside class="notes">` 且不包含 `deck.plan` 文本 |
| `TS-RG-02` | `RG-02` | `bundles/slide-template-viewer/test/{entries,prepare,runtime,validate}.test.ts` | 既有 4 个测试文件（零改动） | 运行 `pnpm --filter @ipab/slide-template-viewer test` 与全仓 `pnpm check` | 全部既有测试 100% 通过，确认 `SlideRenderMeta` 新增 6 个可选章节字段无任何类型或运行时破坏 |

---

## 4. 90% 全局分支覆盖率关键函数分支清单

为确保 `@ipab/slides-spec`、`@ipab/slides-app`、`@ipab/slides-templates` 单包 `test-coverage` 全部满足 `branches/functions/lines/statements >= 90%`，以下关键函数的每个条件分支均已绑定至上述用例：

| 模块与函数 | 需覆盖的条件分支 | 绑定用例 |
| --- | --- | --- |
| `packages/slides-spec`：`flattenDeckSlides` | ① 空 `sections: []`；② 含空章节 `slides: []`；③ 多章节混杂空章节与多页（校验 `sectionIndex` 跨空章节递增） | `TS-SC-07` |
| `packages/slides-spec`：`parseSlideDeck` | ① 对象 / YAML 字符串 / `Uint8Array`；② Schema 校验失败；③ 重复 `section.id`；④ 同章重复 `slide.id`；⑤ 跨章重复 `slide.id` | `TS-SC-01`~`TS-SC-05` |
| `packages/slides-spec`：`renderDeckSections` | ① 0 页大纲早返回/空循环；② `slide.notes` 存在与缺失；③ 模板样式非空与空白；④ 缺失模板与非法 `slide.data` 抛错 | `TS-RN-01`~`TS-RN-04` |
| `bundles/slides-app/src/model.ts`：`resolveOptionalField` | ① `patch === undefined`（保留 `current`）；② `patch === null`（返回 `undefined`）；③ `typeof patch === "string"`（覆盖为 `patch`） | `TS-AM-02`、`TS-AM-05`、`TS-AM-07` |
| `bundles/slides-app/src/model.ts`：`applyExactPermutation` | ① 长度不匹配；② 重复 ID；③ 未知 ID；④ 合法置换（分别用于 `section` 与 `slide`） | `TS-AM-04` |
| `bundles/slides-app/src/app.ts`：`upsertSection` / `deleteSection` / `upsertSlide` | ① 新建 vs 更新；② `index` 省略 vs 指定（含越界截断）；③ `deleteSection` 未知 ID / 非空无 `force` / 非空 `force: true` / 空章节；④ `upsertSlide` 新建缺 `sectionId` / 同章更新 / 跨章移动 / 未知目标章节 | `TS-AM-02`、`TS-AM-03`、`TS-AM-05`、`TS-AM-06` |
| `bundles/slides-app/src/frontend/main.ts`：`renderPlanPanelContent` | ① `state.plan` 存在 vs 缺失（显示默认提示）；② `sections` 空 vs 非空；③ `section.description` / `section.plan` 存在 vs 缺失；④ 空章节（`0 slides` 不可点击）vs 有页章节（可点击跳转）；⑤ 当前章节/当前页 `.is-current` 高亮命中与未命中；⑥ `slide.plan` 存在 vs 缺失 | `TS-UI-02`、`TS-UI-04`、`TS-UI-05` |
| `bundles/slides-app/src/frontend/main.ts`：`resolveActiveSlideIndex` | ① `slides.length === 0` 返回 `-1`（或 `0` 保护态）；② `getIndices()` 返回有效 `h`；③ `getIndices()` 返回越界值或 `undefined` 兜底截断至 `[0, slides.length - 1]` | `TS-UI-02`、`TS-UI-05`、`TS-UI-06` |
| `bundles/slides-app/src/frontend/main.ts`：`pollOnce` | ① `revision` 未变化跳过渲染；② `0 -> N` 页迁出空态并 `slide(0, 0, 0)`；③ `N -> 0` 页回退空态不调 `slide()`；④ `N -> M` 按 `currentSlideId` 保活命中；⑤ `currentSlideId` 被删时按 `Math.min(prevIndex, next.slides.length - 1)` 回退；⑥ 轮询抛错展示 toast | `TS-UI-06` + 既有错误路径用例 |

---

## 5. 场景覆盖追溯汇总

- `SC-01`~`SC-07`（7 组）：`TS-SC-01` ~ `TS-SC-07`（7 个用例，覆盖率 100%）
- `RN-01`~`RN-04`（4 组）：`TS-RN-01` ~ `TS-RN-04`（4 个用例，覆盖率 100%）
- `BD-01`~`BD-03`（3 组）：`TS-BD-01` ~ `TS-BD-03`（3 个用例，覆盖率 100%）
- `AM-01`~`AM-07`（7 组）：`TS-AM-01` ~ `TS-AM-07`（7 个用例，覆盖率 100%）
- `UI-01`~`UI-06`（6 组）：`TS-UI-01` ~ `TS-UI-06`（6 个用例，覆盖率 100%）
- `RG-01`~`RG-02`（2 组）：`TS-RG-01` ~ `TS-RG-02`（2 个用例，覆盖率 100%）
- **总计**：29 个详细测试用例（`TS-SC-01` ~ `TS-RG-02`），完整覆盖 `test-scope/Spec.md` 全部 29 个场景编号及 90% 全局分支覆盖率关键分支。


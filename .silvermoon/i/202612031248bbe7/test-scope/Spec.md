# 测试范围：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

> Idea: `202612031248bbe7` (`slides-sections-and-notes`)  
> 阶段: `test-scope`  
> 上游依据: `requirements/Spec.md`、`technical-spec/Spec.md`

---

## 1. 测试分层与范围边界

本次变更涉及协议层（`packages/slides-spec`）、应用层（`bundles/slides-app`）与模板样例层（`bundles/slides-templates`），按职责划分为四层测试范围：

| 测试层级              | 目标包 / 范围                          | 涉及测试与支撑文件                                                                                              | 关注重点                                                                                                                                                   |
| --------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 协议单元测试**   | `packages/slides-spec`                 | `test/schemas.test.ts`、`test/runtime.test.ts`、`test/build.test.ts`                                            | `version: 2` Schema 与唯一性校验、`flattenDeckSlides`、线性渲染与 `SlideRenderMeta` 章节注入、`plan`/`notes` 隔离、多章节及 0 页大纲打包组装               |
| **2. 应用与集成测试** | `bundles/slides-app`                   | `test/fixtures.ts`、`test/app.test.ts`、`test/interfaces.test.ts`、`test/frontend.test.ts`、`test/main.test.ts` | Working Model 与 Zod 严格校验、10 个 Actions 与 11 个 MCP Tools 全生命周期闭环、Web RPC（`getDeckState`/`exportHtml`）、`jsdom` 下 Web UI 交互与轮询热重载 |
| **3. 模板与样例回归** | `bundles/slides-templates`             | `test/templates.test.ts`、`example/deck.yaml`                                                                   | 示例 Deck 升级至 `version: 2` + `sections` + 三层 `plan`，验证模板构建、示例解析、组装与渲染通过                                                           |
| **4. 零破坏回归范围** | `bundles/slide-template-viewer` 及全仓 | `bundles/slide-template-viewer/test/{entries,prepare,runtime,validate}.test.ts`、全仓 `pnpm check`              | 验证 `SlideRenderMeta` 新增可选章节字段不破坏单模板预览器及既有多包构建、类型、Lint 与 CI 测试                                                             |

---

## 2. 核心测试矩阵与必测场景

以下场景与 `requirements/Spec.md` 全部 6 项验收标准及 `technical-spec/Spec.md`
关键风险一一映射。

### 2.1 Schema、唯一性与序列化（`packages/slides-spec/test/schemas.test.ts`、`bundles/slides-app` Model）

| 场景编号 | 必测场景                                                                                                                    | 预期结果                                                                                                                             | 对应验收/风险 |
| -------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| `SC-01`  | 合法 `version: 2` 文档解析（多章节、含可选 `description` 与 Deck/Section/Slide 三层 `plan`）                                | `parseSlideDeck` 成功；`SLIDE_DECK_PROTOCOL_VERSION === 2`，`SLIDE_TEMPLATE_PROTOCOL_VERSION === 1`                                  | 验收 1        |
| `SC-02`  | 空大纲合法态：顶层 `sections: []`、单章节 `slides: []`、多空章节（总页数 0）                                                | 均通过 `parseSlideDeck` 与 `slideDeckDocumentSchema` 校验                                                                            | 验收 1        |
| `SC-03`  | 破坏性升级拒绝：顶层出现旧版 `slides` 字段、缺少 `sections`、或 `version: 1`                                                | 被 Ajv（`additionalProperties: false`）与 Zod（`.strict()`）严格拒绝并抛出明确错误                                                   | 验收 1        |
| `SC-04`  | 严格字段与格式校验：Deck / Section / Slide 任意层级出现未声明字段；非法 `section.id` / `slide.id` / `template` 或空 `title` | 校验失败并报路径级错误                                                                                                               | 验收 1        |
| `SC-05`  | 唯一性校验：同 Deck 内重复 `section.id`；同章节内重复 `slide.id`；**跨章节**重复 `slide.id`                                 | 分别抛出 `duplicate section id "..."` 与 `duplicate slide id "..."`                                                                  | 验收 1        |
| `SC-06`  | YAML 往返无损序列化：`parseSlideDeck` -> `stringifySlideDeck` -> `parseSlideDeck`                                           | `sections` 顺序、空 `slides: []` 及 Deck / Section / Slide 三层 `plan`（含多行文本）完全无损保留                                     | 验收 1        |
| `SC-07`  | `flattenDeckSlides` 纯函数展开（多章节、混杂空章节、0 页大纲）                                                              | 返回准确递增的 `slideIndex`、`slideCount`、`sectionIndex`、`sectionCount`、`slideIndexInSection`、`sectionSlideCount`；0 页返回 `[]` | 验收 3        |

### 2.2 渲染契约与 `plan`/`notes` 隔离（`packages/slides-spec/test/runtime.test.ts`、`bundles/slides-app/test/interfaces.test.ts`）

| 场景编号 | 必测场景                                                       | 预期结果                                                                                                                                                                                         | 对应验收/风险        |
| -------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------- |
| `RN-01`  | `renderDeckSections` 多章节线性展开（含夹杂空章节）            | 输出扁平 `<section>` 序列，无二维嵌套 `<section>`，不自动注入章节过渡页；每页携带 `data-slide-id`、`data-template`、`data-section-id`、`data-section-title`（含特殊字符转义）                    | 验收 3               |
| `RN-02`  | `SlideRenderMeta` 章节字段注入与向后兼容                       | 渲染 Deck 时完整注入 `sectionId`、`sectionTitle`、`sectionIndex`、`sectionCount`、`slideIndexInSection`、`sectionSlideCount`；单模板渲染省略这 6 个可选字段仍正常运行                            | 验收 3、零改动兼容   |
| `RN-03`  | 0 页大纲状态渲染（`sections: []` 或所有 `section.slides: []`） | `sectionsHtml === ""`、`slides` 为 `[]`、`templateStyles` 为 `[]`、`themeCss` 正常生成且无异常                                                                                                   | 验收 3               |
| `RN-04`  | `plan` 与 `notes` 渲染隔离                                     | `<aside class="notes">` 仅包含 `slide.notes`；三层 `plan` 中的哨兵文本绝不出现在 `renderDeckSections` HTML、`RenderedSlide`、`RenderedDeckPayload`、`buildStandaloneHtml` 与 `exportHtml` 产物中 | 验收 2、隐私泄漏风险 |

### 2.3 打包组装（`packages/slides-spec/test/build.test.ts`）

| 场景编号 | 必测场景                                                                      | 预期结果                                                 | 对应验收/风险 |
| -------- | ----------------------------------------------------------------------------- | -------------------------------------------------------- | ------------- |
| `BD-01`  | `assembleSelfContainedDeck` 多章节 Deck 打包                                  | 跨所有章节校验模板挂载与 `slide.data`，生成自包含 Bundle | 验收 3        |
| `BD-02`  | `assembleSelfContainedDeck` 0 页大纲打包（未挂载模板与已挂载模板两种情况）    | 合法打包，不因 0 页报错；已挂载模板仍正常复制与校验      | 验收 3        |
| `BD-03`  | 打包异常检测：非首章页面引用未挂载模板，或某页 `slide.data` 不符合模板 Schema | 抛出明确校验错误并中止打包                               | 验收 3        |

### 2.4 Actions & MCP 全生命周期（`bundles/slides-app/test/app.test.ts`、`test/interfaces.test.ts`）

| 场景编号 | 必测场景                                                   | 预期结果                                                                                                                                                                                                                                                       | 对应验收/风险 |
| -------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `AM-01`  | 渐进式创作与迭代端到端闭环（经 Actions 与 MCP 双入口）     | 完整跑通：创建空章节 + 写 Deck/Section `plan` -> `upsert_slide` 细化页并写页 `plan` -> 更新 `data`/`notes` -> 跨章移动 -> 章节内/章节间重排 -> 修改 `plan` 与内容 -> `checkpoint_deck` / `finish_deck` 持久化后重载，`sections` 与三层 `plan` 完全一致         | 验收 4        |
| `AM-02`  | `upsertSection` 创建、原地更新与位置调整                   | 新建默认 `slides: []`、支持 `index` 越界截断与末尾追加；更新已有章节保留原 `slides`，支持 `index` 移动；`description`/`plan` 严格遵循三态语义                                                                                                                  | 验收 4        |
| `AM-03`  | `deleteSection` 防误删与级联删除                           | 删除空章节成功；删除非空章节未传 `force: true` 时拒绝并提示页数；传 `force: true` 时级联删除该章节及其页面；未知 `id` 抛错                                                                                                                                     | 验收 4        |
| `AM-04`  | `reorderSections` 与 `reorderSlides` 精确置换校验          | 合法置换按序更新；长度不匹配、含重复 ID、含未知 ID、或 `reorderSlides` 传入未知 `sectionId` 均拒绝并抛出明确错误                                                                                                                                               | 验收 4        |
| `AM-05`  | `upsertSlide` 章节语义与三态 `notes`/`plan`                | 新建页缺 `sectionId` 或目标章节不存在抛错；更新页省略 `sectionId` 留在原章（可按 `index` 调序），指定新 `sectionId` 跨章移动；仅更新 `data`/`plan` 不误清既有 `notes`，传 `null` 清空、传 `undefined` 保留、传 `string` 覆盖                                   | 验收 4        |
| `AM-06`  | `deleteSlide` 跨章定位与空章节保留                         | 按全局唯一 `slide.id` 删除页面，原章节即使变为 `slides: []` 仍保留；未知 `id` 抛错                                                                                                                                                                             | 验收 4        |
| `AM-07`  | `updateDeckMeta` 三态 `plan`/`description` 与 MCP 工具契约 | `plan`/`description` 支持 `undefined` 保留、`null` 清空、`string` 覆盖；MCP 注册全部 11 个 Tools（含 `upsert_section`、`delete_section`、`reorder_sections`）及正确 readOnly/destructive/idempotent Annotations；`read_deck` 返回完整 `sections` 与三层 `plan` | 验收 4        |

### 2.5 Web RPC 与 Web UI（`bundles/slides-app/test/interfaces.test.ts`、`test/frontend.test.ts`）

| 场景编号 | 必测场景                                        | 预期结果                                                                                                                                                                                                                                             | 对应验收/风险           |
| -------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `UI-01`  | Web RPC `getDeckState` 与 `exportHtml` 契约     | `getDeckState` 返回 `plan`、`sections`（含空章节与每页递增 `globalIndex`）及 `slides`（含 `sectionId`/`sectionTitle`）；`exportHtml` 返回离线 HTML 且完全不含任何层级 `plan`                                                                         | 验收 2、5               |
| `UI-02`  | HUD 章节展示与 `slidechanged` 同步              | 有页时 `#hud-section` 展示当前页 `sectionTitle`，触发 `slidechanged` 后实时切换章节标题与面板 `.is-current` 高亮；`destroy()` 正确解绑 `slidechanged`                                                                                                | 验收 5                  |
| `UI-03`  | `Plan & Outline` 面板开关与 `Escape` 快捷键隔离 | 初始默认 `hidden`（收起）；点击 `#btn-plan` / `#btn-close-plan` / 空态 `#btn-empty-open-plan` 正确开关；面板打开时按 `Escape` 关闭且阻止冒泡/默认行为（不触发 Reveal `toggleOverview`）；面板关闭时按 `Escape` 不拦截                                | 验收 5、键位冲突风险    |
| `UI-04`  | 面板内容渲染、防 XSS 与点击跳转                 | 纯 `textContent` 渲染三层 `plan` 与章节/页标题（恶意 `<script>` / `<img onerror=...>` 仅作纯文本呈现，不创建 DOM 节点）；空 Deck plan 展示默认提示；空章节展示 `0 slides` 徽标且不可点击跳转；点击有页章节头或页面条目跳转到对应 `globalIndex`       | 验收 5、XSS 风险        |
| `UI-05`  | 0 页大纲初始化与按钮保护                        | 显示 `#empty-deck-view`、隐藏 `#reveal-root`、`#hud-section` 显示章节计数（`0 sections` / `1 section` / `N sections`）、禁用 `#btn-overview` 与 `#btn-notes`，且全程不调用 `reveal.slide()` / `toggleOverview()` / `notesPlugin.open()`              | 验收 5、Reveal 0 页风险 |
| `UI-06`  | 轮询热重载（`pollOnce`）状态迁移                | 覆盖 4 类迁移：① `0 -> N` 页隐藏空态并 `reveal.slide(0, 0, 0)`；② `N -> 0` 页切回空态、不调用 `reveal.slide()` 并重置当前页态；③ 重排/增页时按 `currentSlideId` 保活定位到新下标；④ 当前页被删时回退到 `Math.min(prevIndex, next.slides.length - 1)` | 验收 5、热重载风险      |

### 2.6 模板样例与零破坏回归（`bundles/slides-templates`、`bundles/slide-template-viewer`）

| 场景编号 | 必测场景                                                            | 预期结果                                                                                        | 对应验收/风险 |
| -------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------- |
| `RG-01`  | `bundles/slides-templates/example/deck.yaml` 与 `templates.test.ts` | 示例 Deck 符合 `version: 2` + `sections` + 三层 `plan`，构建产物与 `templates.test.ts` 全部通过 | 验收 6        |
| `RG-02`  | `bundles/slide-template-viewer` 零代码改动回归                      | 既有 4 个测试文件全部通过，确认 `SlideRenderMeta` 扩展无破坏                                    | 验收 6        |

---

## 3. 验证环境、测试命令与质量门禁

### 3.1 运行环境

- **Runtime / 包管理器**：仓库根 `.node-version`（`engines.node >=22.20.0`）与
  `pnpm@11.28.12`。
- **测试框架与覆盖率引擎**：Vitest（根
  `vitest.config.ts`，`provider: "v8"`），`bundles/slides-app/test/frontend.test.ts`
  在 `jsdom` 环境运行。

### 3.2 定向验证命令（开发与自测阶段）

```powershell
pnpm --filter @ipab/slides-spec test
pnpm --filter @ipab/slides-spec test-coverage
pnpm --filter @ipab/slides-app test
pnpm --filter @ipab/slides-app test-coverage
pnpm --filter @ipab/slides-templates test
pnpm --filter @ipab/slides-templates test-coverage
pnpm --filter @ipab/slide-template-viewer test
```

### 3.3 全仓质量门禁（提交前必过）

1. **全仓标准门禁**：`pnpm check`
   - 依次执行 `check-prepare`（`format-check` + `build`）->
     `check-static`（`lint-package` + `typecheck`）->
     `lint`（`--max-warnings=0`）-> `test-ci`。
2. **覆盖率门禁**（根 `vitest.config.ts`）：
   - 统计范围：`src/**/*.{ts,tsx,mjs}`。
   - **全局四项阈值均 ≥
     90%**：`branches >= 90`、`functions >= 90`、`lines >= 90`、`statements >= 90`。
   - 受改动包（`@ipab/slides-spec`、`@ipab/slides-app`、`@ipab/slides-templates`）必须逐包通过
     `test-coverage`，禁止通过跳过用例或排除源文件达标。

---

## 4. 不在测试范围内的项（Out of Scope）

以下内容依据 `requirements/Spec.md` 非目标明确排除在本次测试范围之外：

1. **旧版 `version: 1` 顶层 `slides`
   的自动迁移或兼容渲染**（仅验证其被严格拒绝，不测试兼容回退）。
2. **真实无头浏览器（Playwright/Chromium）E2E 与视觉像素截图比对**（Web
   UI 交互、DOM 结构与热重载状态机均在 `jsdom` + Reveal mock 下验证）。
3. **Web UI 内嵌可视化编辑**（如拖拽排序章节、前端编辑 `plan` 表单）。
4. **多层嵌套子章节（Sub-sections）**与 **Reveal.js 二维垂直栈布局**。
5. **隐式自动生成章节过渡页幻灯片**。
6. **网络同步 / IPFS 远端发布与 `test/release-e2e`
   跨容器拓扑场景**（本次改动不涉及 CLI 发布协议与 Swarm 同步逻辑）。

---

## 5. 后续 `test-spec` 细化约定

进入 `test-spec` 阶段编写详细测试用例规格时，须遵循以下约定：

1. **编号可追溯**：每个具体测试用例须引用本文档第 2 节的场景编号（`SC-*`、`RN-*`、`BD-*`、`AM-*`、`UI-*`、`RG-*`），确保无遗漏覆盖。
2. **测试文件落点明确**：每个用例标明目标测试文件、测试套件（`describe`）及依赖的 fixture（如
   `bundles/slides-app/test/fixtures.ts` 中需同步升级并补充空章节 /
   0 页大纲 / 三层 `plan` fixture）。
3. **显式覆盖分支**：针对
   `resolveOptionalField`、`applyExactPermutation`、`flattenDeckSlides`、`renderPlanPanelContent`、`resolveActiveSlideIndex`、`pollOnce`
   等关键函数，列出每个条件分支的正反向输入与断言，保证单包 `test-coverage`
   稳定高于 90% 阈值。
4. **隔离断言标准化**：凡涉及渲染与导出隔离的用例，统一在 Deck / Section /
   Slide 三层植入唯一哨兵字符串（如
   `DECK_PLAN_SENTINEL`、`SECTION_PLAN_SENTINEL`、`SLIDE_PLAN_SENTINEL`），明确断言最终 HTML 不包含任意哨兵而包含
   `slide.notes`。

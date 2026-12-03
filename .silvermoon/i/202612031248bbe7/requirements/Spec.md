# 需求规格：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

## 1. 背景与问题陈述

在策划、撰写和持续迭代分享 Deck 的过程中，当前 IPAB 内置幻灯片体系（`packages/slides-spec`
与 `bundles/slides-app`，数据格式为
`deck.yaml`）在结构化组织与人机协作方面存在两个核心痛点：

1. **缺少章节/幕次（`sections`）组织结构**：
   - 当前 `packages/slides-spec` 的
     `slideDeckSchema`（`additionalProperties: false`）与 `bundles/slides-app`
     的 `slideDeckDocumentSchema`（Zod `.strict()`）仅支持顶层扁平的
     `slides: SlideDeckItem[]` 数组。
   - 作者与 Agent 无法在 `deck.yaml`
     层面按章节（幕次/主题块）组织页面，也无法表达章节标题、章节顺序与章节级规划；当 Deck 处于早期策划阶段或需要按章节整体调整结构时，缺乏结构锚点。
2. **缺少与演讲者提词（Speaker Notes）分离的“演进规划备注（`plan`）”能力**：
   - 当前单页仅有 `notes?: string`，语义固定为 Reveal.js 演讲者提词（渲染为
     `<aside class="notes">` 并在演讲者视图及离线导出 HTML 的 `Notes (S)`
     面板中展示）。
   - 由于 Schema 严格禁止未声明字段，作者与 Agent 无法在
     **Deck 级**、**Section 级** 或 **单页 Slide 级**
     记录“整体规划、预期覆盖内容（cover 什么）、结构意图与迭代调整方案”等面向演进的规划信息；若硬塞进
     `notes`
     会污染演讲者提词，若写在 YAML 注释中则在解析、MCP 读写和序列化保存（`stringifySlideDeck`）时会被全部丢弃。

---

## 2. 预期目标

1. **统一以 `sections` 组织整个 Deck**：将 `deck.yaml` 的顶层结构统一升级为基于
   `sections` 的两层模型（`Deck -> sections -> slides`），**不再支持顶层扁平
   `slides`**（明确接受破坏性变更），消除双模式分叉与歧义。
2. **引入三层演进规划字段
   `plan`**：在 Deck 级、Section 级和单页 Slide 级提供独立于 `notes`（Speaker
   Notes）的可选字段
   `plan?: string`，在解析、编辑、序列化（保存为 YAML）全链路中无损保留，且绝不污染演讲者提词与观众画面。
3. **支持自顶向下的渐进式创作与迭代工作流**：允许章节的 `slides` 为空数组
   `[]`（乃至整份 Deck 处于纯大纲/纯规划阶段、总页数为 0），完整支持“先搭章节与规划 -> 再细化到页面规划 -> 再填充页面细节 -> 迭代时先调
   `plan` 再改细节”的工作方式。
4. **全链路一致体验**：`packages/slides-spec`（Schema、校验、渲染、打包组装）与
   `bundles/slides-app`（Working Model、Actions、MCP Tools、Web UI、Standalone
   HTML 导出）以及仓库内既有示例、fixtures 与测试全面适配新结构。

---

## 3. 范围与核心需求

### 3.1 结构模型与兼容性决策

- **允许破坏向后兼容，统一为 `sections` 结构**：
  - `deck.yaml` 顶层**必须**提供 `sections` 数组，**不再支持**顶层扁平 `slides`
    字段（顶层出现 `slides` 将被 Schema 严格拒绝）。
  - 仓库内所有依赖 `deck.yaml`
    的测试、fixtures、示例与打包工具同步迁移至新结构。
  - 协议版本号（是否将 `SLIDE_DECK_PROTOCOL_VERSION` 升级或沿用）在
    `technical-spec` 阶段结合生态现状明确。
- **唯一性约束**：
  - 同一 Deck 内，所有 `section.id` 必须唯一。
  - 同一 Deck 内，跨所有章节的全部 `slide.id` 必须**全局唯一**（保证单页 `id`
    在 MCP 操作、锚点定位和 DOM `data-slide-id` 上全局无歧义）。

### 3.2 `sections` 语义与渲染方式

#### 3.2.1 Section 数据语义与空章节支持

每个 Section 包含以下字段（保持 `additionalProperties: false` / Zod `.strict()`
纪律）：

- `id`（必填）：章节唯一标识（沿用与 `slide.id` 一致的标识符规范）。
- `title`（必填）：章节标题（非空字符串），用于大纲导航、HUD 指示、MCP 结构阅读与模板元数据注入。
- `description`（可选）：面向结构/目录的简短章节说明。
- `plan`（可选）：章节级演进规划备注，记录本章节的整体规划、预期覆盖内容、叙事承接与迭代调整方向。
- `slides`（必填）：属于该章节的有序幻灯片数组（`SlideDeckItem[]`）。
  - **必须允许为空数组 `[]`**。
  - 允许整份 Deck 在早期策划阶段仅有若干空章节（总页数为 0）也能正常校验、加载、通过 MCP 读写、在 Web
    UI 中预览大纲与 `plan`、以及保存与导出。

#### 3.2.2 渲染方式：一维线性放映 + 章节元数据注入

- **一维线性放映**：渲染输出按 `sections` 顺序及其内部 `slides`
  顺序线性展开为扁平的 `<section>` 序列，确保演讲者只需用 `← / →`
  或空格键即可顺畅翻页，不引入 Reveal.js 二维垂直栈。
- **章节语义注入**：
  - 每个渲染出的 `<section>` 携带章节语义属性（如
    `data-section-id`、`data-section-title`）。
  - 向模板组件 `SlideRenderMeta` 注入章节上下文（如
    `sectionId`、`sectionTitle`、`sectionIndex`、`sectionCount`、`slideIndexInSection`、`sectionSlideCount`），使模板可按需展示章节页眉、进度或标签。
  - 不自动生成隐式章节过渡页；如需章节封面页，由作者显式使用合适的 Slide
    Template 放入该章节中。

### 3.3 演讲者提词（`notes`）与演进规划备注（`plan`）的边界

必须严格区分两类不同受众与生命周期的备注信息：

- **演讲者提词（`notes`）**：面向登台演讲时的演讲者，承载口播话术、停顿节奏与切页提示。
- **演进规划备注（`plan`）**：面向 Deck 的**长期演进与迭代**，服务于作者本人与后续协作的 AI
  Agent。它承载比演讲词更丰富、更宏观的规划信息——明确表达整份 Deck、某个章节或某个页面的**整体规划、内容预期覆盖范围（cover 什么）、结构意图与迭代调整方向**。

#### 3.3.1 核心支持的渐进式创作与迭代工作流

`sections` 与 `plan` 结合，必须完整支撑以下典型的人机协作工作方法：

1. **章节大纲规划**：初期可以只建立 `sections`（章节内 `slides` 为空
   `[]`），在 Deck 级与各 Section 上编写
   `plan`，对齐整体叙事结构与各章节预期覆盖的内容。
2. **细化到页面规划**：将各章节拆解为具体页面（`slides`），为每页编写
   `plan`，明确该页的定位与预期覆盖要点。
3. **填充页面细节**：依据每页的 `plan`，选用合适的模板填充 `data`
   细节与面向登台表达的演讲者提词（`notes`）。
4. **后续演进迭代**：当 Deck 需要调整时，先审视并修改对应层级的 `plan`
   以明确内容调整方案，再据此更新具体页面的 `data` 与 `notes`。

| 维度                         | 演讲者提词（`notes`）                      | 演进规划备注（`plan`）                                                               |
| ---------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------ |
| **受众**                     | 演讲者本人（登台演讲时的提词）             | 作者本人、协作者、AI Agent（策划、评审、后续迭代演进）                               |
| **典型内容**                 | 口播话术、停顿提示、切页时机、数据口述要点 | 整份 Deck / 章节 / 页面的整体规划、预期覆盖内容、叙事意图、迭代调整方案              |
| **挂载层级**                 | 仅 Slide 级（现有 `slide.notes`）          | **Deck 级**、**Section 级**、**Slide 级** 三层均支持（字段名统一为 `plan?: string`） |
| **观众画面渲染**             | 不展示                                     | 绝不展示                                                                             |
| **演讲者视图 (`Notes (S)`)** | 展示（`<aside class="notes">`）            | **绝不混入** `<aside class="notes">`                                                 |
| **Standalone HTML 导出**     | 保留演讲者提词                             | **默认不包含**任何层级的 `plan`（防止外发分享时泄漏内部规划/迭代草稿）               |
| **YAML 持久化**              | 完整保留                                   | 完整保留，经 MCP/Actions 读写与 `checkpoint`/`finish` 保存时不丢失                   |

### 3.4 对 MCP 工具与 Actions 的影响

为了让 Agent 能够自然地按章节策划、调整结构并读写三层
`plan`，`bundles/slides-app` 的 Working Model、Actions 与 MCP
Tools 需覆盖以下能力：

1. **读取能力**：
   - `read_deck` 返回完整的 `deck`（含 `sections` 及 Deck / Section / Slide 三层
     `plan`），便于 Agent 一次掌握全盘大纲、空章节与各层规划意图。
2. **Deck 级元信息更新**：
   - `update_deck_meta` 支持设置或清空 Deck 级 `plan`（与其他可选字段保持一致的
     `string | null | undefined` 语义）。
3. **Section 管理能力**：
   - 支持创建/更新 Section（设置 `id`、`title`、可选 `description`、可选 `plan`
     及插入/移动位置；新建章节默认允许空 `slides: []`）。
   - 支持删除 Section（明确防误删策略，例如默认仅允许删除空章节，或显式确认删除含页章节）。
   - 支持重排 Sections（按 `sectionIds` 精确排列）。
4. **Slide 管理能力适配**：
   - `upsert_slide`：支持设置/更新/清空单页 `plan`；新增页面时必须指定目标
     `sectionId`（并支持可选章节内 `index`）；更新已有页面时若未指定 `sectionId`
     则保留在原章节，指定新 `sectionId` 则支持跨章节移动。
   - `delete_slide`：按全局唯一的 `slide.id` 从所属章节中删除页面。
   - `reorder_slides`：适配章节结构，支持指定 `sectionId`
     进行章节内页面重排（或支持显式跨章节编排，具体接口形态在 `technical-spec`
     确定）。

### 3.5 对 Web UI 与 Standalone HTML 导出的影响

1. **Web UI（编辑器/预览态）**：
   - **HUD 章节上下文**：在 HUD 中展示当前所处章节标题（以及整体页码进度），在 0 页大纲状态下也能正常显示 Deck 标题、章节数量与状态而不崩溃。
   - **默认收起的只读规划与大纲面板**：提供一个与
     `Notes (S)`（演讲者提词）明确分离的只读面板/抽屉（默认收起，不干扰演示画面），用于查看：
     - Deck 级 `plan`；
     - 完整章节大纲（包括当前尚无页面的空章节）及每个章节的
       `plan`，支持点击有页面的章节/页面快速跳转；
     - 当前所处 Section 与当前 Slide 的 `plan`。
   - **热重载兼容**：轮询刷新（`getDeckState`）在章节或页面增删重排、或从空大纲逐步填充页面时，能稳定同步并保持合理的当前浏览位置。
2. **Standalone HTML 导出（外发演示态）**：
   - 按线性顺序正常渲染所有章节内的页面，支持翻页与演讲者提词（`Notes (S)`）。
   - **不包含**任何层级的 `plan` 内容，确保外发文件干净安全。

### 3.6 对 `packages/slides-spec` 公共契约的影响

- `slideDeckSchema` 与 `SlideDeckDocument` / `SlideDeckSection` /
  `SlideDeckItem` 类型：统一采用顶层 `sections`（移除顶层
  `slides`），并在 Deck、Section、Slide 三层支持可选 `plan?: string`。
- `parseSlideDeck` / `stringifySlideDeck`：严格校验 `sections`、`section.id`
  唯一性、`slide.id` 全局唯一性及合法字段集，并保证 `plan`
  在 YAML 往返序列化中无损保留。
- `SlideRenderMeta` 与 `renderDeckSections`：遍历 `deck.sections`
  线性渲染页面，向模板注入章节上下文，输出中携带章节归属信息；严禁将 `plan`
  渲染进 HTML `<aside class="notes">`。
- `assembleSelfContainedDeck`：适配 `deck.sections`
  遍历进行模板引用校验、数据校验与打包。

---

## 4. 非目标（Non-Goals）

以下内容明确不在本次需求范围内：

1. **不做旧版扁平 `slides` 的长期双轨兼容**：明确采用破坏性升级，统一为
   `sections` 结构。
2. **不做 Web UI 可视化编辑**：不在 Web UI 中新增章节拖拽排序或直接编辑 `plan`
   的表单（写操作仍由 `deck.yaml` 与 MCP Tools 承担）。
3. **不做多层嵌套子章节（Sub-sections）**：仅支持 `Deck -> sections -> slides`
   一级章节结构，不支持任意深度嵌套。
4. **不做 Reveal.js 二维垂直栈布局**：渲染固定为一维线性放映。
5. **不自动生成章节过渡页幻灯片**：不隐式注入未在 `slides` 中声明的虚拟页面。
6. **不修改既有 Slide
   Template 协议版本（`SLIDE_TEMPLATE_PROTOCOL_VERSION`）**：现有模板包无需改造即可工作，模板仅按需消费
   `meta` 中新增的章节字段。
7. **不改变 Reveal.js 演讲者提词（`notes`）既有行为**：单页 `notes`
   字段名与渲染逻辑保持不变。

---

## 5. 验收标准

1. **Schema 与校验验收**：
   - `deck.yaml` 必须以 `sections` 组织页面；顶层扁平 `slides` 被严格拒绝；空
     `section.slides: []` 及整份 Deck 仅含空章节（0 slides）均为合法状态。
   - 校验 `section.id` 唯一性与跨章节 `slide.id` 全局唯一性。
   - Deck、Section、Slide 三层均支持 `plan?: string`，且 `parseSlideDeck` ->
     `stringifySlideDeck` 往返无损；未声明字段仍被严格拒绝。
2. **演讲者提词与 `plan` 隔离验收**：
   - 渲染结果中的 `<aside class="notes">` 仅包含
     `slide.notes`，绝不包含任何层级的 `plan`。
   - Standalone HTML 导出产物中不包含任何 `plan` 文本。
3. **渲染与打包验收**：
   - `renderDeckSections` 按章节和页序线性输出
     `<section>`，附带章节语义属性并向模板 `SlideRenderMeta`
     注入章节上下文；0 页大纲状态下可安全渲染。
   - `assembleSelfContainedDeck` 正确校验并打包基于 `sections` 的 Deck。
4. **MCP 与 Actions 验收**：
   - 通过 MCP Tools 可完整读取 `sections` 与三层
     `plan`，可完成“先建空章节并写章节 `plan` -> 再建页面并写页面 `plan`
     -> 再丰富页面 `data`/`notes` -> 调整 `plan` 与重排章节/页面”的完整闭环，且
     `checkpoint_deck` / `finish_deck` 保存后重新加载一致。
5. **Web UI 验收**：
   - HUD 显示当前章节上下文，0 页大纲状态与热重载同步均正常。
   - 提供与 `Notes (S)` 分离且默认收起的只读面板，可查看 Deck / Section /
     Slide 三层 `plan` 与完整章节大纲（含空章节）。
6. **仓库一致性验收**：
   - 仓库内所有既有测试、fixtures、模板样例均完成适配并通过校验。

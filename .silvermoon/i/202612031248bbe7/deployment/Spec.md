# 部署交付物：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

> Idea: `202612031248bbe7` (`slides-sections-and-notes`)
> 阶段: `deployment`
> 上游依据: `implementation/Spec.md`（实现 Commits
> `1f8008319ba3b5257e3346b413a859b412b35b50`、`4ecd2c77794616502c6414e028488b8f12e192c9`）

## 1. 部署与交付物形态

本次变更交付范围限定于本仓内置包与 Bundle 构建产物（未执行 npm 远端发布或生产环境推送）：

- **`@ipab/slides-spec`**（`packages/slides-spec/dist`）：`version: 2` Deck
  Schema、`SlideDeckSection`、`flattenDeckSlides`、章节渲染元数据与打包组装能力。
- **`@ipab/slides-templates`**（`bundles/slides-templates/dist/example-deck` 与
  `dist/example-deck.car`）：已升级为 `version: 2` + 3 章节 + 三层 `plan`
  的自包含示例 Deck Bundle（并修复 `two-column` 模板在 Reveal.js Overview 下的
  `<section>` 嵌套拆页问题）。
- **`@ipab/slides-app`**（`bundles/slides-app/dist/app.car`）：已通过 Vite 前端构建、`prepareApp`
  派生 `supportedTypes`（匹配新 `slideDeckType` Schema CID）与 Bundle
  Entry 校验的自包含 Open App
  Bundle（本次构建 CID：`bafybeiapjd75u7wb4xnlqinqi7tpoyhsdpwos3tkisfyksgwvnpoaxz6um`）。

## 2. Agent 本地自验结果

1. **包构建与产物校验**：
   - `pnpm --filter @ipab/slides-spec... build`：**PASS**
   - `pnpm --filter @ipab/slides-templates build`：**PASS**（生成并验证
     `dist/example-deck.car`）
   - `pnpm --filter @ipab/slides-app... build`：**PASS**（生成并通过
     `Entry validation: validated` 的 `dist/app.car`）
2. **类型检查、Lint 与单包覆盖率**：
   - `@ipab/slides-spec`：`typecheck` + `test-coverage`（24/24 PASS，Stmts
     99.31% / Branches 91.72% / Funcs 100% / Lines 99.65%）
   - `@ipab/slides-templates`：`test-coverage`（8/8 PASS，100% 全指标覆盖）
   - `@ipab/slides-app`：`typecheck` + `test-coverage`（16/16 PASS，Stmts 98.40%
     / Branches 93.26% / Funcs 97.72% / Lines 99.58%）
   - `@ipab/slide-template-viewer`：`test`（26/26 PASS，零改动回归通过）
   - 全仓 `build` / `lint-package` / `typecheck` / `lint --max-warnings=0` /
     `test-ci`：**PASS**

## 3. 用户亲手验收结果

用户已通过本地实时运行的 `ipab open` 实例亲手操作验证升级后的
`example-deck.car` 与 `slides-app`，确认以下体验后明确验收通过：

- 顶部 HUD 章节上下文随翻页实时切换；
- `Author View` <-> `Play View` 视图切换：Author View 左侧缩小显示
  slide、下方同步展示当前页 Speaker Notes、右侧侧边栏展示 Deck / Section /
  Slide 三层 `plan` 与章节大纲并支持点击跳转；Hide HUD 时自动退出 Author View
  恢复全屏 Play View；
- `two-column` 模板在 Reveal.js Overview
  下不再出现嵌套拆页问题（更进一步的 Overview 体验优化留待后续独立演进）；
- 演讲者提词与 Export HTML 严格隔离 `plan` 内容；
- 全仓 `pnpm check`（含
  `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）100%
  PASS。

# 部署交付物：IPAB Builtin Slides 章节结构（`sections`）与演进规划备注（`plan`）

> Idea: `202612031248bbe7` (`slides-sections-and-notes`)
> 阶段: `deployment`
> 上游依据: `implementation/Spec.md`（实现 Commit
> `1f8008319ba3b5257e3346b413a859b412b35b50`）

## 1. 部署与交付物形态

本次变更交付范围限定于本仓内置包与 Bundle 构建产物（未执行 npm 远端发布或生产环境推送）：

- **`@ipab/slides-spec`**（`packages/slides-spec/dist`）：`version: 2` Deck
  Schema、`SlideDeckSection`、`flattenDeckSlides`、章节渲染元数据与打包组装能力。
- **`@ipab/slides-templates`**（`bundles/slides-templates/dist/example-deck` 与
  `dist/example-deck.car`）：已升级为 `version: 2` + 3 章节 + 三层 `plan`
  的自包含示例 Deck Bundle。
- **`@ipab/slides-app`**（`bundles/slides-app/dist/app.car`）：已通过 Vite 前端构建、`prepareApp`
  派生 `supportedTypes`（匹配新 `slideDeckType` Schema CID）与 Bundle
  Entry 校验的自包含 Open App
  Bundle（本次构建 CID：`bafybeierbuxnbfjxj6ktwzmssbxibkstkrjgn7l2xobi62hcgmtchvjidq`）。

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

## 3. 用户亲手验收指引

您可以通过以下方式直接体验与验证实际产物：

1. **查看升级后的示例 Deck**：打开
   `bundles/slides-templates/example/deck.yaml`，确认 `version: 2`、`sections`
   组织结构以及 Deck / Section / Slide 三层 `plan` 与单页 `notes` 的清晰分离。
2. **使用 Open App 打开示例 Deck**（如 `ipab open` 加载
   `bundles/slides-app/dist/app.car` 与
   `bundles/slides-templates/dist/example-deck.car`）：
   - 在 Web UI 顶部 HUD 观察当前章节名称随翻页实时切换；
   - 点击 **Plan & Outline** 打开只读抽屉查看三层 `plan` 与章节大纲（按 `Esc`
     关闭不误触发 Overview），点击章节或页面条目快速跳转；
   - 点击 **Notes (S)** 与 **Export HTML**，确认演讲者提词正常且不包含任何层级的
     `plan`；
   - 通过 MCP 调用 `upsert_section` / `upsert_slide` / `reorder_sections` /
     `reorder_slides` / `delete_section`
     体验从空章节大纲逐步细化页面并实时热重载同步。

待您亲手验收并明确同意后，我将记录 `deployment` 阶段的
`accept`（`authority: "user"`），完成本 Idea 的全部 Silvermoon 生命周期闭环。

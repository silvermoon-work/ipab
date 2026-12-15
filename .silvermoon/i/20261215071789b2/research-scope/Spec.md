# 调研范围：Bundle Preview 协议演进（`thumbnail` 与多页/可矢量化 `snapshots`）

> Idea：`20261215071789b2`；alias：`bundle-preview-snapshots`。
> 请逐项确认「用户关注」勾选列（`[x]` 表示核心关注，调研结果写入
> `technical-spec/Spec.md`；`[ ]` 表示由 Agent 补充调研，调研结果写入
> `technical-spec/Supplemental.md`），并欢迎补充你关注的其他问题。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | **`snapshots` 清单 Schema 与向后兼容设计**：在现有 `.bundle-preview.yaml`（`title`、`description`、`layout`、`thumbnail`）基础上，如何定义 `snapshots` 数组的字段集合（`id`、`title`、`path`、`alt`、`width`、`height` 等必选/可选与唯一性约束）、条目上限与存量兼容策略？                                                        |
| [x]      | **跨消费端展示形式与公共渲染组件设计**：面向所有需要渲染 Bundle `snapshots` 的消费端（System Console、Swarm Explorer、文档/笔记宿主、Open App 等），`snapshots` 应提供哪些展示形式与交互模式（多页翻页/视图切换、单条按 `id` 嵌入、无 `snapshots` 回退），公共渲染组件应如何设计其包归属、组件形态、样式隔离与数据/资源加载契约？ |
| [ ]      | **Safe Static SVG 静态安全校验规范**：在 `snapshots` 层允许 `image/svg+xml` 时，静态校验应采用怎样的白名单/黑名单策略（XML 解析与结构校验、拒绝 `<script>` / `on*` / `<foreignObject>` / SMIL 动画 / 外部 URI / 危险 `href` / XML 实体展开等），以及如何校验尺寸与编码？                                                          |
| [ ]      | **宿主 SVG 安全交付与渲染边界**：Daemon HTTP 端点与前端消费端应如何配合（`Content-Type: image/svg+xml`、`X-Content-Type-Options: nosniff`、严格响应头 CSP、强制 `<img>` 渲染、作用域鉴权与不可变缓存），确保 SVG 在任何访问路径下均无法执行脚本？                                                                                 |
| [ ]      | **按需浅读 API 与外部文档精确引用契约**：`@ipab/bundle` 的 `readBundleCardPreview(s)` 与新增快照读取 API 应如何拆分元数据浅读与按 `id` 字节浅读？外部 Markdown/报告/幻灯片如何通过稳定 `id`（及回退规则）引用指定快照？                                                                                                           |
| [ ]      | **构建期与运行期产出体验（Builder & Open SDK）**：`@ipab/bundle-builder`（`withBundleCardPreview` 等）与 `@ipab/open-sdk`（`createCardPreviewPatch` 等）应如何扩展 API，支持 App（如 UML Studio、Slides）在保存/构建时便捷产出 `thumbnail` + 多条 `snapshots`？                                                                   |
| [ ]      | **体积与数量预算（Manifest / 单条 Snapshot / 总量上限）**：现有清单上限（16 KiB 默认 / 64 KiB 最大）与单图上限（512 KiB 默认 / 2 MiB 最大）在引入多条 `snapshots` 与高分光栅图/SVG 后应如何设定合理默认值与可配置上限？                                                                                                           |
| [ ]      | **降级与容错语义（Strict vs Graceful）**：当清单中某条 snapshot 存在路径非法、重复 `id`、SVG 校验失败、体积超限或离线缺块时，构建期严格校验与运行期宽容读取（单条降级 vs 整体降级）应分别如何处理？                                                                                                                               |
| [ ]      | **Daemon 路由、缓存与作用域授权扩展**：`daemon-preview-assets.ts` 与 `BundleCardPreviewCache` 如何扩展 `/ui/preview/snapshot/<bundleCid>/<snapshotId>`（或等价端点），复用既有 CID 作用域授权与缓存淘汰策略？                                                                                                                     |
| [ ]      | **Authoring 路径保护与未适配 App 保存兼容性**：`apps/cli/src/authoring.ts` 与 `OpenSession.save` 如何保护 `snapshots` 引用路径免受 ignore/输出冲突，以及当未感知 `snapshots` 的存量 App 派生 Bundle 时如何保持既有行为一致？                                                                                                      |
| [ ]      | **测试样本与安全负例覆盖策略**：如何在 `packages/bundle`、`packages/open-sdk`、`apps/cli`、公共渲染组件包与 `bundles/system-console` 中构造覆盖多页光栅、Safe Static SVG 正例及各类 SVG 攻击向量负例的自动化测试套件？                                                                                                            |

# 调研范围：Artifact Bundle 声明式卡片预览元数据（Card Preview Metadata）

> Idea：`2026121401209187`；alias：`artifact-card-preview`。
> 请逐项确认「用户关注」勾选列（`[x]` 表示核心关注，调研结果写入
> `technical-spec/Spec.md`；`[ ]` 表示由 Agent 补充调研，调研结果写入
> `technical-spec/Supplemental.md`），并欢迎补充你关注的其他问题。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [x]      | **元数据载体形态与 `.bundle.yaml` 兼容性**：声明式卡片预览元数据应以独立可选控制文件承载，还是扩展 `.bundle.yaml` 可选字段？如何与现有 `parseBundleManifest` 的严格未知键校验、存量 Bundle 验证、TID 计算不变量及隐藏内部文件规则完全兼容？                                                                        |
| [x]      | **字段模型与网页卡片标准对齐**：参考 **Open Graph Protocol**、**Twitter Cards** 与 **oEmbed**，如何定义本地离线自包含的卡片元数据字段集（`title`、`description`、静态 `thumbnail` 及其附属属性如 `alt`、宽高/比例、可选卡片版式提示等），以及与 `.bundle.yaml` 既有 `title`/`description` 的覆盖与回退优先级语义？ |
| [x]      | **静态缩略图安全边界与校验规则**：缩略图允许的安全静态图片 MIME 白名单（含是否排除 SVG 等可嵌入脚本格式）、魔数与扩展名校验、防路径穿越与隐藏控制文件冲突规则，以及单图字节上限与元数据体积上限应如何定义？                                                                                                        |
| [x]      | **免子进程批量提取与缩略图安全交付链路**：`@ipab/bundle` 与 Daemon（含只读元数据查询、`fs_ls`/`fs_stat`/`fs_get` 及静态资产托管体系）如何支持父 App 零子进程批量读取多条 Artifact 的卡片元数据，并高效、安全地交付静态缩略图资源？                                                                                 |
| [x]      | **存量回退与异常安全降级语义**：当存量 Bundle 缺失预览元数据或缩略图，或元数据/缩略图出现路径非法、MIME 不合法、体积超限或离线缺块时，构建期校验与运行期只读渲染分别应如何拒绝或安全降级？                                                                                                                         |
| [x]      | **消费端批量渲染与并行 Idea `20261214012076fc` 的交互衔接**：首批消费端（如 System Console 的浏览视图或 SDK 示例）如何以统一卡片数据结构渲染高密度 Artifact 列表，并定义点击/双击展开至完整 Embedded App Session（`20261214012076fc`）的标准解耦衔接契约？                                                         |
| [x]      | **构建期与运行期产出约定（Builder & Open SDK）**：`@ipab/bundle-builder` 与 `@ipab/open-sdk`（`OpenSession.save` / `deriveBundle`）应如何提供约定或辅助能力，使作者与第三方 App 在打包或保存 Artifact 时可声明、校验并附带卡片元数据与静态缩略图？                                                                 |
| [ ]      | **浅层 UnixFS 读取与高密度批量性能预算**：基于 `openBundle(..., { shallow: true })` 与既有 Swarm inspection cache，单屏批量提取数十至上百个 Artifact 卡片元数据时如何控制块读取次数、并发度、缓存失效与内存开销？                                                                                                  |
| [ ]      | **缩略图 HTTP 响应头、不可变缓存与作用域隔离**：Daemon 提供静态缩略图交付端点时，如何复用或扩展 `daemon-static-assets.ts` 的响应安全头（`Content-Type`、`X-Content-Type-Options: nosniff`、`CSP`）、不可变 CID 强缓存与访问作用域边界？                                                                            |
| [ ]      | **未适配 App 在 `OpenSession.save` 下的预览保留与更新边界**：当未感知卡片元数据的存量 App 通过 `OpenSession.save` 派生新 Bundle，或支持预览的 App 更新内容与缩略图时，现有补丁机制与保护路径规则应如何处理？                                                                                                       |
| [ ]      | **跨宿主（Daemon Web UI vs 外部 MCP Host）缩略图交付适配**：在 Daemon 本地 Web UI 与可能受限的外部 MCP Apps Host 环境中，卡片缩略图地址引用与回退展示如何保持一致且安全？                                                                                                                                          |
| [ ]      | **仓内内置 Bundle 与测试样本覆盖范围**：仓内既有内置 Bundle（如 `open-note` 内容样本、System Console 演示或专用 fixture）中，如何组织最小且具代表性的正反例测试样本以覆盖完整验收标准？                                                                                                                            |

# IPAB Wiki

本目录用于集中定义 **IPAB（InterPlanetary Artifact Bench）** 项目的核心概念、
边界与统一术语，按**每个核心概念一篇文档**的方式持续增量维护。

> 术语口径说明：本 Wiki 以最新确认的统一术语为准。现有历史文档或代码中如仍沿用
> 旧称，各词条会在“历史术语对照”中明确标注映射关系。

## 核心概念目录

- [Artifact Bundle](./artifact-bundle.md) — IPAB 中可寻址、可校验、可被应用理
  解与操作的基本内容单元。
- [Version Bundle](./version-bundle.md) — 用于将不可变的 Artifact Bundle 快照
  串联成版本演进链的特殊 Artifact Bundle。

## 历史档案（0.3 已退役）

- [Swarm](./archive/swarm.md) — 前代单机 `local` 与自托管 Hub 的共享域。
- [Member](./archive/member.md) — 前代自托管 Hub 的成员模型。

## 编写约定

- 每篇文档只聚焦一个核心概念，说清：**定义、结构与不变量、边界与关系、历史术
  语对照**。
- 具体命令用法、实现细节和发布流程仍归属 `docs/` 与各包 `README.md`，Wiki 保持
  概念层清晰稳定。

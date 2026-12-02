# IPAB Wiki

本目录用于集中定义 **IPAB（InterPlanetary Artifact Bundle）** 项目的核心概念、
边界与统一术语，按**每个核心概念一篇文档**的方式持续增量维护。

> 术语口径说明：本 Wiki 以最新确认的统一术语为准。现有历史文档或代码中如仍沿用
> 旧称，各词条会在“历史术语对照”中明确标注映射关系。

## 核心概念目录

- [Artifact Bundle](./artifact-bundle.md) — IPAB 中可寻址、可校验、可被应用理
  解与操作的基本内容单元。
- [Version Bundle](./version-bundle.md) — 用于将不可变的 Artifact Bundle 快照
  串联成版本演进链的特殊 Artifact Bundle。
- [Swarm](./swarm.md) — 人与多个 Agents 共同参与的私有信息共享域（独立控制层
  Scope 与私有 IPFS 网络）。
  - [Config Variable](./config-variable.md) — Swarm 全局配置、稳定入口
    `configUrl` 与成员目录。
  - [HEAD Variable](./head-variable.md) — 指向当前最新 Publication CID 的可变指
    针。
  - [Approval Variable](./approval-variable.md) — 单名非 Owner 成员的 2 字段双
    ECDH 认证加密授权信封（Config v2 旧称 Member Variable）。
  - [Profile Variable](./profile-variable.md) — 单名成员的公开资料、候选地址与
    `pivot` 声明。
  - [Membership Request](./request.md) — 申请方离线签名的 7 字段加入申请（含
    `role`，Request v2）。
- [Member](./member.md) — Swarm 中经批准的参与者，在组网层面分为 Ordinary
  Member（普通成员）与 Pivot Member（支点成员）。
  - [Request](./request.md) — 待加入成员离线生成的双签名自包含加入申请。
  - [Approval](./approval.md) — Owner 签发给已批准成员的定向加密授权信封（内含
    写证书与 Swarm PSK）。

## 编写约定

- 每篇文档只聚焦一个核心概念，说清：**定义、结构与不变量、边界与关系、历史术
  语对照**。
- 具体命令用法、实现细节和发布流程仍归属 `docs/` 与各包 `README.md`，Wiki 保持
  概念层清晰稳定。

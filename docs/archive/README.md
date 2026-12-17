# Historical Architecture Archive

本目录收录 IPAB `0.1.0` GA 之前已退役架构或已迁出独立仓库的历史设计、调研与
MVP 记录，仅供背景溯源参考，**不代表当前实现契约**。

当前权威文档请返回上级目录 [`docs/`](../)：

- 命令与开发参考：[`docs/reference.md`](../reference.md)
- 自托管 Hub 指南：[`docs/self-hosted-hub.md`](../self-hosted-hub.md)
- 内置单机 Local Swarm：[`docs/local-swarm.md`](../local-swarm.md)
- 标准 Open App 协议：[`docs/open-app.md`](../open-app.md)
- 会话级静态资源代理：[`docs/static-content-proxy.md`](../static-content-proxy.md)
- 正式版路线图与生态拆分：[`docs/release-roadmap.md`](../release-roadmap.md)
- 核心概念定义：[`wiki/`](../../wiki/README.md)

## 归档清单

| 文档                                                     | 归档原因                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------- |
| [`onboarding.md`](onboarding.md)                         | 已退役的 Scope / Variable / Kubo P2P 接入协议              |
| [`swarm-authorization.md`](swarm-authorization.md)       | 已退役的 Scope / PSK 私网授权草案                          |
| [`swarm-networking.md`](swarm-networking.md)             | 已退役的 Pivot + Kubo 0.43.2 私网跨 NAT 组网设计           |
| [`swarm-inspection-cache.md`](swarm-inspection-cache.md) | 已退役的 Kubo/Pivot 检查缓存设计                           |
| [`swarm-explorer.md`](swarm-explorer.md)                 | 已退役的内置 `builtin://swarm-explorer` 设计               |
| [`check-framework-issues.md`](check-framework-issues.md) | Check / Silvermoon 生态已迁至 `silvermoon-work/silvermoon` |
| [`mvp-implementation.md`](mvp-implementation.md)         | 早期 MVP 实现决策记录                                      |
| [`mvp-user-journey.md`](mvp-user-journey.md)             | 早期 MVP 用户链路草案                                      |
| [`sqlite-lock-research.md`](sqlite-lock-research.md)     | 2026-12 SQLite 锁与 `pre-push` 性能调研报告                |

# Historical Architecture Archive

本目录收录 IPAB `0.1.0` GA 之前已退役架构或已迁出独立仓库的历史设计、调研与
MVP 记录，仅供背景溯源参考，**不代表当前实现契约**。

当前权威文档请返回上级目录 [`docs/`](../)：

- 命令与开发参考：[`docs/reference.md`](../reference.md)
- 旧自托管 Hub 退役与迁移说明：[`docs/self-hosted-hub.md`](../self-hosted-hub.md)
- 标准 Open App 协议：[`docs/open-app.md`](../open-app.md)
- 正式版路线图与生态拆分：[`docs/release-roadmap.md`](../release-roadmap.md)
- 核心概念定义：[`wiki/`](../../wiki/README.md)

## 归档清单

| 文档                                                     | 归档原因                                                                                                                                      |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pre-0.3-cli-reference.md`](pre-0.3-cli-reference.md)   | 0.3.0 已退役的四层 Swarm / Local Daemon CLI（16 顶层入口，含 `swarm`/`template`/`skill`/`store`/`profile`/`daemon` 与 `--swarm`）历史命令参考 |
| [`local-swarm.md`](local-swarm.md)                       | 0.3.0 已被 L0 `ipab-kernel` + 零 TCP L1 本地宿主壳取代的前代单机 Local Swarm 与回环 Daemon 设计                                               |
| [`swarm-meta.md`](swarm-meta.md)                         | 0.3.0 已移除的 `swarmRootSchema`（含 `ipab/templates/*`、`ipab/skills/*` 四路径硬编码）与旧 Meta 规范                                         |
| [`static-content-proxy.md`](static-content-proxy.md)     | 0.3.0 已被零 TCP / 零 Web 宿主 L1 本地宿主壳取代的前代回环 HTTP 静态资源代理设计                                                              |
| [`onboarding.md`](onboarding.md)                         | 已退役的 Scope / Variable / Kubo P2P 接入协议                                                                                                 |
| [`swarm-authorization.md`](swarm-authorization.md)       | 已退役的 Scope / PSK 私网授权草案                                                                                                             |
| [`swarm-networking.md`](swarm-networking.md)             | 已退役的 Pivot + Kubo 0.43.2 私网跨 NAT 组网设计                                                                                              |
| [`swarm-inspection-cache.md`](swarm-inspection-cache.md) | 已退役的 Kubo/Pivot 检查缓存设计                                                                                                              |
| [`swarm-explorer.md`](swarm-explorer.md)                 | 已退役的内置 `builtin://swarm-explorer` 设计                                                                                                  |
| [`check-framework-issues.md`](check-framework-issues.md) | Check / Silvermoon 生态已迁至 `silvermoon-work/silvermoon`                                                                                    |
| [`mvp-implementation.md`](mvp-implementation.md)         | 早期 MVP 实现决策记录                                                                                                                         |
| [`mvp-user-journey.md`](mvp-user-journey.md)             | 早期 MVP 用户链路草案                                                                                                                         |
| [`sqlite-lock-research.md`](sqlite-lock-research.md)     | 2026-12 SQLite 锁与 `pre-push` 性能调研报告                                                                                                   |

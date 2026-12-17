# 调研范围：普通 App 默认支持受限子会话嵌入

> Idea：`202612170744f79e`；alias：`default-session-embed`。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------ |
| [x]      | 普通 App 视图的 `frame-src` CSP 与 `viewGrant` 发放策略：应在启动期默认放行回环嵌入帧，还是仅在打开通道后放行？    |
| [x]      | `builtin://console` 特权路径（`kind: "session"` 与 `console.*`）如何与默认开放的普通 App `scoped-app` 路径隔离？   |
| [x]      | 移除 `capabilities: [session.embed]`、`ipab-capabilities.v1.json`、`embedCapability` 后对 CLI/MCP/构建契约的影响？ |
| [ ]      | `DaemonService`、`SessionRegistry`、`ContextHandler`、`ValidatedAppCache` 中所有残留的白名单与声明状态如何清理？   |
| [ ]      | 既有测试（特别是 CSP、静态资源、边界安全和 E2E 测试）与文档需要哪些同步调整？                                      |

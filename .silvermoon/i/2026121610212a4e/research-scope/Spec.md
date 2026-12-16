| 用户关注 | 调研问题                                                                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [x]      | Q1：Windows 状态存储与受保护文件 ACL 校验/保护如何消除高频拉起 `powershell.exe` 带来的数秒级开销，同时完整保持 account-only、Owner 校验、防重解析点、不向既有子文件传播及 fail-closed？    |
| [x]      | Q2：`validatedBundle` 与 `loadApp` 移除逐块 `owner.retain` 是否 100% 覆盖 `openBundle` 访问的全部 CID？如何消除 `resolveScopedTarget` 与 `handleRunPrepare` 间的重复校验并保无损取消语义？ |
| [x]      | Q3：`ContextHandler`（`ipc.ts`）如何消除普通 Content Bundle 每次 `get` / `read` 重复 `openBundle(shallow)` 与 `owner.retain` 并提升多目录遍历吞吐，以及如何界定与 `@ipab/open-sdk` 边界？  |
| [x]      | Q4：`openEmbed` 应如何与 `DEFAULT_STARTUP_TIMEOUT_MS`、`EmbedLimitsConfig`（含 `TC-E01` 及 `@ipab/mcp-apps-sdk`）分层对齐？如何拆分超时错误码与 `EMBED_REVOKED` 并确保超时后确定性清理？   |
| [x]      | Q5：如何构建覆盖 Windows 大型多目录自闭环 Bundle 启动性能与第三方 `IPAB_SESSION_EMBED_ALLOWLIST` 嵌入闭环（含冷启动、保存回流、超时 vs 吊销）的自动化与端到端回归门禁？                    |
| [ ]      | Q6：Windows ACL 加速机制在进程退出、异常崩溃、并发序列化、特殊路径字符及既有单测 Mock（`protected-files` / `state-storage-platform`）下应如何设计边界与回退保护？                          |
| [ ]      | Q7：新增超时错误码在 JSON-RPC、HTTP 嵌入壳（`daemon-browser-host`）、诊断日志及开发文档（`docs/open-app.md`）中的联动映射与向后兼容约束是什么？                                            |

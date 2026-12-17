# 调研范围：System Console 回归普通 App（移除 `builtin://console` 与 `builtin://<app>`，支持裸 `<name>` 解析）

> Idea：`202612171222c1f3`；alias：`console-as-normal-app`。

## 待调研关键问题

| 用户关注 | 编号 | 调研问题                                                                                                                                                                                                                       |
| -------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [x]      | Q1   | 统一 App 引用解析顺序与 CLI/Daemon 传参边界：如何避免 CLI `resolveLocalPathIfPresent` 提前 `lstat` 劫持裸 `<name>`，以及 `ipab/apps/<name>` 未命中时的精确回退链、`*.car` 等边界应如何处理？                                   |
| [x]      | Q2   | 当默认 Swarm 非 `local`（如已切换至远程 Hub Swarm）且未显式传 `--swarm` 时，裸 `<name>` 在目标 Swarm `ipab/apps` 未命中时的作用域与回退策略应采用严格单 Swarm 还是回退 `local` Swarm？                                         |
| [x]      | Q3   | 移除 `builtin://console` 后，`console.cid` / `IPAB_CONSOLE_CID` 的职责收敛、特权授予防提权边界，以及 `EmbedSessionManager` / `resolveScopedTarget` 去除 `BUILTIN_CONSOLE_URI` 哨兵后的防嵌套与防自嵌入身份识别机制应如何设计？ |
| [x]      | Q4   | `builtin://` URI 与内置基础设施的彻底瘦身范围：`builtin-uri.ts`、`builtin-apps.ts`、`builtins.ts`、`state.ts`、绑定逻辑中的 `builtinDefault` 等哪些必须清理，哪些 `builtin://schema/*` 必须保留？                              |
| [ ]      | Q5   | `ipab doctor` 的 `system-console` 检查语义与引导文案应如何调整，以同时准确反映 `local` Swarm `ipab/apps` 安装状态与 `console.cid` 特权授权状态？                                                                               |
| [ ]      | Q6   | `fs get` / `bundle export` / `session_exec` / `session_open` / `app_inspect` / `app_associate` / `daemon_status` 与 CLI help、用户文档、Agent Skill 的受影响清单及对应错误码/文案更新策略是什么？                              |

# 调研范围

> 本文件是 `research-scope`
> 阶段的主入口，只列出待调研的关键问题，不写技术风险、不确定点或结论。请确认哪些属于你重点关注的问题（将放入
> `technical-spec/Spec.md`
> 核心设计），并可补充其他你关注的问题；其余问题将作为 Agent 补充调研写入
> `technical-spec/Supplemental.md`。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                                                                                                                         |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ ]      | **Q1. 同目标复用匹配键与并发去重**：`ipab://<swarm>/<path>`（含 Swarm 别名/URL/默认 Swarm 归一化）、裸 CID、本地目录/`.car`（规范化绝对路径 + 快照 CID）与 App CID 如何组成稳定的匹配键，以及并发打开同一目标时如何避免重复拉起双进程？                                          |
| [ ]      | **Q2. CLI `ipab open` / `ipab exec` 统一 Daemon 托管与即时返回模型**：`ipab open` 与所有 `ipab exec` 改为委托 Daemon 托管并默认立即返回（含 `--wait`、`--new`、`--no-open`、`--json` 输出），普通非 MCP 批处理 App 的运行、日志/输出消费与退出码如何衔接？                       |
| [x]      | **Q3. 多端共享 Session 的内存状态实时同步机制**：Daemon 本地浏览器 Host、MCP Apps 嵌入式 `ui://ipab/session-host` 与 `@ipab/open-sdk` 之间如何推送与订阅 `revision`、Save 基线及生命周期变更，以实现多端免刷新实时同步并保护本地未提交（dirty）输入？                            |
| [ ]      | **Q4. Host 受控目标 URI 写回原语与权限边界**：Daemon `open-session` 扩展如何仅向通过可写 `ipab://<swarm>/<path>` 打开的 Session 授予最小权限的目标写回能力（IPC 方法、`expectCid` CAS 校验、结构化冲突返回 `currentCid`，以及允许 App 读取远端 `currentCid` 内容用于冲突解决）？ |
| [x]      | **Q5. `@ipab/open-sdk`（Layer 2）Save 与 Conflict Resolution 接口设计**：`@ipab/open-sdk` 中 `save` 与 `checkpoint` / `finish` 的职责与状态机划分、基线 `baseCid` 更新、MCP Tool / UI Action 暴露形式，以及 App 自定义 conflict resolution 流程的扩展点应如何设计？              |
| [x]      | **Q6. 复用与多次 Save 下的会话生命周期与示例适配**：已有 Session 被另一端复用时的 `viewportId` / `openBrowser` / `reused` 语义、会话结束或崩溃对多端视图的通知，以及现有内置示例（如 `open-note`）与 Demo 验证 App 的适配方式？                                                  |

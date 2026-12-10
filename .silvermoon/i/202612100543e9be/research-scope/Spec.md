# 调研范围：执行结果的便捷访问

> 本文件仅列出待调研的关键问题表格（不含技术风险、不确定点或调研结论）。标注
> `[x]` 的问题将在 `technical-spec/Spec.md` 中作为核心设计重点呈现，标注 `[ ]`
> 的问题将在 `technical-spec/Supplemental.md` 中作为补充设计呈现。

## 待调研关键问题

| 用户关注 | 调研问题                                                                                                                                                                               |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [x]      | `ipab fs cat` 的命令签名、参数选项（如字节偏移/长度上限、二进制强制输出、`--raw`、`--json`、`--refresh`/`--no-refresh`）与 stdout/stderr/退出码行为应如何设计？                        |
| [x]      | `ipab fs cat`、`ipab fs ls`、`ipab fs stat` 统一支持 Swarm 路径、`ipab://` URI、裸 `<CID>` 与 `<CID>/<subpath>` 时，目标解析优先级、与 `--swarm` 组合冲突提示及错误文案应如何规范？    |
| [x]      | `ipab exec` / `ipab open` 结束时的终端诊断输出，以及 `ipab history list` / `ipab history show` 的人类可读与 `--json` 输出应如何展示 `runs/<runId>/output` 挂载路径？                   |
| [x]      | `ipab history remove` 连带删除对应 `local` 挂载路径的显式参数命名、交互确认提示、默认行为及已删除/已覆盖挂载的 CLI 反馈应如何设计？                                                    |
| [x]      | `ipab fs cat` 在 TTY 与非 TTY（管道/重定向）场景下的二进制安全保护与目录/非文件 IPLD 块（raw / dag-cbor / directory）的提示体验应如何定义？                                            |
| [ ]      | `exec` / `open` 收尾阶段将 `outputCid` 实挂载至 `local` Swarm `runs/<runId>/output` 的并发写入串行化、CAS 重试与挂载失败容错机制应如何设计？                                           |
| [ ]      | SQLite `runs` 表改用弱引用（不再为新记录创建 `history:<runId>` hold）后，与 `output.retention` 配置、存量 `retention.owned === true` 旧记录及 `ipab store gc` 的兼容性边界应如何处理？ |
| [ ]      | Daemon HTTP API 与流式传输边界（突破 16 MiB JSON body 上限的字节流读取接口）及客户端协议应如何设计？                                                                                   |
| [ ]      | Daemon MCP 工具集（新增 `fs_cat`，增强 `fs_ls`、`fs_stat`、`fs_history`）的参数 Schema、返回结构与 CLI 行为应如何保持对称与向后兼容？                                                  |

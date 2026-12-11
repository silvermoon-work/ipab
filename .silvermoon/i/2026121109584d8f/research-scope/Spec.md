# 调研范围：IPAB CLI 命令体系重整与 OS 心智模型统一规划

> Idea ID：`2026121109584d8f`（`cli-command-redesign`）  
> 需求依据：`.silvermoon/i/2026121109584d8f/requirements/Spec.md`

## 待调研关键问题

<!-- 在“用户关注”列标记 [x]（用户关注）或 [ ]（Agent 补充调研），用户可直接勾选或追加新行。 -->

| 用户关注 | 调研问题 |
| -------- | -------- |
| [x] | Q01：现有 `apps/cli/src/cli.ts` 与 `apps/cli/src/hub-cli.ts` 的顶层命令分发、子命令路由、选项解析与校验器现状如何；收敛为 15 个顶层入口的完整命令树，并按零历史债原则彻底移除旧 Scope/Pivot 子命令、`swarm set`、`--force`/`--no-force`、`--local`、`--with-source`/`--without-source`、`--snapshot`、`--store-rpc` 等历史死参数与过期提示（含评估 `hub init`/`hub serve` 提示的去留），涉及哪些代码路径与帮助生成逻辑？ |
| [x] | Q02：全局选项（`--swarm`、`--json`、`--state-dir`、`--store-gateway`）如何从当前“仅前置或局部特例后置”改造为全命令前后置自由化；`ipab exec` 在 `APP` 前后参数的透传截断边界、多域写命令（`binding set/rm`）与单域命令重复 `--swarm` 报错、URI authority 与 `--swarm` 冲突（退出码 `2`），以及 `open`/`exec` 中本地前导 `/` 路径与 Swarm 路径消歧规则在解析层与执行层如何一致落地？ |
| [ ] | Q03：安全与覆写四元组（`--expect`/`--replace`/`--yes`/`--dry-run`）、刷新开关（`--refresh`/`--no-refresh`）、浏览器开关（`--open`/`--no-open`）、`fs cat --bytes` 字节上限校验（替换误用 `history.limit` 的 `--limit`）以及 stdout/stderr 与退出码契约（`0`/`1`/`2`/`3`/`130`/`143`），在现有全部命令中有哪些不一致点需要逐项对齐？ |
| [x] | Q04：`apps/cli/src/get.ts` 与 Daemon 侧现有导出实现如何区分普通 UnixFS 文件/目录、Bundle 与 Artifact；将 `ipab get` 收编为 `ipab fs get TARGET [-o DIRECTORY] [--raw]` 并升级为通用导出（支持 `runs/.../output` 等普通 UnixFS 目录/文件以及默认解包 Artifact、`--raw` 导出原始节点）时，目录落盘、单文件导出、嵌套路径、目标冲突处理与 JSON 输出契约应如何设计？ |
| [ ] | Q05：顶层 `ipab search` 与 `ipab publish` 收编为 `ipab fs search` 与 `ipab fs publish` 后，其参数校验（如 `--all`/`--current` 互斥、`--expect` 基线）、与 `fs ls/stat/cat/set/rm` 的共享上下文和 Daemon API 调用以及错误/输出格式存在哪些差异或重复逻辑需要收敛？ |
| [x] | Q06：现有活跃运行态 Session（`daemon-session-registry.ts`、`daemon-api.ts`）与终态执行历史（`history.ts`、持久化记录与输出挂载）的 ID 映射、数据结构与状态字段现状如何；合并为统一 `ipab session` 后，如何按 `SessionStatus v2` 8 状态模型（`starting`/`active`/`detached`/`disconnected`/`closing`/`finished`/`interrupted`/`crashed`）实现 `session list [--all] [--status ...]` 的默认过滤、归档包含、分页与过滤查询？ |
| [x] | Q07：`ipab session show/view/call/close/kill/rm` 分别需要复用或补齐哪些 Daemon HTTP/IPC 端点（`daemon-api.ts`、`daemon-client.ts`、`daemon-protocol.ts`）；其中 `session show` 对活跃态与终态的统一呈现、`session call` 的 `--args`/`--args-file` 传参、`session close` 的 `--save`/`--discard`/`--publish` 契约，以及 `session rm` 的多 ID/过滤条件与 `--delete-output`/`--yes` 保护如何闭环？ |
| [ ] | Q08：`ipab session kill SESSION_ID`（强制终止无响应或卡死会话进程、不保存、不等待优雅退出）在跨平台进程树终止（Windows/POSIX）、`SessionStatus v2` 终态精确归因与运行态资源/锁清理方面需要补齐哪些机制？ |
| [x] | Q09：`apps/cli/src/hub-cli.ts`、`hub-client.ts` 与 `swarm.ts` 中现有 `hub` 子命令并入 `ipab swarm`（`swarm member list/set/rm`、`swarm request list/approve/reject`、`swarm authority update`）时，如何合并重复的 `swarm members` 与 `hub member list`、拆分 `request review --approve|--reject` 为独立子命令，并保持客户端与独立服务端包 `@ipab/hub`（`ipab-hub`）的清晰边界？ |
| [ ] | Q10：原 `hub` 命令的 `--url`/`--hub-url`/`--hub-dir`/`--owner` 与常规 `--swarm` 目标定位如何统一（已登记 Swarm 通过 `--swarm` 自动解析目标，未登记 Hub 直连统一使用 `--url <HUB_URL> --owner <PUBKEY>`，彻底废除 `--hub-url`/`--hub-dir`）；同时 `ipab swarm status` 补齐 Meta 摘要与新增 `ipab swarm sync` 涉及哪些现有 Daemon/Hub 能力？ |
| [x] | Q11：全仓库中现有 `builtin:app.*`、`builtin:<schema>` 及相关内置引用（`builtins.ts`、`builtin-apps.ts`、`supported-schemas.ts`、`name-reference.ts` 及跨包定义）分布在哪里；统一切换为 `builtin://<name>`（如 `builtin://console`、`builtin://swarm-admin`）与 `builtin://schema/<name>`（如 `builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`）会影响哪些解析器、模板、测试与持久化记录？ |
| [x] | Q12：取消 `ipab daemon ui` 与 `ipab hub ui` 后，现有 `daemon-ui.ts`、`system-console.ts`、`hub-ui.ts`、`hub-ui-html.ts`、`hub-ui-app/` 的代码与能力如何承接或清理：`builtin://console` 承载系统控制台、`builtin://swarm-admin`（Owner 管理面板）作为标准 IPAB App 经 `open`/`exec` 启动的现有基础与缺失边界是什么（含浏览器打开与 MCP Apps 嵌入）？ |
| [x] | Q13：全仓库对 `pin`/`unpin`（`pins.ts`、`cli.ts`、`daemon-api.ts`、`daemon-client.ts`、`daemon-mcp.ts` 中的 `fs_pin`、`state-storage.ts`、`ipfs-store` 等）的全部依赖链有哪些；彻底移除用户态 `pin`/`unpin` 命令与 MCP `fs_pin` 后，本地 SQLite 状态库中既有 pin 表或历史数据应如何兼容或清理？ |
| [x] | Q14：移除 `pin`/`unpin` 后，现有 `store gc` 的可达性遍历与 GC Roots 保护集合（`local` Swarm 完整 UnixFS 树、活跃与未清理 Session 及输出挂载、Artifact 版本历史链与 owners、已同步 Swarm 缓存等）是否存在依赖旧 pin 才能免于误回收的路径，需要核验或补齐哪些不变量？ |
| [x] | Q15：`register` → `binding`（含新增 `binding resolve`）、`templates` → `template`、`skills` → `skill`（含 `skill rm [NAME] [--type SCHEMA]...` 消除 `--global` 类型分裂、`skill sync --replace` 替换 `--override-existing`）、`build` → `bundle assemble` 与全线删除动词统一为 `rm`，在 CLI、Daemon API、错误文案与 JSON 输出中涉及哪些改造点？ |
| [ ] | Q16：`swarm profile` 并入 `ipab [--swarm S] profile` 后，账号级默认资料与单域 Hub Swarm 成员资料的路由判定、参数校验（`--name`/`--description`）和输出契约如何统一？ |
| [x] | Q17：`ipab daemon start`（后台启动）、`ipab daemon stop`（优雅排干并停止后台守护进程）、`ipab daemon restart`（先 `stop` 且未运行时忽略再后台 `start`）、`ipab daemon run`（前台运行，裸 `ipab daemon` 仅显示帮助）与 `ipab daemon status` 的控制链路如何实现：针对当前 `--state-dir` 的守护进程，如何经由现有 IPC/HTTP/锁机制完成后台拉起与就绪探测、发现运行实例、优雅排干活跃会话与进行中的操作、等待退出，并在进程未运行或跨平台场景下保证一致的行为与退出码？ |
| [x] | Q18：`apps/cli/src/daemon-mcp.ts` 现有全部工具名称、参数 Schema 与返回结构和新 CLI 15 入口体系的差异清单是什么：哪些必须在本次同步变更（如移除 `fs_pin`、`fs_get` 通用化、`session_*` 与 `SessionStatus v2` 及归档历史对齐、`builtin://` URI 对齐），哪些命名或分组调整（如 `app_*` vs `binding`、`fs_history` 归并）应纳入本次范围或明确界定边界？ |
| [ ] | Q19：仓库内帮助文案（`cli.ts` 根帮助与各子命令 `--help`）、`README.md`、`docs/` 下全部文档（如 `docs/reference.md`、`docs/onboarding.md`、`docs/self-hosted-hub.md`、`docs/open-app.md`、`docs/local-swarm.md` 等）、`skills/ipab/`（`SKILL.md`、`references/USAGE.md` 及 `bundled-skills.ts`）以及 `scripts/`、其他 workspace（`apps/hub`、`packages/*`）中，有哪些直接引用旧命令、旧参数或 `builtin:app.*` 的触点需要同步盘点与迁移？ |
| [ ] | Q20：现有单元测试、CLI/Daemon 集成测试、MCP 测试与端到端测试（含 `packages/testlab` 与 release-e2e）的覆盖分布与分层方式如何；哪些现有测试需迁移至新规范入口，哪些新增或重构能力（全局选项前后置、`fs get` 通用导出、`session` 合并与 `kill`、`swarm` 合并、`builtin://`、无 `pin` 下的 `store gc`、`daemon status/stop`）需要补充聚焦的 CLI → Daemon 端到端验证？ |

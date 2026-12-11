# 需求规格：IPAB CLI 命令体系重整与 OS 心智模型统一规划

> Idea ID：`2026121109584d8f`  
> 调研代码基线：`origin/main`（`72dfb8ce`）  
> 核心参考：`apps/cli/src/cli.ts`、`apps/cli/src/hub-cli.ts`、`apps/cli/src/daemon-mcp.ts`、`apps/cli/src/daemon-api.ts`、`docs/reference.md`、`skills/ipab/references/USAGE.md`，以及前置语义整理 Idea `.silvermoon/i/202612050208f4a6/`。

---

## 一、问题背景

在 `202612050208f4a6` 完成 FS 与 Publish 分层、`split-hub-app`
将 Hub 服务端拆分为独立包
`@ipab/hub`（`ipab-hub`）、`retire-variables-worker-and-legacy-p2p` 退役旧 P2P
Scope/Pivot 协议，以及 `daemon-mcp-server` / `open-sdk-mcp-apps` 将 `exec` /
`open` 演进为 Daemon 托管的长驻异步 Session 之后，当前 IPAB
CLI（22 个顶层入口、60 个叶子命令）与最新系统架构之间出现了明显的结构性失配：

1. **同一实体被拆分成多个顶层入口**：
   - `ipab hub` 与 `ipab swarm` 操控的是同一个 Swarm 实体（`hub init`/`serve`
     已拆至 `ipab-hub`，留在 CLI 的 7 个 `hub`
     命令全部在管理某个 Swarm 的成员、入群请求、权威公钥与 Owner 面板），导致
     `swarm join` 与 `hub request review`、`swarm members` 与 `hub member list`
     严重割裂。
   - `profile`（账号默认资料）与 `swarm profile`（单域成员资料）割裂。
   - `build`（配方组装）与 `bundle build`（单目录/Schema 打包）割裂。
   - `pin`（既是动作又是 `pin list/show` 命令组）与顶层 `unpin` 割裂。
2. **运行态 Session 闭环在 CLI 侧完全缺失**：
   - `exec` 和 `open` 已默认以 Daemon 托管的后台 Session 运行（立即返回，除非传
     `--wait`），Daemon MCP 侧已有完整的
     `session_list / session_inspect / session_call / session_view / session_close`，但 CLI 没有任何查看、检查、重连或关闭 Session 的命令（缺少 OS 中的
     `ps`/`kill` 对应能力）。
3. **参数位置、极性与冲突保护语义高度不对称**：
   - `--swarm` 原则上必须前置，但 `register` 和 `hub ui` 允许后置；`--json`
     原则上必须前置，但 `exec`/`open` 允许后置（且与文档描述冲突）。
   - 浏览器开关极性相反：`daemon ui`/`hub ui` 用正向
     `--open`（默认不开），`exec`/`open` 用反向 `--no-open`（默认打开）。
   - Hub 地址选项分裂：`hub ui` 用 `--hub-url`，其余 `hub` 子命令用 `--url`。
   - 覆写/冲突保护混用 `--expect`、`--replace`、`--override-existing`、`--yes`
     四套命名；`skills set --global` 是布尔开关，`skills remove --global NAME`
     却变成带值参数；`fs cat --limit` 甚至误用了 `history.limit` 校验器。
   - CRUD 动词混杂：`show`/`inspect`/`stat`/`get` 混用，`rm`/`remove`/`unpin`
     混用，`set`/`add`/`update` 混用，`templates`/`skills`（复数）与
     `bundle`/`register`/`swarm`（单数）混用。
4. **CLI 与 Daemon MCP 出现双心智模型漂移**：
   - `register` vs `app_*`、`templates`/`skills` vs
     `template_*`/`skill_*`、`show` vs `inspect`/`get`；CLI 缺少
     `swarm meta`、`swarm sync`、`daemon status`、`register resolve` 与全部
     `session` 管理命令。
5. **历史包袱与代码/帮助/文档漂移**：
   - 残留旧协议遗物
     `swarm set ALIAS CONFIG_URL`、`--local`、`--force`/`--no-force`、`--with-source`/`--without-source`
     与过期报错提示；`cli.ts` 帮助概要漏列 `exec`/`open`
     实际支持的参数；`docs/reference.md` 与 `USAGE.md`
     仍包含已退役协议或过时限制说明。

---

## 二、目标与预期结果

### 2.1 四层 OS 心智模型与目标命令组织架构

将 IPAB 定位为**面向人与 Agent 的内容寻址协同操作系统（Content-Addressed
Collaborative
OS）**，遵循**“未正式发版、不背历史债、单一规范入口（不做兼容命令）”**原则，按操作对象与 OS 层级将全部 CLI 从原先的 22 个顶层入口收敛为
**4 大层级、15 个顶层入口**（所有命令组 100% 采用单数名词，所有删除动作统一为
`rm`）：

```text
========================================================================
Layer 1: 共享文件系统与内容空间（1 个入口：ipab fs，类比 POSIX VFS / cp / find / commit）
========================================================================
# 原始文件树操作（不隐式包装/解包 Artifact）
ipab fs ls [TARGET] [--all] [--recursive] [--refresh | --no-refresh]
ipab fs stat TARGET [--refresh | --no-refresh]
ipab fs cat TARGET [--offset N] [--bytes N] [--raw] [--refresh | --no-refresh]
ipab fs set PATH (CID | --source SOURCE) [--expect OLD_CID | --replace]
ipab fs rm PATH [--expect OLD_CID]

# 高级导出、搜索与 Artifact 版本链发布（统一归入 fs 命名空间，明确分层）
ipab fs get TARGET [-o DIRECTORY] [--raw] [--refresh | --no-refresh]
                                                      # 通用导出到本地目录：支持普通 UnixFS 目录/文件（如 runs/.../output）
                                                      # 及 Bundle/Artifact（默认解包 Artifact，--raw 导出原始节点）
ipab fs search QUERY [--all | --current] [--prefix PATH] [--kind ...] [--schema CID] [--limit N] [--offset N] [--refresh | --no-refresh]
ipab fs publish NAME SOURCE [--expect OLD_TARGET_CID] # 基于 FS 的 Artifact 版本链发布（包装 Artifact + 保护 previous 链）

========================================================================
Layer 2: 进程、应用执行与运行态会话（4 个入口，类比 exec / open / ps / stop / kill）
========================================================================
ipab open CONTENT [--app APP] [--new] [--wait] [--open | --no-open] [--log] [--raw] [--refresh | --no-refresh]
ipab exec [--wait] [--open | --no-open] [--log] [--refresh | --no-refresh] APP [APP_ARGS...]

# 合并原运行态 session 与终态 history（类比 docker ps / ps -a / inspect / stop / kill / rm；对齐 SessionStatus v2 8 状态模型）
ipab session list [--all] [--status STATUS] [--app ...] [--since ...] [--until ...] [--limit N] [--before ...]
                                                      # 默认列非终态及未清理的 disconnected/interrupted/crashed 会话；--all 包含已归档 finished 会话
                                                      # --status 枚举对齐 SessionStatus v2：starting|active|detached|disconnected|closing|finished|interrupted|crashed
ipab session show SESSION_ID                          # 活跃态看状态/views/工具 schema；终态看退出码/耗时/日志/输出挂载
ipab session view SESSION_ID [--view-uri URI] [--open | --no-open]  # 打开或重连活跃会话 UI
ipab session call SESSION_ID TOOL [--args JSON | --args-file PATH]  # 调用活跃会话领域工具
ipab session close SESSION_ID [--save | --discard] [--publish TARGET] # 优雅关闭会话（可编辑会话显式保存或放弃）
ipab session kill SESSION_ID                          # 强制终止无响应或卡死的会话进程（不保存、不等待优雅退出，结果按 SessionStatus v2 精确归因）
ipab session rm (SESSION_ID... | FILTERS) [--delete-output] [--yes]   # 清理已结束/中断/崩溃会话记录及可选输出挂载

ipab mcp                                              # stdio -> Daemon Streamable HTTP MCP 代理

========================================================================
Layer 3: 共享域管理（1 个入口：ipab swarm，合并原 swarm 与 hub，类比 mount / remote / context）
========================================================================
# 客户端只保留 ipab swarm（无论 Member 还是 Owner 视角）；服务端运维保留在独立包 ipab-hub（无 Owner 私钥）
ipab swarm list                                       # 列出本机登记的所有 Swarm（含 local）
ipab swarm use URL_OR_ALIAS                           # 切换默认 Swarm
ipab swarm join HUB_URL --owner PUBKEY [--swarm-id ID] [--name NAME] [--note TEXT] [--code CODE] [--alias ALIAS]
ipab swarm connect HUB_URL --owner PUBKEY [--swarm-id ID] [--alias ALIAS]
ipab swarm rm URL_OR_ALIAS                            # 移除本机登记（不撤销远端成员资格）

ipab swarm status [--refresh | --no-refresh]          # 查看 Swarm 状态、HEAD 与 Meta 摘要
ipab swarm sync                                       # 显式拉取同步最新 HEAD（对齐 MCP swarm_sync）

ipab swarm member list [--refresh | --no-refresh]     # 合并原 swarm members 与 hub member list
ipab swarm member set PUBLIC_KEY [--permissions PERMS]# 原 hub member add（语义本即 upsert）
ipab swarm member rm PUBLIC_KEY                       # 原 hub member remove

ipab swarm request list                               # 原 hub request list
ipab swarm request approve REQUEST_ID [--permissions PERMS]  # 拆分原 hub request review --approve
ipab swarm request reject REQUEST_ID                  # 拆分原 hub request review --reject

ipab swarm authority update HUB_PUBLIC_KEY...         # 原 hub authority update（Owner 在客户端签名授权新 Hub 公钥）
                                                      # 注：取消原 hub ui / swarm ui，Owner 管理面板统一作为 App 经 open / exec 打开

========================================================================
Layer 4: 类型绑定、模板、Skill、打包与本机系统运维（9 个入口，类比 xdg-mime / pkg / gc / config）
========================================================================
# Schema -> App 类型绑定（原 register，更名为精准的 binding）
ipab binding list [--swarm URL_OR_ALIAS]
ipab binding resolve TARGET_OR_SCHEMA [--refresh | --no-refresh]  # [新增] 预检解析目标/Schema 绑定的 App
ipab binding set SCHEMA APP [--swarm URL_OR_ALIAS]... [--replace]
ipab binding rm SCHEMA [--swarm URL_OR_ALIAS]...

# 模板管理与本地脚手架渲染（原 templates，统一单数）
ipab template list [--refresh | --no-refresh]
ipab template show NAME [--refresh | --no-refresh]
ipab template set NAME SOURCE [--expect OLD_TARGET_CID]
ipab template rm NAME --expect OLD_TARGET_CID
ipab template render TEMPLATE NAME [DIR] [--description TEXT] [--param KEY=VALUE]... [--refresh | --no-refresh]

# Skill 管理与本地 Agent 同步（原 skills，统一单数）
ipab skill list [--refresh | --no-refresh]
ipab skill show SCHEMA_OR_CONTENT [--refresh | --no-refresh]
ipab skill set SKILL [--global] [--type SCHEMA]... [--replace]
ipab skill rm [NAME] [--type SCHEMA]...               # 位置参数 NAME 删全局 Skill，--type 删类型关联 Skill（至少其一），彻底消除 --global 类型分裂
ipab skill sync [NAMES...] [--agent AGENT]... [--replace] [--dry-run] [--yes] [--refresh | --no-refresh]

# Bundle 打包、配方组装与本地导入（原顶层 build 收编为 bundle assemble）
ipab bundle build SOURCE [-o FILE] [--schema-only] [--replace] [--no-import]
ipab bundle assemble [SOURCE] [-o FILE] [--replace] [--no-import]  # 原顶层 ipab build
ipab bundle inspect SOURCE
ipab bundle import SOURCE

# 本机存储、账号、配置、自检与守护进程（移除 pin / unpin，由 UnixFS 树与 GC Roots 统一保障保留）
ipab store usage
ipab store gc

ipab profile [--name NAME] [--description TEXT]       # 默认账号级；加 --swarm 时操作该 Hub Swarm 成员资料（合并 swarm profile）
ipab config get [KEY]
ipab config set KEY VALUE
ipab config reset KEY

ipab doctor [--fix [--yes]]
ipab daemon start                                     # [新增] 后台启动当前 state-dir 的守护进程（与 stop 对称）
ipab daemon stop                                      # [新增] 优雅排干并停止当前 state-dir 的后台守护进程
ipab daemon restart                                   # [新增] 等价于先 stop（未运行时忽略）再后台 start
ipab daemon run                                       # 前台运行守护进程（替代原裸 ipab daemon；裸 ipab daemon 仅显示帮助）
ipab daemon status                                    # [新增] 查看本机 Daemon 状态（对齐 MCP daemon_status）
                                                      # 注：取消原 daemon ui，系统控制台统一通过 ipab exec builtin://console 打开
```

---

### 2.2 相对于老命令体系的完整变更对照表

> **零历史债原则（已确认）**：项目尚未正式发版，**不保留任何兼容命令或过渡别名**；旧入口直接移除，全仓库文档、测试、Skill 同步切换至新规范入口。

#### A. 实体合并与收编（消除顶层重复与分裂）

| 旧命令                                        | 新命令                                                     | 变更说明                                                                                                                                                                                            |
| :-------------------------------------------- | :--------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab get`                                    | `ipab fs get`                                              | 并入 `fs`，消除顶层裸 `get` 语义模糊；同时升级为通用导出（支持普通 UnixFS 目录/文件如 `runs/.../output` 以及 Bundle/Artifact 解包），对齐 MCP `fs_get`；**直接移除顶层 `ipab get`**                 |
| `ipab search`                                 | `ipab fs search`                                           | 并入 `fs`，所有共享命名空间读/搜/写归于唯一入口 `ipab fs`，对齐 MCP `fs_search`；**直接移除顶层 `ipab search`**                                                                                     |
| `ipab publish`                                | `ipab fs publish`                                          | 并入 `fs`，与 `fs set` 同组并列形成“原始绑定 vs Artifact 版本链发布”的清晰对照；**直接移除顶层 `ipab publish`**                                                                                     |
| `ipab hub ui`                                 | 取消独立命令，改为 `ipab open` / `ipab exec builtin://...` | 所有交互式 UI 统一为标准 IPAB App（支持浏览器与 MCP Apps 原生嵌入）；Owner 面板不再在 CLI 单独维护回环 HTTP/HTML 服务，连带消灭 `--hub-url`/`--hub-dir`/`--port`/`--read-only` 等孤岛参数           |
| `ipab daemon ui`                              | 取消独立命令，改为 `ipab exec builtin://console`           | 与内置系统控制台 App 重叠，统一走 `exec` Session 托管                                                                                                                                               |
| `ipab hub member list` + `ipab swarm members` | `ipab swarm member list`                                   | **消除直接重复**；同一个成员表只保留一个入口，直接移除旧命令                                                                                                                                        |
| `ipab hub member add`                         | `ipab swarm member set`                                    | 底层本即 `op: "set"`（新增/更新权限），改为 `set` 与实际 upsert 语义一致                                                                                                                            |
| `ipab hub member remove`                      | `ipab swarm member rm`                                     | 归入 `swarm member` 并统一删除动词 `rm`                                                                                                                                                             |
| `ipab hub request list`                       | `ipab swarm request list`                                  | 与 `swarm join` 处于同一 `swarm` 命名空间，形成完整入群闭环                                                                                                                                         |
| `ipab hub request review ID --approve`        | `ipab swarm request approve ID [--permissions ...]`        | 拆分二选一互斥布尔标志，消除 `--permissions` 在 reject 时无意义的反模式                                                                                                                             |
| `ipab hub request review ID --reject`         | `ipab swarm request reject ID`                             | 同上，语义直白                                                                                                                                                                                      |
| `ipab hub authority update`                   | `ipab swarm authority update`                              | 归入 `swarm` 管理面                                                                                                                                                                                 |
| `ipab swarm profile`                          | `ipab --swarm <S> profile`                                 | 账号资料与单域资料归一到 `profile` 实体（不传 `--swarm` 为全局，传 `--swarm` 为单域覆写）                                                                                                           |
| `ipab build [SOURCE]`                         | `ipab bundle assemble [SOURCE]`                            | 收敛进 `bundle` 组，消除与 `bundle build` 的混淆，避免误以为顶层 `build` 是代码编译                                                                                                                 |
| `ipab pin` / `ipab unpin`                     | 直接移除（含 MCP `fs_pin`）                                | 引入完整 UnixFS 状态树与内置 `local` Swarm 后，保留内容直接通过路径绑定 + GC Roots（`local` 树、Session 输出挂载、Artifact 版本历史、Swarm 同步缓存）保障，底层 IPFS `pin` 旁路状态机不再有业务价值 |
| `ipab history list\|show\|remove`             | `ipab session list --all` / `session show` / `session rm`  | 同一运行实例的“活跃态（session）”与“终态（history）”归一为 `session`，直接移除顶层 `history`（也不另设重复的 `ipab ps`）                                                                            |

#### B. 新增补齐（闭合运行态与 MCP 能力缺口）

| 新增命令                        | 对应 OS / MCP 模型                                | 补齐的价值                                                                   |
| :------------------------------ | :------------------------------------------------ | :--------------------------------------------------------------------------- |
| `ipab session list`             | Unix `ps` / `docker ps [-a]` / MCP `session_list` | 查看由 `open`/`exec` 启动的活跃/分离/崩溃会话；`--all` 包含已结束会话        |
| `ipab session show <ID>`        | `docker inspect` / MCP `session_inspect`          | 检查活跃会话状态、views 及工具 schema，或已结束会话的退出码/日志/挂载        |
| `ipab session view <ID>`        | MCP `session_view`                                | 重新打开或附着已有会话的 UI 视图                                             |
| `ipab session call <ID> <TOOL>` | MCP `session_call`                                | 直接从 CLI/脚本调用长驻会话的领域工具                                        |
| `ipab session close <ID>`       | `SIGTERM` / `docker stop` / MCP `session_close`   | 优雅关闭会话（可编辑会话显式指定 `--save` 或 `--discard`，可选 `--publish`） |
| `ipab session kill <ID>`        | `SIGKILL` / `docker kill`                         | 立刻强制终止卡死或无响应的会话进程（不保存、不等待优雅退出）                 |
| `ipab session rm <ID...>`       | `docker rm`                                       | 清理已结束/崩溃会话记录及可选 `--delete-output` 输出挂载                     |
| `ipab swarm sync`               | MCP `swarm_sync`                                  | 显式触发远端 Swarm HEAD 同步，不再只能靠读命令附带 `--refresh`               |
| `ipab daemon start`             | `systemctl start`                                 | 后台启动当前 `state-dir` 的守护进程（与 `stop` 对称）                        |
| `ipab daemon status`            | `systemctl status` / MCP `daemon_status`          | CLI 侧直接查看 Daemon PID、stateDir、活跃会话数与健康状态                    |
| `ipab daemon stop`              | `systemctl stop`                                  | 优雅排干并停止当前 `state-dir` 的后台守护进程                                |
| `ipab daemon restart`           | `systemctl restart`                               | 等价于先 `stop`（当前未运行则忽略不报错）再后台 `start`                      |
| `ipab binding resolve`          | `xdg-mime query` / MCP `app_resolve`              | 预检给定 Bundle 或 Schema 会解析到哪个绑定 App，便于排障与脚本编排           |

#### C. 动词、单复数与参数规整（统一对称性）

| 旧命令 / 参数                                                             | 新命令 / 参数                                                         | 变更说明                                                                                                                                                                            |
| :------------------------------------------------------------------------ | :-------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `register` / `templates` / `skills`                                       | `binding` / `template` / `skill`                                      | `register` 更名为语义更精准的 `binding`（Schema → App 绑定关系）；`templates`/`skills` 统一为单数，实现全 CLI 命令组 100% 单数名词                                                  |
| `swarm remove` / `register remove` / `templates remove` / `skills remove` | 统一为 `rm`（`swarm rm` / `binding rm` / `template rm` / `skill rm`） | 与 `fs rm`、`session rm` 统一，全 CLI 删除动词 100% 归一为 `rm`                                                                                                                     |
| `skills remove --global NAME --type SCHEMA`                               | `skill rm [NAME] [--type SCHEMA]...`                                  | 位置参数 `NAME` 删除全局 Skill，`--type` 删除类型关联 Skill，消除 `--global` 在 `set`（boolean）与 `rm`（string）中的类型分裂                                                       |
| `daemon` + `daemon ui`                                                    | `daemon start \| stop \| restart \| run \| status`                    | 消除裸 `ipab daemon` 既当动作又当命令组的不对称：前台运行改为 `daemon run`，后台控制对称提供 `start`/`stop`/`restart`/`status`；`daemon ui` 改由 `ipab exec builtin://console` 承载 |
| `builtin:app.system-console` / `builtin:<schema>`                         | `builtin://console` / `builtin://schema/<name>`                       | 废弃冗长的 `builtin:app.*` 点号语法，统一采用类 Chrome 风格的 `builtin://` URI                                                                                                      |
| `fs cat --limit N`                                                        | `fs cat --bytes N`                                                    | 与列表分页的 `--limit`（条数）解耦，对齐 MCP `maxBytes`，修复误用 `history.limit` 校验的隐患                                                                                        |
| `skills sync --override-existing`                                         | `skill sync --replace`                                                | 与其他命令的显式覆写开关命名统一                                                                                                                                                    |

#### D. 彻底移除的历史包袱

| 历史遗留项                                                                                                                        | 处理方式                                                                           | 原因                                                                             |
| :-------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------- | :------------------------------------------------------------------------------- |
| `ipab swarm set ALIAS CONFIG_URL`                                                                                                 | 直接移除                                                                           | 旧 Scope/Pivot 时代的配置 URL 别名命令，已被 `swarm join`/`connect --alias` 取代 |
| `--force` / `--no-force`（隐藏刷新别名）                                                                                          | 直接移除                                                                           | 避免与常规 CLI 中 `--force`（强制覆写）含义冲突                                  |
| `swarm status/members` 的 `--local`、`cli.ts` 中未使用的 `--with-source`/`--without-source` 与过期 `swarm profile --address` 报错 | 直接移除                                                                           | 死代码与过时协议残留                                                             |
| 已退役的 10 个旧 Scope/Pivot `swarm` 子命令与旧 `setup` / `init` / `--snapshot` / `--store-rpc` 特判                              | 一并评估彻底清理（仅保留 `hub init`/`hub serve` 指向 `ipab-hub` 的提示或一并清理） | 消除未发版阶段的历史包袱                                                         |

#### E. 保持不变的核心高频入口

以下核心契约已高度清晰且符合直觉，**保持稳定**：

- `ipab fs ls|stat|cat|set|rm`（基础路径到原始 CID 的 POSIX 风格文件树操作）
- `ipab open CONTENT` /
  `ipab exec APP [APP_ARGS...]`（按类型关联打开 / 直接执行 App）
- `ipab store usage|gc`、`ipab config get|set|reset`、`ipab doctor`、`ipab mcp`

---

### 2.3 统一参数规范（Shared Contracts）

1. **全局选项位置自由化**：`--swarm`、`--json`、`--state-dir`、`--store-gateway`
   均可在子命令前**或**子命令后传入（唯一例外：`ipab exec` 中 CLI 选项必须位于
   `APP` 之前，`APP` 之后原样透传给 App）。
2. **明确 `--swarm` 作用域优先级**：`ipab://` URI authority > `--swarm` > 保存的
   `swarm.default` > 内置 `local`；`fs ls/stat/cat` 在 URI authority 与
   `--swarm` 冲突时显式报错（退出码 `2`）。除显式多域写命令（如
   `register set/rm`）外，单域命令重复传 `--swarm` 一律报错。
3. **安全与覆写四元组统一**：
   - `--expect <CID>`：CAS 乐观锁并发基线；
   - `--replace`：显式允许覆盖已有目标（绝不由 `--yes` 隐含）；
   - `--yes`：跳过交互式确认提示（用于非交互脚本/CI）；
   - `--dry-run`：只读预览变更，不产生副作用。
4. **刷新开关统一**：全线只保留 `--refresh` / `--no-refresh`，禁止复用
   `--force`。
5. **UI 浏览器开关统一**：支持 Web
   UI 打开的命令（`open`、`exec`、`session view`）统一成对支持 `--open` /
   `--no-open`，在帮助文本中显式声明各自默认值；取消所有特例 `xxx ui` 命令。
6. **Hub 远程直连目标统一**：所有需要直连未登记 Hub 的命令统一使用
   `--url <HUB_URL> --owner <PUBKEY>`，彻底废除 `--hub-url` 与 `--hub-dir`。
7. **三套 URI 寻址体系统一**：
   - `ipab://<swarm>/<path>`：Swarm 共享命名空间引用；
   - `ipfs://<CID>[/<subpath>]`：不可变内容直读；
   - `builtin://<name>`：随包内置系统 App（类 Chrome `chrome://`
     风格，使用极短 kebab-case 名，如
     `builtin://console`、`builtin://swarm-admin`），内置只读 Schema 归入
     `builtin://schema/<name>`（如
     `builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`）。
8. **本地前导 `/` 路径与 Swarm 路径消歧规则（对齐
   `3bae839d`）**：在跨边界命令（如 `open`、`exec`）中，前导 `/`
   裸路径默认严格按宿主机本地路径解析；仅当用户显式传入 `--swarm`
   且本地路径不存在时，才回退为该 Swarm 路径。指向 Swarm 内容时优先推荐使用显式
   `ipab://` URI。
9. **流与退出码契约**：主输出/JSON 仅走 `stdout`，进度/提示/错误走 `stderr`；`0`
   成功、`1` 运行失败、`2` 参数/用法错误、`3` CAS/命名冲突、`130`/`143`
   信号中断。

---

### 2.4 CLI 与 Daemon MCP 对齐目标

| 领域           | CLI 命令组                                                                         | Daemon MCP 工具组                                                                                                  | 对齐说明                                                                                                               |
| :------------- | :--------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| Swarm          | `swarm list/status/member list/sync/...`                                           | `swarm_list`, `swarm_status`, `swarm_members`, `swarm_meta`, `swarm_sync`                                          | CLI 补齐 `swarm sync`，`swarm status` 完整展示 Meta                                                                    |
| File System    | `fs ls/stat/cat/get/search/set/publish/rm`                                         | `fs_ls`, `fs_stat`, `fs_cat`, `fs_get`, `fs_search`, `fs_set`, `fs_rm`                                             | 1:1 高度同构；`fs cat --bytes` 对齐 MCP `maxBytes`；移除 MCP `fs_pin`                                                  |
| Sessions       | `open`, `exec`, `session list/show/view/call/close/kill/rm`                        | `session_open`, `session_exec`, `session_list`, `session_inspect`, `session_view`, `session_call`, `session_close` | 彻底补齐 CLI 侧 Session 生命周期闭环（含 `kill` 与归档 `history` 合并）；MCP 侧 `fs_history` 后续同步收归 `session` 域 |
| Binding        | `binding list/resolve/set/rm`                                                      | `app_list`, `app_resolve`, `app_associate`（后续可对齐 `binding_*`）                                               | CLI 补齐 `resolve`，精准表达 Schema → App 绑定关系                                                                     |
| Template       | `template list/show/set/rm/render`                                                 | `template_list`, `template_inspect`, `template_set`                                                                | 100% 单数对齐，明确 `render` 为脚手架渲染                                                                              |
| Skill          | `skill list/show/set/rm/sync`                                                      | `skill_list`, `skill_get`, `skill_set`, `skill_sync`                                                               | 100% 单数对齐，修正 `skill set`/`rm` 参数对称性                                                                        |
| Host / Profile | `profile`, `config`, `store`, `daemon start\|stop\|restart\|run\|status`, `doctor` | `profile_get`, `profile_update`, `config_get`, `daemon_status`                                                     | CLI 补齐 `daemon start/stop/restart/run/status`；UI 控制台统一通过 `exec builtin://console` 打开                       |

---

### 2.5 已达成共识的核心架构决策汇总

1. **零历史债原则**：未正式发版，不做兼容命令或过渡别名，直接切换至单一规范入口。
2. **共享文件空间归一**：`get` / `search` / `publish` 全部并入
   `ipab fs`，形成唯一内容命名空间入口；`fs get`
   升级为通用导出（支持普通 UnixFS 目录/文件与 Bundle/Artifact）。
3. **运行态闭环归一**：去掉重复的 `ipab ps`，将 `history` 并入
   `ipab session`（`list --all` / `show` / `rm`），并补齐 `session kill`
   区分强杀与 `session close` 优雅关闭。
4. **Swarm 与 Hub Client 归一**：`ipab hub *` 全部并入
   `ipab swarm *`（明确 Owner 远程签名操作属于客户端侧，无私钥服务端运维留在
   `ipab-hub`）。
5. **交互式 UI 与 `builtin://` 归一**：取消 `swarm ui` 与
   `daemon ui`，所有交互式 UI 统一经 `open` / `exec` 以标准 App
   Session 承载；采用类 Chrome 的 `builtin://<name>` 与
   `builtin://schema/<name>` 取代 `builtin:app.*`。
6. **移除 `pin` / `unpin`**：由完整 UnixFS 状态树（含内置 `local`
   Swarm）与明确的 GC Roots 保障内容保留，去除底层 IPFS `pin` 旁路状态机。
7. **命名与动词彻底统一**：全 CLI 命令组 100% 采用单数名词（`register` →
   `binding`、`templates` → `template`、`skills` → `skill`），全线删除动词统一为
   `rm`，`build` 收编为 `bundle assemble`，`swarm profile` 并入
   `ipab [--swarm S] profile`。

---

## 三、范围与非目标

### 包含范围

- `@ipab/cli`（`ipab`）的完整顶层命令树（15 个顶层入口）、子命令层级、动作动词、参数解析规则、`builtin://`
  URI 规范与共享契约规划。
- `hub` 并入 `swarm`、`get`/`search`/`publish` 并入 `fs`、`history` 并入
  `session` 并补齐 `session kill`、`profile` 归一、`build` 收编进
  `bundle assemble`、`register`/`templates`/`skills` 重整为
  `binding`/`template`/`skill`、取消 `swarm ui`/`daemon ui`、移除 `pin`/`unpin`
  及所有历史死参数与旧命令（**不做兼容命令**）。
- CLI 与 Daemon MCP 工具集之间的心智映射与缺口补齐规划。
- 帮助文案（`ipab --help` 及各子命令 `--help`）、`docs/reference.md` 与
  `skills/ipab/references/USAGE.md` 的同步切换。

### 非目标与边界

- **不将 `@ipab/hub`（`ipab-hub init` / `ipab-hub serve`）合并回
  `@ipab/cli`**：无 Owner 私钥的 Hub 服务端部署与客户端使用保持清晰分包边界。
- **不修改底层协议与数据格式**：不改动 Hub
  HTTP 协议、UnixFS 树结构、Artifact 版本格式或 Daemon 存储/锁模型。
- **不因名称相近合并不同业务契约**：`fs set`（原始绑定）与
  `fs publish`（Artifact 版本链）、`fs get`（导出）与
  `template render`（参数化渲染）、`bundle build`（单包打包）与
  `bundle assemble`（配方组装）仍保持独立语义。
- **本需求阶段不直接修改代码**：先就本需求规格达成共识，再按 Silvermoon 流程进入后续调研与技术规格阶段。

---

## 四、验收标准

1. **命令树与实体唯一性**：客户端收敛为 15 个清晰顶层入口，不再存在
   `hub`/`swarm`、`history`/`session`、`fs`/顶层
   `get|search|publish`、`build`/`bundle`、`profile`/`swarm profile`
   等实体分裂；不再存在 `pin`/`unpin` 与 `xxx ui`
   特例命令，无重复快捷别名或历史兼容命令。
2. **运行态闭环完整**：CLI 具备完整的 `open`/`exec` → `session list [--all]` →
   `session show/view/call` → `session close` / `session kill` → `session rm`
   生命周期管理能力，与 Daemon 托管 Session 模型一致。
3. **参数全局一致且无死参数**：全局选项位置规则、安全覆写四元组（`--expect`/`--replace`/`--yes`/`--dry-run`）、刷新开关（`--refresh`/`--no-refresh`）、浏览器开关（`--open`/`--no-open`）、Hub 直连参数（`--url`/`--owner`）、三套 URI（`ipab://`/`ipfs://`/`builtin://`）及字节/分页参数在全 CLI 保持一致；历史死参数与过期提示全部清理。
4. **动作动词与单复数对称**：全 CLI 命令组 100% 单数名词（含
   `binding`/`template`/`skill`），删除动词 100% 统一为 `rm`，`skill set`/`rm`
   参数形态消除无理由的不对称。
5. **GC Roots 安全不变量**：移除 `pin`/`unpin` 后，`store gc` 明确受 `local`
   Swarm 完整 UnixFS 树、活跃/未清理 Session 及输出挂载、Artifact 版本历史 owner 与已同步 Swarm 缓存保护，无误删有效数据风险。
6. **CLI 与 MCP 心智对齐**：CLI 与 `daemon-mcp.ts`
   的能力覆盖和概念映射清晰一致，无关键管理能力断层。
7. **文档与帮助同步**：根帮助、叶子命令 `--help`、`docs/reference.md` 与
   `skills/ipab/references/USAGE.md`（及 `skills/ipab/SKILL.md`、`README.md`
   等直接引用文档）与最终命令契约 100% 一致，并通过后续完整自动化与端到端验证。

### 阶段委托与执行分工

- 用户已审阅并认可本需求规格，并明确授权将本 Idea `2026121109584d8f`
  的全部 7 个 checkpoint（`requirements`、`research-scope`、`technical-spec`、`test-scope`、`test-spec`、`implementation`、`deployment`）均设为
  `delegated`，以 7 条 Idea 级 `setCheckpointAcceptance` 事件记录。
- 各阶段实质性工作（调研、技术规格、测试范围与用例编写、代码/文档/Skill 改造与测试执行）由子 Agent 承担；父 Agent 负责整体节奏把控、真实评审与验证、事件记录以及与用户的关键进展沟通。

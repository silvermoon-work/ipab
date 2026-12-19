# IPAB 操作参考

IPAB
CLI 采用四层 OS 心智模型，共 16 个顶层入口，所有命令组均为单数名词，所有删除动词统一为
`rm`：

- **Layer
  1（共享文件系统）**：`fs`（`ls`、`stat`、`cat`、`get`、`search`、`set`、`rm`）
- **Layer
  2（进程、应用与会话）**：`open`、`exec`、`session`（`list`、`show`、`note`、`view`、`call`、`close`、`kill`、`rm`）、`mcp`
- **Layer
  3（共享域）**：`swarm`（`list`、`use`、`join`、`connect`、`rm`、`status`、`sync`、`member list|set|rm`、`request list|approve|reject`、`authority update`）
- **Layer
  4（应用、绑定、模板、Skill、打包与本机运维）**：`app`、`binding`、`template`、`skill`、`bundle`、`store`、`profile`、`config`、`doctor`、`daemon`

`builtin://` URI 严格限定为随包分发的内核 Schema：

- 内置 Schema：`builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`
- 任何 `builtin://<app>` 引用（含历史 `builtin://console`）均明确拒绝并返回
  `INVALID_BUILTIN_URI`。System Console 作为普通 App 通过
  `ipab app set console ./app.console.car --swarm local` 安装至
  `ipab/apps/console`，并以 `ipab exec console` 或 MCP
  `session_exec({ app: "console", openBrowser: false })` 启动；`console.cid` /
  `IPAB_CONSOLE_CID` 仅作为精确规范 CID 级本地宿主控制面特权信任锚（授予
  `daemon.observe`、`session.close`、`session.note.edit` 与
  `privileged-console` `session.embed`），`ipab/apps/console`
  名称本身绝不授予特权。

## 顶层选项与命令级选项规则

顶层全局选项包括 `-h/--help`、`--version`、`--state-dir PATH` 与
`--store-data-dir PATH`（`--state-dir` 与 `--store-data-dir`
也支持放在子命令之后，`exec` 须放在 `APP` 之前；亦可通过 `IPAB_STATE_DIR` /
`IPAB_STORE_DIR` 环境变量隔离状态与 Content Store）。`--swarm URL_OR_ALIAS` 与
`--json` 为命令级选项，放在子命令之后（例如 `ipab fs ls --swarm work --json`）。
如需配置只读上游 Gateway，使用 `ipab config set store.gateway <URL>` 或环境变量
`IPAB_STORE_GATEWAY`。

- **命令级选项位置**：`--swarm` 与 `--json`
  必须放在子命令之后，不再作为顶层选项放在 `ipab` 紧后。
- **`--state-dir` 与 `--store-data-dir` 路径要求**：`--state-dir`
  必须使用当前用户独占的普通目录（不能包含符号链接；Windows 下不要手动预先
  `mkdir` 新目录以免继承父目录宽泛 ACL，直接交给 IPAB
  首次运行时自动创建）。如需隔离本机共享 Content Store（默认
  `~/.silvermoon.work/content`），请使用 `--store-data-dir PATH`
  或 `IPAB_STORE_DIR`（无需依赖未公开的 `TASK_CONTENT_CONFIG`）。Daemon
  首次自启诊断始终输出到 `stderr`（不污染 `--json` `stdout`）；若 Daemon
  启动失败，错误信息会自动附带 `<state-dir>/swarm-daemon/daemon.log`
  末尾诊断行。
- **`exec` 例外**：`ipab exec` 在遇到第一个位置参数 `APP`
  后立即停止解析 IPAB 选项，并将后续所有参数（包括
  `--json`、`--swarm`、`--help`）原样透传给 App；IPAB 自身选项（如
  `--no-browser`、`--swarm`、`--json`、`--state-dir`）必须放在 `exec` 之后、
  `APP` 之前（例如 `ipab exec --no-browser --swarm work --json APP ...`）。
- **多域重复**：仅 `binding set` 与 `binding rm` 允许重复传入多个
  `--swarm`；其他接受 `--swarm` 的命令重复传入会报参数错误（退出码 `2`）。
- **URI 与 `--swarm` 冲突**：当 `ipab://<swarm>/<path>` 中的 Swarm 与显式
  `--swarm` 指向不同 Swarm 时，直接报参数冲突（退出码 `2`）。
- **`--json` 限制**：`fs cat`、`mcp`、`daemon run`
  将 stdout 保留给原始字节流或协议流，不支持 `--json`。

## Swarm 与内容定位

Swarm 是人与 Agents 共同的信息共享域。IPAB 支持两种 Swarm 形态：
内置单机 `local` Swarm（未显式设置默认 Swarm 时默认使用，无需外部服务即可使用
`fs`、`open`、`exec`、`binding`、`template`、`skill`）与自托管 Hub
Swarm（零 Kubo
客户端通过稳定 HTTPS URL 直连自托管 Hub，用于跨设备协作）。
不同 Swarm 的同名路径可以指向不同内容。本机别名只是选择 Swarm 的快捷方式，不是跨设备身份；
保留别名 `local` 不可分配给远端 Swarm，也不可删除。

```sh
ipab --version
ipab doctor
ipab doctor --fix --yes
ipab swarm list
ipab swarm use work
ipab swarm use local
ipab fs search hello --swarm work
ipab fs search hello --json
ipab fs search hello --all-swarms
```

`doctor` 只读检查本机状态、HOME 身份、Swarm 登记、随包 IPAB Skill 与可选的
`system-console`（`local` Swarm 的 `ipab/apps/console` 安装状态、可选
`console.cid`
宿主特权信任锚一致性与本地块可用性，完全零 Kubo）。仅当任一必填检查项（如
`state`）处于 `missing` / `invalid` / `blocked`，或任一检查项处于 `invalid` /
`blocked`（例如 `ipab-skill` 检测到非 IPAB
托管的本地冲突），或修复步骤失败时，才返回 `ready: false` 与退出码
`1`；可选检查项处于 `missing`（如尚未安装 `ipab-skill` 或未配置可选
`system-console`）仍返回 `ready: true` 与退出码 `0`。`doctor --fix`
经授权补齐缺失的本机状态或身份组件，并全局安装或更新随包 IPAB
Skill（无需先加入 Swarm，不覆盖自定义内容或 Swarm 管理的 Skill）；在非 TTY
环境下运行 `doctor --fix` 时须显式传入 `--yes`（即 `ipab doctor --fix --yes`）。

`fs search QUERY`
要求必填关键字（1..256 字符），默认检索当前 Swarm（未保存默认时为
`local`；同时支持本地 `local` Swarm 与远端 Hub Swarm）；`--all-swarms`
检索所有已登记 Swarm，不能与 `--swarm` 或 `--current`
同用。检索匹配路径及直接挂载 Bundle 的 `title`/`description`（与
`--schema`），非正文全文搜索；历史遗留包装 JSON 仅作为普通 Bundle
按其自身元数据索引，不做隐式解包。支持
`--prefix PATH`、`--kind all|bundle|dir|file`、`--schema CID`（支持
`builtin://schema/<name>`）、`--limit N`（1..100）、`--offset N` 及
`--refresh` / `--no-refresh`。

`ipab://work/notes/hello` 使用本机别名，`ipab:///notes/hello` 使用显式 `--swarm`
或当前默认 Swarm；空路径 `ipab:///` 或 `ipab://work/`
解析到该 Swarm 已验证的根状态
（可用 `fs get` 或 `open` 查看）。跨设备传递引用时使用 `--json` 返回的
`matches[].reference` 完整 URI。

### 创建、接入与管理自托管 Hub Swarm

客户端统一使用 `ipab swarm`
管理 Swarm（无论 Member 还是 Owner 视角）；Hub 服务端
运维位于独立包 `@ipab/hub`（`ipab-hub`）。

```sh
# 1. 在 Hub 主机安装独立服务端 `@ipab/hub` 并初始化、启动
ipab-hub init --name "Work"
ipab-hub serve --listen 127.0.0.1:8787

# 2. Owner 在个人设备先连接并登记该 Hub Swarm（注册别名 work 后方可通过 --swarm work 管理）
ipab swarm connect https://hub.example.com --owner-key <OWNER_PUBKEY> --alias work

# 3. 新设备接入已有 Hub Swarm（需通过反向代理/Tunnel/Tailscale 提供 HTTPS URL）
ipab swarm join https://hub.example.com --owner-key <OWNER_PUBKEY> --alias work --name "Alice"

# 4. Owner 在个人设备查看并批准入群请求、管理成员或更新 Hub 权威公钥；新设备获批后完成连接并拉取最新 HEAD
ipab swarm request list --swarm work
ipab swarm request approve <REQUEST_ID> --permissions read,write --swarm work
ipab swarm request reject <REQUEST_ID> --swarm work
ipab swarm member list --swarm work
ipab swarm member set <MEMBER_PUBKEY> --permissions read,write --swarm work
ipab swarm member rm <MEMBER_PUBKEY> --swarm work
ipab swarm authority update <HUB_PUBKEY> --swarm work

# 新设备获批后完成连接并拉取最新 HEAD
ipab swarm connect https://hub.example.com --owner-key <OWNER_PUBKEY> --alias work
ipab swarm status --swarm work
ipab swarm sync --swarm work
```

Hub 管理子命令（`swarm member`、`swarm request`、`swarm authority`）可通过
`--swarm <ALIAS_OR_URL>`（或默认 Swarm）定位，也支持直连模式同时传入
`--hub-url <HUB_URL> --owner-key <PUBKEY>`（不可与 `--swarm` 混用）。
本地遗忘某个远端 Swarm 登记用 `ipab swarm rm work`（不撤销远端成员资格，不可删除
`local`）。
`swarm status` 展示当前 Swarm 的 HEAD、身份与 Meta 摘要；`swarm sync`
显式拉取并校验最新 HEAD。

个人账号资料与单域成员资料统一由 `profile show` / `profile set` 管理：

```sh
ipab profile show                                            # 查看账号级默认资料
ipab profile set --name "Alice" --description "Maintainer"   # 更新账号级默认资料
ipab profile set --description ""                            # 清除描述
ipab profile show --swarm work                               # 查看 work Hub Swarm 成员资料
ipab profile set --name "Alice (Work)" --swarm work          # 更新 work Hub Swarm 成员资料
```

## 检查、读取与导出

```sh
ipab bundle inspect CONTENT_CID --json
ipab bundle inspect ./note --json
ipab fs get ipab://work/notes/hello --json
ipab fs get ipab://work/notes/hello -o ./hello
ipab fs get runs/2026-12-11/r1/output -o ./out
ipab fs get CONTENT_CID --swarm work
ipab bundle import content.car
ipab fs ls ipab://local/runs
ipab fs stat ipab://local/runs/<YYYY-MM-DD>/<runId>/output
ipab fs cat ipab://work/notes/hello
ipab fs cat ipab://work/notes/hello --entry
ipab fs cat runs/<YYYY-MM-DD>/<runId>/output/result.txt --offset 0 --bytes 4096
ipab fs cat ipfs://<CID>/result.txt
ipab fs cat ipfs://<CID> --raw > output.bin
```

`fs ls` / `fs stat` / `fs cat` 支持 Swarm 路径、`ipab://<swarm>/<path>` URI 以及
不可变内容直读 `ipfs://<CID>[/<subpath>]`（直接按 CID 读取时须带 `ipfs://`
前缀）。`fs ls` 默认在所有层级隐藏 `.` 开头条目（如 `.bundle.yaml`、
`.bundle-type.yaml`）与受保护的 Swarm 根元数据，传 `--all` 全部显示。
对于直接绑定的 Content Bundle，
`ipab fs cat <bundle-path>`（或显式 `--entry`）会**读取并流式输出
`manifest.entry` 正文到 stdout**（仅读取 Bundle 入口文件，不做版本链解包），
免去临时目录落盘；传入 `--raw`（且不带 `--entry`）时保留原始目录/块视图语义。
`fs stat --json` 与 `fs get --json` 对 Bundle 目标均附带 `entryFile` 与
`title` 字段，便于直接定位入口文件与标题。
`fs cat` 将文件内容或原始 IPLD 块字节流式输出到 stdout：支持 `--entry`、
`--offset N`、`--bytes N`（1..67108864）、`--raw`（保留原始视图，允许在 TTY
输出二进制内容及读取 `dag-cbor` 等非 UnixFS 原始块；与 `--entry`
联用时允许向 TTY 输出二进制入口文件）与 `--refresh` / `--no-refresh`；不支持
`--json`（退出码 `2`），且向终端（TTY）输出二进制内容时默认拒绝（需重定向、
管道或显式 `--raw`）。

`fs get` 通用导出本地副本，支持普通 UnixFS 文件/目录（如 `runs/.../output`）、
Bundle（直接导出目标 UnixFS/Bundle 内容并执行完整的块校验、路径与深度安全检查；
`--raw` 同样按直接目标导出，不跳过校验，仅在 `--json` 结果中标记 `raw: true`）、
`ipfs://` CID 与
`builtin://schema/<name>`。带 `--swarm work`
获取裸 CID 时，可从指定远端 Swarm 拉取本机缺失块。
不指定 `-o` / `--output`
时创建独立临时目录，默认文本输出为
`Exported <kind> (<N> file(s), <size>) to <path>`（缺少统计时直接输出目标路径）；
指定 `-o` 目录时须为新目录或空目录。脚本解析导出路径应使用 `--json` 的
`destination` 字段；JSON 结果的 `cid` 与 `targetCid` 均表示路径绑定的直接目标
CID（更新路径时直接作为 `--expect OLD_CID` 的基线）。

`bundle inspect` 接受目录、CAR、CID 或 `ipab://` URI；其返回的
`schemaCid`（文本输出中的
`Type CID`）即 `binding set` 所需的 `SCHEMA`。`bundle import`
将本地 CAR 导入本地 Store。

## 保存、共享与迭代

Bundle 包含 `.bundle.yaml`、其引用的纯类型文件，以及入口和资源。
manifest 的 `title`、`entry`、`type` 必填；`description` 可选。
类型文件声明 MIME `contentType` 和可选 JSON Schema（顶层 `schema:` 键）。
类型 CID 标识契约，内容 CID 标识具体实例。Markdown Schema 校验 frontmatter，
正文和资源保留原内容。

```yaml
# .bundle.yaml
title: Shared note
description: A reusable work result
entry: note.md
type: .bundle-type.yaml
```

```yaml
# .bundle-type.yaml
contentType: text/markdown
# 可选：内联 JSON Schema，对 Markdown frontmatter 做结构校验
schema:
  type: object
  required: [status, author]
  properties:
    status:
      type: string
      enum: [draft, final]
    author:
      type: string
```

创建 `note.md` 后构建；`bundle build` 默认在源目录下写出 `dist/bundle.car`（可用
`-o` 指定路径，覆盖已有文件用 `--replace`）并导入本地 Store（可用 `--no-import`
跳过）：

```sh
ipab bundle build ./note --json
ipab fs set notes/hello CONTENT_CID --swarm work
ipab fs set notes/hello --source ./note --swarm work
ipab fs set notes/copy --source ipab://local/notes/hello
ipab fs set notes/hello NEXT_CONTENT_CID --expect OLD_CID --swarm work
ipab fs set notes/hello --source ./next-note --replace --swarm work
ipab fs rm notes/hello --expect NEXT_CONTENT_CID --swarm work
```

`fs set` 在 `local` 与 Remote Hub 上语义完全一致，统一执行直接路径绑定（不自动
包装 Artifact 版本链）：已有 CID 使用 `ipab fs set NAME CID`，本地路径、`.car`
文件或 `ipab://<swarm>/<path>` 命名来源使用 `ipab fs set NAME --source SOURCE`
（命名来源按解析当下 CID 复制为不可变快照，源路径后续变更不影响副本；不接受
`ipfs://` 作为 `--source`）；名称已占用时须显式提供路径当前精确 CID 的
`--expect OLD_CID` 或明确的 `--replace`（二者互斥；重名或 CAS 冲突统一返回
`PATH_CONFLICT` 与退出码 `3`，冲突后须重新获取当前版本处理差异，不静默覆盖）。
`ipab fs set --json` 返回的 `cid` 标识直接绑定到路径的目标 CID（可直接用于下一
次 `--expect`）。`ipab fs get --json` 返回的 `cid` 与 `targetCid` 相等
（`cid === targetCid`），均标识该直接目标 CID，同样可直接作为下一次 `--expect`
的基线。

内容保留由 UnixFS 树与 GC Roots（`local`
树、Session 输出挂载、App `source.cid` 依赖、Swarm
同步缓存）统一保障，无需手动 pin/unpin；内核不自动保留旧版本链或未引用的历史块，
清理未引用块使用 `ipab store gc`（注意：旧版遗留包装 JSON 中仅靠 `value` /
`previous` 字符串引用的块不再受 GC 保护，执行 GC 前须先显式重绑或备份）。

`bundle build` 直接打包单目录内容 Bundle；`bundle assemble [SOURCE]`
读取已准备好的
`ipab.build.yaml` 配方组装多来源 Bundle
CAR（不负责代码编译，也不直接接受未经准备的旧式
App `ipab.yaml`）。通过内置 App 模板渲染出的项目应先安装依赖再运行
`pnpm build`（会先执行
`scripts/prepare.mjs` 生成 `dist/prepared-app/ipab.build.yaml`，再调用
`ipab bundle assemble`）。应用开发可从 `ipab template render --help` 与
`ipab bundle assemble --help` 开始。

## 应用执行、运行态 Session 与 MCP

```sh
ipab open ipab://work/notes/hello
ipab open ./note --no-browser --wait
ipab open CONTENT_CID --app md-editor --swarm work
ipab exec --no-browser --swarm work md-editor
ipab exec --no-browser console
ipab exec --no-browser --wait ./dist/app.car --help
ipab exec ipab://work/apps/reader CONTENT_CID

# 管理由 open / exec 启动的 Daemon 托管会话（sessionId === runId，统一使用规范 UUID）
ipab session list
ipab session list --all --limit 20
ipab session show <session-id> --json
ipab session note get <session-id>
ipab session note set <session-id> "排查结论：已确认输出可交接"
ipab session note set <session-id> "更新结论：已验证通过" --expect-version 1
ipab session note clear <session-id> --expect-version 2
ipab session note history <session-id> --limit 20 --order desc
ipab session view <session-id> --no-browser --json
ipab session call <session-id> list_items --args '{"limit":10}'
ipab session call <session-id> save
ipab session close <session-id>
ipab session kill <session-id>
ipab session retain <session-id> --reason "Indexing local workspace" --ttl 1800
ipab session unretain <session-id>
ipab session pressure --json
ipab session rm <session-id>
ipab session rm <session-id> --delete-output --yes
```

- `open` 与 `exec` 默认由本机 Daemon 托管后台 Session 并在浏览器打开 UI（默认
  `--browser`，
  传 `--no-browser` 禁用自动弹浏览器，传 `--wait`
  等待退出，Ctrl-C 仅分离不杀进程，传 `--log`
  记录日志）。`exec` 在 `APP` 之后的所有参数原样透传给 App（无需 `--`）。
- **统一 App 短名解析**：`ipab exec`、`session_exec`、`ipab open --app`、
  `session_open(app)`、`ipab app inspect`、`app_inspect`、`ipab binding set`、
  `binding_set` 均遵循同一解析优先级——显式形态（`ipab://`、`ipfs://<CID>`、
  精确 CID、显式本地路径 `./`/`../`/绝对路径/`*.car`）最先；合法裸 `<name>`
  优先解析 `ipab/apps/<name>`（绝不被 CLI 当前工作目录同名文件夹劫持）；管理类
  入口（`app inspect`、`binding set` 及 MCP `app_*`/`binding_*`，省略 `swarm`
  时遵循当前有效 `swarm.default`）严格限定在所选 Swarm，绝不跨 Swarm 或回退 CLI
  当前目录；启动类入口仅在未显式指定 `--swarm`/`swarm` 时，先回退 `local`
  Swarm 的 `ipab/apps/<name>`，CLI 仍未命中再回退当前目录同名文件夹（MCP 永不
  回退 cwd）。`builtin://<app>` 一律报 `INVALID_BUILTIN_URI`。
- 新建 Session 直接沿用所属 Run 的规范 UUID（`sessionId === runId`）。
- 产出自动挂载到 `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`，可用
  `session show`
  查看挂载路径，并用 `fs ls` / `fs stat` / `fs cat` / `fs get` 读取或导出。
- `session`
  统一覆盖运行态与历史终态（8 种 SessionStatus 状态：`starting`、`active`、
  `detached`、`disconnected`、`closing`、`finished`、`interrupted`、`crashed`）：
  - `session list` 默认列出活跃及未清理的非终态/中断/崩溃会话，`--all`
    包含所有已归档历史运行记录（包括 `finished`
    以及启动前崩溃/启动超时等已归档记录）；表格含 `NOTE` 列（`--json` 含
    `note`、`noteUpdatedAt`、`noteVersion`）；
  - `session show`
    查看活跃态视图/工具 Schema 或终态退出码/耗时/日志/输出挂载，并独立展示当前便签
    `note`、`noteUpdatedAt` 与 `noteVersion`；
  - `session note get SESSION_ID`、`session note set SESSION_ID NOTE_TEXT [--expect-version N]`、
    `session note clear SESSION_ID [--expect-version N]` 与
    `session note history SESSION_ID [--limit N] [--order asc|desc] [--before-seq SEQ | --after-seq SEQ]`
    读取、更新、清空或查看便签变更历史（新会话初始 `noteVersion` 为
    `0`）；只要 Session /
    Run 记录仍被保留（含已结束历史记录）即可随时维护，采用乐观锁（`expectedNoteVersion`
    / HTTP `409 NOTE_VERSION_CONFLICT`，CLI 返回退出码
    `3`），数据原子持久化在本地
    `state.sqlite`，且绝不影响运行状态、结束时间、闲置计时或关闭保护；
  - `session view` 重新打开或获取会话 UI URL（默认 `--browser`
    会弹出浏览器，无头环境或仅取 URL 时务必传 `--no-browser --json`）；
  - `session call` 调用活跃会话暴露的领域工具（`--args JSON` 或
    `--args-file PATH`）；需要保存可编辑会话的确认产出时，先调用 App 暴露的
    `save` 工具（`ipab session call <session-id> save`）；
  - `session close` 发起协商优雅关闭（不接受
    `--save`/`--discard`，支持可选 `--publish TARGET`
    将已确认产出发布到目标路径；未确认草稿不会泄漏为最终 `outputCid`）；
  - `session kill` 跨平台强杀卡死进程树（不保存，归因为 `interrupted`）；
  - `session retain <id> --reason <TEXT> [--ttl <SECONDS>]` /
    `session unretain <id>`
    声明或撤销有界 Operator 后台保留租约，保护后台会话免受自动槽位／普通内存回收（MCP 静态工具
    `session_retention_set`，HTTP `PUT/DELETE /v1/sessions/:id/retention`）；
  - `session pressure [--refresh] [--json]` 查看槽位占用、三态分级（`foreground`
    / `background_retained` /
    `background_reclaimable`）、内存压力、候选回收顺序与最近回收事件（HTTP
    `GET /v1/sessions/pressure`，并增量透出到 `ipab daemon status` 与 MCP
    `daemon_status`）；普通配额满额时自动回收脱离前台的后台会话，已配置的
    `console.cid` 享有 1 个独立于普通配额之外的专用管理槽位，且支持经
    `ipab config set session.*` 免重启调控策略；
  - `session rm` 清理已结束/中断/崩溃记录（同步清理关联便签与历史；普通清理无需
    `--yes`，仅在传入 `--delete-output` 连带卸载输出挂载且处于非 TTY 时需要
    `--yes`）。
- `ipab mcp` 启动 stdio → Daemon Streamable HTTP MCP 代理；Daemon HTTP 额外提供
  `GET/PUT /v1/sessions/:id/note` 与
  `GET /v1/sessions/:id/note/history`，MCP 静态暴露
  `session_note_set` 与 `session_note_history` 工具。
  通过 MCP 打开或启动应用时，`session_open` 与 `session_exec`
  调用本身即会在宿主直接渲染嵌入式 MCP Apps UI（默认 `openBrowser: false`），
  **不要**在刚打开后紧接着调用 `session_view`（否则会渲染出两份相同卡片）；
  `session_view`
  仅用于后续重新附着已有会话视图（如面板被关闭后重新显示）或切换到指定
  `viewUri`。

## 类型绑定、模板与 Skill

### 应用目录（`app`）

```sh
ipab app list --swarm work
ipab app list -q markdown --swarm work --json
ipab app inspect md-editor --swarm work
ipab app set md-editor ./dist/md-editor.car --swarm work --replace
ipab app rm md-editor --swarm work
```

`app` 管理 Swarm `ipab/apps/<name>` 下的共享 App（校验 `node-app.v1`）。
`app list` / `app inspect` 支持从 App 视角查看其可读标题、静态协作提示及支持的
Bundle 类型（`--query` 按空白分词做 AND 过滤）；`app rm` 不会静默删除已有
`binding`，若仍被默认绑定引用会返回告警。

App 可在 Bundle 内声明可选静态发现元数据 `resources/ipab-discovery.v1.json`（由
`ipab.yaml` 的 `discovery` 段在组装期生成，或随资源打包），支持以下关键字段：

- `version`：固定为 `1`；
- `mode`：交互定位，取 `"viewer"`、`"editor"`、`"tool"` 或 `null`；
- `capabilities`：静态能力标签数组，元素选自
  `"read"`、`"edit"`、`"create"`、`"export"`、`"collaborate"`；
- `tags`：最多 16 个检索标签（匹配 `^[a-z0-9][a-z0-9._-]{0,31}$`）；
- `summary`：面向人与 Agent 的简明用途摘要（非空字符串，最多 280 字符，或
  `null`）。

对应 MCP 工具（可通过 `ipab mcp` 直接调用，命名与参数与 CLI/Hub 统一）：

- `swarm_list` / `swarm_status` / `swarm_members` / `swarm_meta` / `swarm_sync`
  / `swarm_join` / `swarm_connect` / `swarm_rm` /
  `swarm_profile_update`（Profile 参数统一使用 `name` / `description`）；
- `fs_ls` / `fs_stat` / `fs_cat` / `fs_set` / `fs_rm` / `fs_search` /
  `bundle_inspect` / `history_list`（MCP 写删接口为
  `fs_set(target, cid, expectedCid?)` 与 `fs_rm(target, expectedCid?)`，乐观锁
  CAS 参数为 `expectedCid`，不使用 CLI 标志；`bundle_inspect` 直接检查指定
  Bundle 的结构与文件，永不自动解包 Artifact，且 `--raw` 同样执行完整校验、不
  跳过验证；`history_list` 查询运行历史）；
- `app_list` /
  `app_inspect`：列出或查看 Swarm 中的 App 元数据、发现提示及支持类型（`registry-only`
  App 可直接传完整 App CID 给 `app_inspect`）；
- `app_set` / `app_rm`：在 `ipab/apps/<name>` 登记、更新或移除 App（`app_set` 的
  `appRef` 支持 CID、`ipab://` 及本地 `.car` / 目录路径，不支持
  `builtin://<app>`，CAS 参数统一为 `expectedCid`）；
- `binding_list` / `binding_inspect` / `binding_resolve` / `binding_set` /
  `binding_rm`：列出、详查、解析、设置或移除 Schema →
  App 默认绑定（`binding_set` 的 `appRef` 支持裸 `<name>`、CID、`ipab://`
  或显式本地路径）；
- `template_list` / `template_inspect` / `template_set` / `template_rm` 与
  `skill_list` / `skill_get` / `skill_set` / `skill_rm` /
  `skill_sync`：模板与 Skill 的查询、登记、移除与同步；
- `profile_get` / `profile_update`（`name` /
  `description`）、`config_get`、`daemon_status`。

### 类型绑定（`binding`）

```sh
ipab binding list --swarm work
ipab binding list --all -q markdown --swarm work --json
ipab binding inspect builtin://schema/node-app.v1 --swarm work
ipab binding resolve ipab://work/notes/hello --json
ipab binding set SCHEMA_CID md-editor --swarm work
ipab binding set SCHEMA_CID ipab:///apps/reader --swarm work --swarm team --replace
ipab binding rm SCHEMA_CID --swarm work
```

`binding` 管理 Swarm 中的 Schema → App 默认关联（默认路径为
`ipab/bindings`，省略 `--swarm`
时使用默认 Swarm）。`SCHEMA` 支持精确 Schema CID 或
`builtin://schema/<name>`；`APP` 按统一 App 引用顺序支持显式形态（`ipab://`、
`ipfs://<CID>`、App CID、显式本地 CAR 或已组装目录）与裸短名 `<name>`（优先解析
`ipab/apps/<name>`；`builtin://<app>` 返回
`INVALID_BUILTIN_URI`）。`binding list --all`
同时展示候选 App 声明但尚未设置默认绑定的类型；`binding resolve`
预检默认解析结果，`binding inspect` 按需展开完整 JSON Schema、备选 App 与
Type Skill 摘要。替换已有绑定须加 `--replace`。

### 项目模板（`template`）

```sh
ipab template list
ipab template list --swarm work --refresh
ipab template show node
ipab template publish starter ./templates/starter --swarm work
ipab template rm starter --expect OLD_TARGET_CID --swarm work
ipab template render node hello
ipab template render web-app dashboard -o ./my-dashboard
ipab template render mcp-app tool-ui -o ./my-mcp-app
ipab template render open-app doc-editor -o ./my-open-app
```

内置 `local` Swarm 预置 4 个官方模板（均已随包内置默认 SDK 与 CLI 版本，无需
传入任何 `--param` 即可直接渲染；可通过 `ipab template show <name>` 查看完整
参数与默认值）：

- `node`：可选覆盖 `--param cliDependency=<version>`。用于一次性/脚本型最小 Node
  App；默认不建立持久交互 Session，也不会完成托管 Session 就绪握手。若需长期运
  行的交互式托管会话（支持就绪握手、`session view`/`call`/`close` 与优雅关闭协
  商，避免 `exec` 启动就绪超时），请使用下方带 SDK 的应用模板；
- `web-app`：基于 `@ipab/web-app-sdk` 的本地 Web App；可选覆盖
  `--param webAppDependency=<version>` 与 `--param cliDependency=<version>`；
- `mcp-app`：基于 `@ipab/mcp-apps-sdk` 的零端口 MCP App；可选覆盖
  `--param mcpAppsSdkDependency=<version>` 与
  `--param cliDependency=<version>`；
- `open-app`：基于 `@ipab/open-sdk` 的可编辑 Open App；可选覆盖
  `--param openSdkDependency=<version>` 与 `--param cliDependency=<version>`。

`template list` / `show` / `publish` / `rm` / `render` 同时支持 `local` Swarm
与 Remote Hub Swarm，通过所选 Swarm 根配置的 `templatePath` 解析与维护模板
（支持 `--refresh` / `--no-refresh` 与断网只读回退已验证缓存）。
`template render TEMPLATE NAME [-o|--output DIR]` 省略 `-o`/`--output`
时默认输出到 `./NAME`（须为新目录或空目录），只渲染 `project/`，支持
`--description TEXT` 和重复 `--param KEY=VALUE`，不运行 hooks 或安装依赖。
渲染出 App 项目后，在项目目录中先执行 `pnpm install`，再运行
`pnpm build`（内部先由
`scripts/prepare.mjs` 生成 `ipab.build.yaml`，再调用 `ipab bundle assemble`
生成 `dist/app.car`）。

### Skill 管理与同步（`skill`）

标准 Skill Bundle 包含根 `SKILL.md` 和它引用的资源。Swarm（含本地 `local` 与
Remote Hub Swarm）在 `<skillPath>`（默认 `ipab/skills`）下分为两个扁平子目录：

- `<skillPath>/global/<skill-name>`：全局通用 Skill，仅在显式执行 `skill sync`
  时按授权同步安装到本机 Agent；当前仅内置 `local` Swarm 的首个 HEAD 预置
  `ipab/skills/global/ipab`（全新初始化的自托管 Hub Swarm 不会预置该 Skill；随包
  Skill 同时用于 `doctor --fix` 的 Agent 引导安装，来源标记为 `bundled:ipab`）。
- `<skillPath>/types/<schemaCid>`：按 Bundle 类型 1:1 关联的专用 Skill Bundle
  CID，供 Agent 按类型通过 `skill resolve` 发现。

`skill list`、`skill resolve`、`skill set`、`skill rm` 与 `swarm sync` 均属于
域内目录发现或读写，**绝不**隐式安装本机全局 Skills；只有显式执行 `skill sync`
（且非 `--dry-run`）才会经授权安装 `<skillPath>/global/*`。

```sh
ipab skill list
ipab skill list --swarm work --refresh
ipab skill resolve SCHEMA_OR_CONTENT --swarm work
ipab skill set SKILL_CID --global --schema SCHEMA_CID --replace --swarm work
ipab skill rm my-skill --swarm work
ipab skill rm --schema builtin://schema/node-app.v1 --swarm work
ipab skill rm my-skill --schema SCHEMA_CID --swarm work
ipab skill sync --dry-run --swarm work --json
ipab skill sync ipab code-review --agent github-copilot --yes
ipab skill sync ipab --replace --yes
```

`skill rm [NAME] [--schema SCHEMA]...` 使用位置参数 `NAME` 删除全局 Skill，使用
`--schema` 删除
类型关联 Skill（至少提供其一）。`skill sync` 仅扫描 `<skillPath>/global/*`；省略
`--agent`
默认安装到 `universal`（`~/.agents/skills`）；非交互须
`--yes`（仅跳过确认，绝不隐含覆写），
覆写已有文件或本地修改须显式传 `--replace`；`--dry-run`
仅预览不修改文件（若检测到本地冲突仍返回退出码 `1`）。

## 本机存储、配置与守护进程

```sh
ipab store usage
ipab store gc
ipab config get
ipab config set swarm.default local
ipab config set history.limit 50
ipab config reset history.limit
ipab daemon status
ipab daemon start
ipab daemon restart
ipab daemon stop
ipab daemon run
```

- 裸 `ipab daemon` 仅显示帮助，前台运行使用
  `ipab daemon run`，后台生命周期对称提供
  `start`（幂等）、`stop`（优雅排干退出）、`restart`、`status`（只读不自动拉起，未运行时返回退出码
  `1`）。
- 系统控制台（查看 runs、sessions、connections、storage、diagnostics）：从
  `silvermoon-work/ipab-apps` Releases 下载 `app.console.car` 并作为普通 App
  安装到 `local`
  Swarm（`ipab app set console ./app.console.car --swarm local`）；
  如需授予该精确规范 CID 本地宿主控制面特权（`daemon.observe`、
  `session.close`、`session.note.edit` 与 `privileged-console`
  `session.embed`），再显式配置 `ipab config set console.cid <CID>`（或环境变量
  `IPAB_CONSOLE_CID`——`ipab/apps/console` 名称本身绝不授予特权）。随后直接运行
  `ipab exec console`，或在 MCP 宿主中通过
  `session_exec({ app: "console", openBrowser: false })` 打开。
- **退出码契约**：`0` 成功，`1` 运行时错误（含 `daemon status`/`stop`
  未运行、`session call` 返回工具错误），
  `2` 参数/语法/用法错误，`3` CAS、命名或版本冲突（含 `fs set` 路径/CAS
  冲突、`session note` `NOTE_VERSION_CONFLICT` 与
  `SESSION_ID_CONFLICT`），`130`/`143` 信号中断。
  按需查看 `ipab --help` 及各命令 `--help`。

# IPAB 操作参考

## Swarm 与内容定位

Swarm 是人与 Agents 共同的信息共享域。未显式设置默认 Swarm 时，CLI 默认使用
内置单机 `local` Swarm（无需 Variable 服务、Kubo、daemon 或 HOME 身份即可使用
`publish`、`search`、`register`、`open`、`templates`、`skills`、`pin`）。
协作 Swarm 用于跨设备与多人共享；不同 Swarm 的同名路径可以指向不同内容。
本机别名只是选择 Swarm 的快捷方式，不是跨设备身份；保留别名 `local` 不可分配给
远端 Swarm，也不可删除。

全局选项（`--swarm URL_OR_ALIAS`、`--json`、`--state-dir PATH`、`--store-gateway URL`）
须放在子命令之前。仅 `register list|set|remove` 额外支持后置
`--swarm`（`set`/`remove`
可重复指定多个 Swarm，`list` 最多一个）；`profile` 和 `daemon` 不接受
`--swarm`。
当命令同时接收 `ipab://...` URI 与 `--swarm` 时，常规命令的优先级为：URI 中的
Swarm > 全局 `--swarm` > 当前默认 Swarm；但 `fs ls` / `fs stat` / `fs cat`
在 URI 与 `--swarm` 指向不同 Swarm 时直接报参数冲突（退出码 `2`）。

```sh
ipab --version
ipab doctor
ipab doctor --fix --yes
ipab swarm list
ipab swarm use work
ipab swarm use local
ipab --swarm work search hello
ipab --json search hello
ipab search hello --all
```

`doctor` 只读检查本机状态、受管 Kubo、HOME 身份、Swarm 登记与随包 IPAB Skill；
`doctor --fix --yes` 经授权补齐缺失组件、验证/升级兼容 Kubo，并全局安装或更新
随包 IPAB Skill（无需先加入 Swarm，不覆盖自定义内容或 Swarm 管理的 Skill）。

`search QUERY` 要求必填关键字（1..256 字符，不能无关键字列全量），默认检索当前
Swarm（未保存默认时为 `local`；v7 匹配路径及 Bundle
`title`/`description`，旧版按
名称子串；均非正文全文搜索）；`--all` 才检索所有已登记 Swarm，不能与 `--swarm`
或 `--current` 同用。v7 Swarm 支持
`--prefix PATH`、`--kind all|bundle|dir|file`、
`--schema CID`、`--limit N`、`--offset N` 及 `--refresh` / `--no-refresh`。
`ipab://work/notes/hello` 使用本机别名，`ipab:///notes/hello` 使用显式 `--swarm`
或当前默认 Swarm；空路径 `ipab:///` 或 `ipab://work/` 解析到该 Swarm 已验证的
根 State（可用 `get` 或 `open` 查看）。跨设备传递引用时使用 `--json` 返回的
`matches[].reference` 完整 URI，其 authority 编码稳定的配置 URL，不使用本机别名
或旧 Swarm CID。

### 创建、接入与管理协作 Swarm

```sh
# Owner 创建协作 Swarm（先配置 Variable 服务与 API Key）
ipab config set pointers.service https://service.example
ipab config set pointers.apiKey - < api-key.txt
ipab swarm create --alias work --name "Work"

# 新设备接入已有 Swarm（无 join 命令；审批后正常使用即自动接入）
ipab swarm set work CONFIG_URL
ipab swarm request work --output request.json
# 将 request.json 交给 Owner 审批（也可用 "-" 从 stdin 读入）：
ipab --swarm work swarm approve request.json --yes
ipab --swarm work swarm approve request.json --pivot --yes
```

`swarm set` 只保存本机短名，不联网、不检查成员身份；改指向已有短名需确认或
`--yes`，
旧 URL 的登记、凭据与默认设置保留。`swarm request`
只生成申请，不修改短名或登记，
也可直接传 `CONFIG_URL`（旧 `swarm add` 和 `swarm request --alias` 已移除）。
本地遗忘某个远端 Swarm 登记用 `ipab swarm remove work`（不撤销成员资格，不可删除
`local`）。

已有 Swarm 的操作用全局 `--swarm URL_OR_ALIAS` 或默认 Swarm 选目标，不在命令后传
Swarm 位置参数，例如
`ipab --swarm work swarm status`、`ipab --swarm work swarm members`。
`status` 与 `members`
默认优先读缓存并在缺失时拉取公开信息，不激活节点（`--refresh`
强制刷新）；`members` 公开列出包含 Owner 的所有成员与完整公钥。

远端 Swarm 的普通 `swarm approve`
仅授予成员 Profile 写权限；普通发布需要经 Owner
授权的 Pivot（由 Owner 以 `swarm approve --pivot --yes`
或
`ipab --swarm work swarm pivot grant MEMBER_PUBLIC_KEY --yes` 授权，成员侧以
`ipab --swarm work swarm profile --pivot true`
声明角色；在线 Owner/Pivot 或已授权
成员 Pivot 可在本机验证、递归 Pin 并签发 HEAD Receipt，不依赖第二台 Pivot 在线，
普通成员仍需远端授权 Pivot。此路径只确认本机持久存储，不承诺独立副本，
其他 Pivot 仍后台同步；仅声明角色不会授予 HEAD 权限。撤销 Pivot 权限只能通过不可逆的
`ipab --swarm work swarm exclude MEMBER_PUBLIC_KEY --yes`）。无 Pivot 时远端发布失败
（`local`
Swarm 不需要 Pivot）。实际远端 Swarm 网络激活时，后台 daemon 按需自动启动并
同步 HEAD、Skills（到
`universal`，保留本地修改与跨来源安装，不自动覆盖）、Templates
与 Registry，不安装系统服务或登录自启。

个人姓名／描述用
`ipab profile --name NAME --description TEXT`，跨 Swarm 共用、只更新
指定字段，`ipab profile --description ""` 清除描述；`ipab profile`
只读。更新先保存本机，
再同步已登记成员资格，部分失败返回非零并逐项报告；可重试同一修改或正常接入失败的 Swarm。
`ipab --swarm work swarm profile --address MULTIADDR` / `--pivot true|false`
仅配置所选
Swarm 的网络地址与 Pivot 角色，不修改个人姓名。独立 CID pin 也可仅在本机使用。

## 检查与读取

```sh
ipab --json bundle inspect CONTENT_CID
ipab --json bundle inspect ./note
ipab --json get ipab://work/notes/hello
ipab get ipab://work/notes/hello --output hello
ipab --swarm work get CONTENT_CID
ipab bundle import content.car
ipab bundle import ./note
ipab fs ls ipab://local/runs
ipab fs stat ipab://local/runs/<runId>/output
ipab fs cat runs/<runId>/output/result.txt --offset 0 --limit 4096
ipab fs cat ipfs://<CID>/result.txt
ipab fs cat ipfs://<CID> --raw > output.bin
```

`fs ls` / `fs stat` / `fs cat` 支持 Swarm 路径、`ipab://<swarm>/<path>` URI 以及
不可变内容直读 `ipfs://<CID>[/<subpath>]`（直接按 CID 读取时须带 `ipfs://`
前缀，不能传裸 CID；`ipab://` URI 与全局 `--swarm` 指向不同 Swarm 时直接报参数
冲突，退出码 `2`）。`fs cat` 将文件内容或原始 IPLD 块字节流式输出到 stdout：
支持 `--offset N`、`--limit N`、`--raw`（允许在 TTY 输出二进制内容及读取
`dag-cbor` 等非 UnixFS 原始块）与 `--refresh` / `--no-refresh`；禁止与 `--json`
同用（退出码 `2`），且向终端（TTY）输出二进制内容时默认拒绝（需重定向、管道或
显式 `--raw`）。在 MCP 侧，读取普通文件或原始块请使用 `fs_cat`，检查 Bundle
结构与 manifest 请使用 `fs_get`。

`bundle inspect` 接受目录、定义文件、CAR、CID 或打包内置引用（不支持 `ipab://`
URI）；
其返回的 `schemaCid`（文本输出中的 `Type CID`）即 `register set` 所需的
`TYPE_CID`。
`bundle import` 支持 CAR 或本地 Bundle 目录（遵循
`.bundle-ignore`，直接导入本地 Store，
不写 CAR、不编译、不执行 App、不自动 pin）。

`get` 验证并解包完整 Bundle，不执行入口；带 `--swarm work`
获取裸 CID 时，可从指定远端
Swarm 拉取本机缺失块。不指定 `--output`
时创建独立临时目录，普通 stdout 只输出绝对路径；
指定输出时目录须为新目录或空目录。临时目录在退出后保留，使用完毕由调用方清理；持久用途
请指定 `--output` 或复制。

JSON 结果的 `cid` 是实际内容，`targetCid`
是原始目标；若名称指向 Artifact，两者可能不同。
编辑迭代时保留 `targetCid`，不要用内容 CID 代替版本基线。`get --raw`
获取 Artifact 本身，
而不是其中的内容。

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
```

创建 `note.md` 后构建；`bundle build` 默认在源目录下写出 `dist/bundle.car`（可用
`-o` 指定路径）并导入本地 Store（不 pin，可用 `--no-import`
跳过导入），JSON 结果
提供 CID 和 CAR 路径：

```sh
ipab --json bundle build ./note
ipab pin CONTENT_CID
ipab --swarm work publish notes/hello CONTENT_CID
ipab --swarm work publish notes/hello NEXT_CONTENT_CID --expect OLD_TARGET_CID
ipab pin ipab://work/notes/hello
ipab pin list
ipab unpin ipab://work/notes/hello
```

`publish NAME SOURCE` 建立 Artifact 版本；`fs set` 直接绑定原始路径，
没有匿名发布或本机内容别名。
SOURCE 是准确 Bundle
CID、CAR、普通文件或目录；严格包装／校验标准 Bundle，不会编译、
执行 hooks、安装依赖或运行 App。普通项目采用既有 `package.json`
源码快照默认；独立
`.json/.yaml/.yml/.md/.txt` 文件按后缀包装，其他入口／类型须明确 manifest。
所有有效 Content Bundle（包括 App 与 Meta）创建 Artifact；名称须未占用，迭代须
提供准确旧目标 CID（同名冲突退出码
`3`，冲突后须重新获取当前版本处理差异，不直接覆盖）。
注意 JSON 字段区分：`ipab --json get` 返回 `{ cid, targetCid }`（`targetCid`
是目标/Artifact CID），而 `ipab --json publish` 返回
`{ cid, contentCid }`（这里的 `cid` 即新目标/Artifact CID，可直接作为下次
`--expect` 的值）。旧 direct Bundle 原样成为 previous 链尾，只有一个新
Artifact；相同内容也迭代。`--snapshot` 一律早期退出 2，不留成功兼容路径。
需要 direct App／Meta／其他 Bundle 时：

```sh
ipab fs set apps/reader --source ./app.car
ipab fs set apps/reader --source ./next.car --expect OLD_RAW_TARGET_CID
ipab fs set notes/raw RAW_CID
ipab fs rm notes/raw --expect RAW_CID
```

CID 与 source 互斥，FS 不解包／包装 Artifact，source 也返回原 FS JSON，
`cid` 即内容 CID。FS same-target no-op 不等同于旧 snapshot initial-only。
App／Meta 新 Publish 的 target 改变会在 stderr 明确诊断。
来源、Artifact、路径块通过一次 Daemon session stage，持久归属接管后才释放。
发布自动保护当前内容；`unpin CONTENT_CID` 仅释放普通 CID pin，
previous 历史由独立 owner 保留。当前 payload 解除 Name／pin 后可被显式 GC；
`fs rm` 不释放 pins／历史也不 GC。旧 v2–v6 FS 只读，不自动迁移；
旧 direct Meta 无法用 Artifact 维护，须新建 v7 Swarm 并显式转移审查过的路径。

`pin CID` 固定版本；`pin ipab://SWARM/NAME`
按规范配置 URL 和准确名称保存订阅，在相关
Swarm
HEAD 读取／同步时刷新，不持续后台监视。新版本校验保留成功前绝不释放旧版本；失败标
`stale`，删除名称标 `missing`，保留最后成功版本。`unpin REF`
仅释放保存的实际版本，不重新
解析 Name，不修改共享名称、不自动 GC（清理未引用块用
`ipab store gc`）。旧具名 pins 原样
归档在 `legacy_named_pins`，`pin list` 可见，可用准确 CID `unpin` 释放。

`bundle build` 直接打包单目录内容 Bundle；根 `ipab build`
是多来源通用配方组装（读取
`ipab.build.yaml`），两者均不负责应用编译。应用开发可从
`ipab templates render --help`
和 `ipab build --help` 开始。

## 使用 App、模板与 Skill

```sh
ipab exec --log APP_CID --help
ipab exec ./dist/app.car --help
ipab exec ipab://work/apps/reader CONTENT_CID
ipab register set TYPE_CID APP_CID --swarm work
ipab register set TYPE_CID ipab:///apps/reader --swarm work --swarm team --replace
ipab register list --swarm work
ipab register remove TYPE_CID --swarm work
ipab --swarm work open CONTENT_CID
ipab open ./note
```

`exec` 支持 App CID、Swarm IPAB URI、本地 CAR 或已组装的 App
Bundle 目录；CLI 选项
（如 `--log`、`--refresh`）须放在 `APP` 之前，`APP`
之后的所有参数原样透传给 App（无需 `--`）。
App 不是沙箱，只运行信任的 App。`exec` 与 `open` 产生的输出会自动挂载到
`ipab://local/runs/<runId>/output`（执行结束输出 `Mounted:`，可通过
`history list` / `history show` 的 `Mount:` 字段或 MCP `fs_history` 的
`outputPath` 定位，并直接用 `fs ls` / `fs stat` / `fs cat` 读取）。

`open` 支持内容 CID、Swarm IPAB URI、本地 CAR 或本地 Bundle 目录快照（遵循
`.bundle-ignore`，不编译、不发布、不 pin；不接受单个普通文件），使用已保存的
准确类型到 App 的关联，要求 App 声明支持该类型；不是自动选择应用。`open` 固定
只传一个内容 CID 参数，需要其他参数请用 `exec`。对于基于 `@ipab/open-sdk` /
`@ipab/mcp-apps-sdk` 的纯 MCP App，CLI 会通过 IPAB Daemon 托管的本地回环浏览
器伪 Agent Host（Standalone MCP App Host）在系统浏览器中渲染 `ui://` View（与
MCP 宿主 `ipab mcp` 共享同一套 UI 与 Session；关闭浏览器标签页不结束 Session，
传入 `--no-open` 可禁用自动弹浏览器）。`open` 仅查询内容 URI 的 Swarm，其次
全局 `--swarm`，最后当前默认 Swarm；不回退到其他 Swarm 或本机旧关联，已登记
App 失败也不会回退。

`register` 仅操作 Swarm；省略 `--swarm` 时使用当前默认 Swarm（未显式配置时为
`local`）。
`register set` 接受 App CID、Swarm URI、本地 CAR 或已组装目录，替换已有登记须加
`--replace`；
可重复 `--swarm`
写入多个 Swarm，逐个提交，不保证跨 Swarm 原子性（传入相对 URI 如
`ipab:///apps/reader` 时，会在每个目标 `--swarm`
中各自独立解析）。共享登记保存解析后的准确
App CID，App 更新后须显式替换；删除关联用
`register remove TYPE_CID`。旧本机 User 关联仅归档
在 `legacy_user_registrations` 中不再生效，需显式登记到 Swarm。

```sh
ipab templates list
ipab templates show node
ipab templates render node hello
ipab templates render web-app dashboard --param webAppDependency=0.1.0-rc.2
```

`templates list` / `show` / `render` 通过所选 Swarm 根配置的 `templatePath`
解析模板
（无默认模板，也无 builtin fallback；新建 Swarm 与内置 `local`
Swarm 首个 HEAD 包含全部默认
模板，维护模板可用 `templates set` /
`templates remove`）。`templates render TEMPLATE NAME [DIR]`
省略 `DIR` 时默认输出到 `./NAME`（须为新目录或空目录），只渲染 `project/`，可用
`--description TEXT` 和重复
`--param KEY=VALUE`，不运行 hooks 或安装依赖；显式目录、CAR 或
可用 CID 仍可离线渲染。

标准 Skill Bundle 包含根 `SKILL.md` 和它引用的资源。Swarm 在 `<skillPath>`（默认
`ipab/skills`）下分为两个扁平子目录：

- `<skillPath>/global/<skill-name>`：全局通用 Skill，随 `skills sync` 与 daemon
  同步安装到本机 Agent；新 Swarm 与内置 `local` Swarm 的首个 HEAD 包含普通 Name
  `ipab/skills/global/ipab`（包内 Skill 同时用于 `doctor --fix`
  的 Agent 引导安装，
  来源标记为 `bundled:ipab`，与 Swarm 来源互斥，没有运行时
  `builtin:skill.ipab`）。
- `<skillPath>/types/<schemaCid>`：按 Bundle 类型 1:1 关联的专用 Skill Bundle
  CID（必须为直接 Skill Bundle CID，不接受 Artifact 包装），供 Agent 按类型通过
  `skills show`
  发现；daemon 仅校验并 retain 到本地 Store，不全局安装到本机 Agent。
  空目录或缺失子目录视为空列表不报错；准确 CID 已缓存时仍可离线 `get CID`。

```sh
ipab --swarm work skills list
ipab --swarm work skills show SCHEMA_OR_CONTENT
ipab --swarm work skills set SKILL_CID --global --type SCHEMA_CID
ipab --swarm work skills remove --global my-skill --type SCHEMA_CID
ipab skills sync --dry-run
ipab skills sync ipab code-review --agent github-copilot --yes
ipab skills sync ipab --override-existing --yes
```

`skills list` 从同一已验证 HEAD 根配置的 `skillPath` 同时展示 Global Skills
（含准确 payload CID、frontmatter 安装名与本机安装状态）与 Type
Skills（`TYPE CID` → `SKILL NAME` /
`SKILL CID`）。`skills show <SCHEMA_OR_CONTENT>` 支持传入精确
`schemaCid`、内容 Bundle CID（自动解包 Artifact）、Swarm
URI（URI 的 Swarm 优先于
`--swarm` / 默认 Swarm）或本地
`.car`/Bundle 目录，返回关联 Skill 的名称、CID 与描述
（未关联返回退出码 `1` / `SKILL_NOT_FOUND`）。`skills set` 与 `skills remove`
在单次
HEAD CAS 中原子提交所有目标（`--global` 与可重复 `--type`）；目标已存在不同 CID
时需 `--replace`（否则退出码 `3`），全部相同则幂等。

`skills sync` 仅扫描 `<skillPath>/global/*`：无 Name 同步全部；安装名（如
`ipab code-review`）或完整共享 Name（如 `ipab/skills/global/ipab`）
均从同一已验证快照选择子集；省略 `--agent` 时默认仅安装到
`universal`（`~/.agents/skills`），
不按检测结果扩展到其他 Agent 专属目录，其他目标须显式重复 `--agent`
指定。一次只选一个 Swarm
（全局 `--swarm` > 当前默认），无 `--all`。`skills list` 与 `skills sync`
需要 Node >=22.20.0；使用准确固定官方 `npx skills@1.9.1` 全局 `--copy`
安装（`skills show/set/remove`
不触发 installer 门禁）。确认前显示来源、版本、目标路径和文件变更；`--dry-run`
不调用 npx。非交互须
`--yes`，该选项只跳过 IPAB 确认，不隐含覆盖授权；`--override-existing`
显式允许覆盖所选目标中非 IPAB 管理的同名 Skill 和 IPAB 管理内容的
本地修改，但不绕过跨 Swarm／来源冲突、symlink／junction 与预览后并发修改保护；若已通过
`doctor --fix` 安装随包 `bundled:ipab`，后续从含 `ipab/skills/global/ipab`
的 Swarm 同步其他
Skill 时请显式指定 Skill 名称，避免全量同步触发同名跨来源冲突。旧设备若账本中仍记录旧路径
`ipab/skills/ipab`，请先清理旧安装目录或显式使用 `--override-existing`
手工迁移。来源移除不自动卸载，部分
失败非零并可重试。
不执行 Skill
hooks／scripts；installer 不是沙箱，禁用官方遥测和远程审计。旧版 Swarm（无
`skillPath`
或旧 Meta）升级／同步不会自动改写，遇报错按 CLI 迁移提示处理即可。安装后的发现、
默认加载仍由 Agent 配置决定，不由 Bundle 的 frontmatter 保证。

## 运维与诊断速览

- 常用辅助命令：`ipab config get|set|reset`、`ipab store usage|gc`、
  `ipab history list|show|remove [--delete-output]`（App 执行记录、日志与产物
  挂载清理；`history remove` 默认保留 `ipab://local/runs/<runId>/output` 挂载，
  仅在传入 `--delete-output` 时连带卸载，且带防覆盖误删守卫，若路径已被手工改写
  为其他 CID 则跳过卸载）、`ipab daemon ui [--open]`（本地只读状态页）。
- 系统控制台（System Console，查看 runs、sessions、connections、storage、
  diagnostics）：CLI 可运行 `ipab exec builtin:app.system-console`；在 MCP
  宿主中通过
  `session_exec({ app: "builtin:app.system-console", openBrowser: false })`
  以 MCP Apps 嵌入打开（`daemon_status` 仅返回只读状态数据）。
- 退出码与输出：管理和开发命令用 `--json` 获取结构化结果（`exec` 和 `open`
  不支持 `--json`，
  原样透传 App stdio）；退出码 `0` 表示成功，`2` 表示参数/用法错误，`3` 表示
  `publish` 同名冲突，
  其他非零表示执行或部分失败。按需查看 `ipab --help` 和具体叶子命令的 `--help`。

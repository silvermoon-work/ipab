# IPAB 操作参考

## Swarm 与内容定位

Swarm 是人与 Agents 共同的信息共享域，不是单个 Agent 的本机目录。
域内共享名称统一映射到内容；不同 Swarm 的同名路径可以指向不同内容。
本机别名只是选择 Swarm 的快捷方式，不是跨设备身份。

```sh
ipab --version
ipab swarm list
ipab swarm use work
ipab --swarm work search hello
ipab --json search hello
ipab search hello --all
```

`search` 默认按名称关键字检索当前 Swarm，不是全文搜索，也不检索内置模板；
`--all` 才检索所有已登记 Swarm，不能与 `--swarm` 或 `--current` 同用。
未选择当前域时用 `swarm use` 保存默认值，或显式传入 `--swarm`，不自动扩大范围。
`ipab://work/notes/hello` 使用本机别名，`ipab:///notes/hello` 使用显式 `--swarm`
或保存的默认 Swarm。跨设备传递引用时使用搜索返回的完整 URI，其 authority
编码稳定的配置 URL，不使用本机别名或旧 Swarm CID。

已有 Swarm 的设备接入通过 `swarm request` 和 Owner 的 `swarm approve` 完成；
不是 `join`。具体参数按需查看 `ipab swarm request --help`。
本机短名用 `ipab swarm set work CONFIG_URL` 设置，不联网、不检查成员身份。
`ipab swarm request work` 生成申请，不修改短名或登记；也可直接传配置 URL。
改指向已有短名需确认或 `--yes`；旧 URL 的登记、凭据和默认 URL 保留。
旧 `swarm add` 和 `swarm request --alias` 已移除。

已有 Swarm 的操作只用全局 `--swarm URL_OR_ALIAS` 或保存的默认值选目标，
例如 `ipab --swarm work swarm status`、`ipab --swarm work swarm members`；
不在命令后传 Swarm 位置参数。members 公开列出包含 Owner 的所有成员与完整公钥。
个人姓名／描述用 `ipab profile --name NAME --description TEXT`，跨 Swarm 共用、
只更新指定字段，空描述清除；`ipab profile` 只读。更新先保存本机，再同步已登记
成员资格，部分失败返回非零并逐项报告；可重试同一修改或正常接入失败的 Swarm。
`swarm profile --address` 仅配置所选 Swarm 的网络地址，不修改个人姓名。
Swarm 选择同时决定共享名称和内容获取来源；独立 CID pin 也可仅在本机使用。

## 检查与读取

```sh
ipab --json bundle inspect CONTENT_CID
ipab --json get ipab://work/notes/hello
ipab get ipab://work/notes/hello --output hello
ipab --swarm work get CONTENT_CID
ipab bundle import content.car
```

`get` 验证并解包完整 Bundle，不执行入口。不指定 `--output` 时创建独立临时
目录，普通 stdout 只输出绝对路径；指定输出时目录须为新目录或空目录。
临时目录在退出后保留，使用完毕由调用方清理；持久用途指定输出或复制。

JSON 结果的 `cid` 是实际内容，`targetCid` 是原始目标；若名称指向 Artifact，
两者可能不同。编辑迭代时保留 `targetCid`，不要用内容 CID 代替版本基线。
`get --raw` 获取 Artifact 本身，而不是其中的内容。

## 保存、共享与迭代

Bundle 包含 `.bundle.yaml`、其引用的纯类型文件，以及入口和资源。
manifest 的 `title`、`entry`、`type` 必填；`description` 可选。
类型文件声明 MIME `contentType` 和可选 JSON Schema。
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

创建 `note.md` 后构建；构建的 JSON 结果提供 CID 和 CAR 路径：

```sh
ipab --json bundle build ./note
ipab pin CONTENT_CID
ipab --swarm work publish notes/hello CONTENT_CID
ipab --swarm work publish notes/hello NEXT_CONTENT_CID --expect OLD_TARGET_CID
ipab pin ipab://work/notes/hello
ipab pin list
ipab unpin ipab://work/notes/hello
```

`publish NAME SOURCE` 是唯一的共享命名动作，没有匿名发布或本机内容别名。
SOURCE 是准确 Bundle CID、CAR、普通文件或目录；严格包装／校验标准 Bundle，
不会编译、执行 hooks、安装依赖或运行 App。普通项目采用既有 package.json
源码快照默认；独立 `.json/.yaml/.yml/.md/.txt` 文件按后缀包装，
其他入口／类型须明确 manifest。发布自动保护内容，本机 `unpin CONTENT_CID`
仅释放普通 CID pin，合法历史保护仍保留。`--snapshot` 把 payload 直接链接进
永久保留的 publication 历史，普通 unpin 无法释放该保护；目前没有释放发布历史的 CLI。
`pin CID` 固定版本；`pin ipab://SWARM/NAME` 按规范配置 URL 和准确名称保存订阅，
在相关 Swarm HEAD 读取／同步时刷新，不持续后台监视。新版本校验保留成功前
绝不释放旧版本；失败标 stale，删除名称标 missing，保留最后成功版本。
`unpin REF` 仅释放保存的实际版本，不重新解析 Name，不修改共享名称、不自动 GC。
旧具名 pins 原样归档为 `legacy_named_pins`，list 可见，准确 CID
unpin 可释放原 owner。
发布具名内容默认创建 Artifact；
名称须未占用，迭代须提供准确旧 Artifact CID。冲突后重新获取当前版本并处理差异，
不以新内容直接覆盖。`publish --snapshot` 可为普通内容创建初始名称，不提供
该 Artifact 迭代链。根 `ipab build` 是通用配方组装，不负责
应用编译。应用开发可从 `ipab templates render --help` 和 `ipab build --help`
开始。

## 使用 App 与 Skill

```sh
ipab exec APP_CID --help
ipab exec ipab://work/apps/reader CONTENT_CID
ipab register set TYPE_CID APP_CID --swarm work
ipab register set TYPE_CID ipab:///apps/reader --swarm work --swarm team
ipab register list --swarm work
ipab open CONTENT_CID --swarm work
```

`exec` 将 App 引用之后的参数原样传给 App。`open` 使用已保存的准确类型到
App 的关联，要求 App 声明支持该类型；不是自动选择应用。
关联是所选 Swarm 的准确类型 Meta Name `ipab` 声明的 registryPath 下的
普通 Name，直接指向 App CID。Open 固定只传一个内容 CID 参数；
旧自定义 argv 不支持，需要其他参数请用 `exec`。
`templates render TEMPLATE NAME [DIR]`
的显式模板选择器同样通过 Meta.templatePath 解析，无默认模板；
新建 Swarm 首个 HEAD 包含全部默认模板，包内模板不提供 builtin fallback。
显式目录／CAR／可用 CID 仍可离线初始化。升级不自动改写已有 Swarm；
`get` 导出原始 Bundle，`templates render` 校验参数并只渲染 `project/`
到新建／空目录；
可用 `--description TEXT` 和重复的
`--param KEY=VALUE`，不运行 hooks 或安装依赖。
`templates show NAME`
普通输出提供使用示例、参数和有界文件树，JSON 保留技术元数据。
缺失／无效 Meta 或旧共享注册表会明确报错，须显式迁移。
`register` 仅操作 Swarm；省略显式 `--swarm` 时使用保存的默认 Swarm，
未选择则报错，需传入 `--swarm` 或执行
`ipab swarm use`。显式指定时操作对应 Swarm，
可重复指定多个，逐个提交，不保证跨 Swarm 原子性。共享登记保存解析后的准确 App
CID，
App 更新后须显式替换。Open 仅查询内容 URI 的 Swarm，其次显式 `--swarm`，
最后保存的默认 Swarm；没有选择则报错。不查询本机关联或其他 Swarm，
已登记 App 的获取、兼容性或运行失败不会回退。
旧 User 关联原样保存在状态数据库的 `legacy_user_registrations`
归档表，不再生效，
不自动上传或删除；检查提示的归档位置后显式登记需要共享的条目。

标准 Skill Bundle 包含根 `SKILL.md` 和它引用的资源。新 Swarm 的首个 HEAD
包含普通 Name `ipab/skills/ipab`；包内 Skill 仅作创建 seed，没有运行时
`builtin:skill.ipab`。准确 CID 已缓存时仍可离线 `get CID`。

```sh
ipab --swarm work skills list
ipab skills sync --dry-run
ipab skills sync ipab --agent github-copilot --yes
```

Skills 从同一已验证 HEAD 根配置的 skillPath 发现（旧 v2/v3/v4 使用 Meta），显示准确 payload
CID、
frontmatter 安装名与状态。无 Name 同步全部；安装名（如 `ipab code-review`）
或完整共享 Name（如 `ipab/skills/ipab`）均从同一已验证快照选择子集；
重复 `--agent` 指定目标，省略时用官方 API 检测到的全局支持 Agents。
一次只选一个 Swarm（全局 `--swarm` > 保存默认值），无 `--all`。
需要 Node >=22.20.0；使用准确固定官方 npx skills@1.9.1 全局 `--copy` 安装。
确认前显示来源、版本、目标路径和文件变更；dry-run 不调用 npx，
非交互须 `--yes`，该选项不绕过本地编辑、未受管理安装、跨 Swarm
与 symlink／junction 冲突保护。来源移除不自动卸载，部分失败非零并可重试。
不执行 Skill hooks／scripts；installer 不是沙箱，禁用官方遥测和远程审计。
旧 v5 根无 skillPath 时须新建已播种 Swarm并显式重发审查后的 Names，
不能发布用户 Name ipab 覆盖根配置；仅旧 v2/v3/v4 Meta 可以显式发布含
skillPath 的新准确类型并使用 `--expect`；
升级和同步不会自动改写已有 Swarm。安装后的发现、默认加载仍由 Agent 配置决定，
不由 Bundle 的 frontmatter 保证。

管理和开发命令用 `--json` 获取结构化结果，检查退出码后再继续。
按需查看 `ipab --help` 和具体叶子命令的 `--help`。

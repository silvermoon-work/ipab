# 核心设计：对象命令与 FS／Artifact 发布分层

状态：父 Agent 已真实评审并批准当前技术内容；技术 checkpoint 的提交／接受以事件日志及 Check 为准。
回答已接受调研范围的 Q01–Q05；其余问题、完整映射与实施触点见
[Supplemental.md](Supplemental.md)。

## 调研基线

实际源码基线为 `4a796e881b33018e5739c39c698c5858617e800a`，其中仅本 Idea
材料／事件继续变化，前置 Daemon 改造已在主线。下列路径／行号指该基线，不把旧
Idea 的预想当作实现事实：

- `apps/cli/src/cli.ts:126–200,1351–1933,1935–4070`：现有命令、解析、执行。
- `apps/cli/src/daemon-client.ts` 的 `store/swarms/runs/host` 类型方法，以及
  `daemon-api.ts:1978–2254`：CLI 已经调用 Daemon 的领域操作，并非 CLI 自行
  `inspect → import → fs set`。HTTP 的 `kind` 分派不是用户命令树。
- `swarm-fs-core.ts` 的 `setSwarmFsPath/commitSwarmPaths`：FS 已直接绑定 CID；
  `swarm.ts:8404–8533` 的 `publishContent` 仍有 Artifact／direct 两种语义。
- `swarm.ts:7949–7989,8157–8250,7421–7551`：Template set 目前版本化；
  Registry、Skill set 目前直接绑定。不能因名称都叫 set 就改变这些业务契约。

## Q01：命令按对象组织，少改名而不是少解释

推荐主入口：

```text
ipab swarm ...                 Swarm 自身／登记／成员与网络管理
ipab fs ls|stat|set|rm ...      共享路径的原始文件树
ipab search QUERY ...          共享搜索
ipab publish NAME SOURCE [--expect OLD_TARGET_CID]
ipab register list|set|remove ...
ipab templates list|show|set|remove|render ...
ipab skills list|show|set|remove|sync ...
ipab exec APP [APP_ARGS...]     保持核心短入口
ipab open CONTENT              保持核心短入口
ipab get REF ...               Bundle 原样导出
ipab build [SOURCE] ...         配方组装
ipab bundle build|inspect|import ...
ipab pin REF | pin list|show ... ; ipab unpin REF
ipab history list|show|remove ...
ipab config get|set|reset ... ; ipab store usage|gc ...
ipab profile ... ; ipab doctor ... ; ipab daemon [ui ...]
```

保留 `register`、`templates`、`skills` 的现有拼写，不为了单复数一致改成
registry/template/skill，也不新增同义别名矩阵。`fs ls/stat/rm` 是 shell
文件树惯用词；集合管理使用 `list/show/remove`，不用强行全部改成 get/delete。
`get` 导出原始 Bundle，`templates render` 参数化渲染新项目，不能合并。
`build` 配方组装与 `bundle build` 内容／类型打包也不能合并。
不新增 `host`、`runs`、`swarm fs` 或 HTTP route 同构包装。

**根帮助实际按操作对象分区，而非只换文档列表：**

| 帮助分区             | 必须可发现的独立根入口                           | 摘要／作用域                                               |
| -------------------- | ------------------------------------------------ | ---------------------------------------------------------- |
| Swarm 管理           | `swarm`                                          | 创建、登记、选择、成员授权与网络；区分本机登记和单域管理   |
| 共享文件树与制品     | `fs`、`publish`、`search`                        | FS 原始 CID 绑定；Publish Artifact 版本链；Search 只读发现 |
| 共享关联与资源       | `register`、`templates`、`skills`                | Registry App 关联、Template 版本／渲染、Skill 关联／同步   |
| 内容准备与使用       | `build`、`bundle`、`get`、`exec`、`open`         | 配方／打包、原样导出、执行／类型关联打开                   |
| 本机保留与执行记录   | `pin`、`unpin`、`history`                        | 固定 CID／跟随 Name、释放 holder、查询／删除执行记录       |
| 账号、配置与运行环境 | `profile`、`config`、`store`、`doctor`、`daemon` | 全账号资料、本机配置／GC、诊断、当前 state-dir Daemon 管理 |

这是 `cli.ts` 根 help 的呈现契约：所有根入口恰出现一次，不能因没有 subcommand
groups 条目而遗漏 `daemon`；其摘要显式展示 `daemon ui [--open]`。每个对象的
`--help` 展示全部动作、准确位置参数与作用域，global 选域规则在根帮助集中说明。
FS 摘要明确“不包装 Artifact”，Publish 摘要明确“为所有有效 Content Bundle
建立版本节点”；shared-domain 根入口互相独立，不加 host/runs/swarm 包装层。

**Publish 本身就是版本意图：**不要求额外 opt-in 标识，不新增
`--versioned/--artifact/--adopt`、配置开关或类型分派入口。普通 Artifact 发布
沿用原 argv／结果／基线；App／Meta 的新调用有意改为版本发布，必须用 stderr
诊断和迁移文档明确告知 target CID 改变，不能宣称全部旧 argv 语义兼容，见 Q05。

## Q02：Swarm 对象与作用域

`swarm` 保留 create/update、list/set/use/remove、request/approve/export、
members/status、profile、pivot grant、exclude/resume、replicate。
本机 alias set/remove 与远程成员增删是不同对象动作，不能互相代替；
账号 `profile` 保持独立且全账号生效，`swarm profile` 只改域内网络资料。

FS、Publish、Search、Register、Template、Skill 的独立入口仍可使用 Swarm；
Swarm 上下文不会使它们成为 swarm 的子命令。

- 引用操作：显式 URI authority > `--swarm` > 保存的 `swarm.default` >
  内置 `local` 默认。保存值明确为 null 时仍报无选择，不把 null 当作未保存；
  非法／未知显式选择不回退 local，不使用 `IPAB_SWARM`。
- `fs` 的 PATH 与 `publish` 的 NAME 是该域内路径，不接受 URI；
  用 `--swarm` 指定目的域。`get/open/exec/pin`、模板渲染等原有 REF/selector
  入口继续接受 URI，空 Name 指同一验证 HEAD 的 State root，不是 HEAD value CID。
- 所有单域操作累计重复 `--swarm` 都是语法错误，包括重复同一 alias；
  不再任由部分入口取最后值。仅 Register set/remove 保留多目标，Search `--all`
  保留跨域只读；详细规则见补充 Q12–Q14。
- CLI 解析选择并显式传给 API；Daemon 不新增“当前 Swarm”。配置／登记查询仍是
  只读请求，不把一次原子写拆成多次写。纯本地打包／渲染的来源不强制成员授权。

## Q03：FS 是路径到原始 CID 的绑定

```sh
ipab --swarm work fs ls [PATH] [--all] [--recursive]
ipab --swarm work fs stat PATH
ipab --swarm work fs set PATH CID [--expect OLD_CID | --replace]
ipab --swarm work fs set PATH --source SOURCE [--expect OLD_CID | --replace]
ipab --swarm work fs rm PATH [--expect OLD_CID]
```

`--source` 是迁移旧直接发布所需的**显式 Content Bundle 准备便利入口**：
与第二位置参数 CID 互斥；不是任意文件树猜类型器，不改变 `set PATH CID`。
接受的 Bundle／项目／独立文件来源及选取规则见补充 Q09。准备结果 C 直接绑定；
不会按 MIME／App／Meta／Artifact 类型产生另一版本节点。

`set PATH CID` 保持原始身份：CIDv0 输入按现有 `exactCid` 转成同一内容的
CIDv1 字符串，codec/hash/DAG 不变；可绑定 raw、UnixFS file/directory、
DAG-CBOR、Artifact 或其他本机可用原始 CID。不是 Bundle-only API，
不调用 artifactValue，不把 raw block 包装成 Bundle／Artifact。根块缺失仍返回
`CONTENT_NOT_FOUND`；新目标的原生 DAG 闭包须可保留，缺依赖不提交悬空路径。

| 当前 PATH      | 无基线                   | `--expect E`                         | `--replace`             |
| -------------- | ------------------------ | ------------------------------------ | ----------------------- |
| 不存在         | 创建                     | 冲突，即使 E 等于待写 CID            | 创建                    |
| 已指向待写 CID | 不改 HEAD，changed=false | 仅 E 等于当前原始 target 时不改 HEAD | 不改 HEAD               |
| 已指向其他 CID | EDIT_CONFLICT，退出 3    | 仅准确相等时替换                     | 显式允许替换当前 target |

`--expect` 和 `--replace` 互斥；`--yes` 不提供 FS 覆盖权，也不是基线。
原始 Artifact target 的 E 必须是 Artifact CID，不能传解包后的 payload CID。
`rm` 保持当前契约：不存在无基线为 PATH_NOT_FOUND，有基线为 EDIT_CONFLICT，
不是幂等 unpin；删目录解除该子树绑定并裁剪空父目录，不删 `/`。

根、`.bundle.yaml`、实际 root typeFile/entryFile 及以它们为首段的路径受保护。
保护基于每次最新 snapshot 的真实元数据，不硬编码 entry 文件名，也不把整个
`ipab/` 前缀列为禁写。v7 支持写；v2–v6 的 FS 仍为只读虚拟投影，虚拟父目录
`cid:null/readOnly:true`，不伪造目录 CID、不自动迁移。

JSON 保留现有 set 的全部字段：
`swarm,path,cid,previousCid,headCid,previousHeadCid,rootCid,previousRootCid,changed`。
其中 cid 永远是写入的原始 target，source 便利入口也不改形状。stat/ls 保留完整
字段及截断／跳过子树信息。解除路径不 unpin、不释放历史 owner、不执行 GC。

## Q04：Publish 是基于 FS 的 Artifact 版本操作

`publish NAME SOURCE [--expect E]` 总是产生准确 Artifact 类型的版本
Bundle A；JSON 保持
`{cid:A,contentCid:C}`，普通 stdout 只输出 A，诊断在 stderr。
Artifact 使用既有 `value/previous/timestamp` JSON 字符串，不改为原生 CID links，
不增加 writer、revision、schema、远程协议或历史索引字段。

- 首发：当前 Name 必须不存在，`A={value:C,timestamp:T}`。
- 迭代：`--expect E` 必須准确等于当前原始版本 target；
  `A={value:C,previous:E,timestamp:T}`。payload 相同也创建新版本，不做内容去重；
  缺基线的已占用 Name 永远冲突。无 `--replace`、`--yes` 或自动读当前再覆盖。
- SOURCE 可为任何有效 Content Bundle，包括 App／Meta／Template／Skill 和已
  存在的 Artifact Bundle。后者的 C 是显式输入 Bundle CID，不自动把它替换成
  最终叶子；既有 artifactValue 仍会有界递归解包，不改历史嵌套格式。
- 非 Bundle raw CID 用 FS；单块纯类型 CAR 不是 Content Bundle，不能 Publish。
- 已占用的直接 **Bundle** target D：用户显式 `--expect D` 后只生成一个新
  Artifact `A={value:C,previous:D,timestamp:T}`，**仅 Name→A 做一次 HEAD CAS**。
  D 是可读取的旧直接 Bundle 链尾，不是被追溯制造的 Artifact 版本；
  不生成任何中间基线节点、不伪造旧时间、不改 D 的字节或旧链。已有 Artifact E
  同样直接作 previous。旧目标及其准确业务依赖必须先完整验证／保留。
- raw／非 Bundle 旧目标明确失败并指引用 FS 管理；不凭猜测将其纳入版本历史。
  版本化 Meta 不会更新 v7 根配置；旧 v2–v4 `ipab` Meta 消费仍要求直接
  typed Meta，不能把版本化发布当成根配置迁移。

**实际 Schema／运行时允许上述链尾，无硬冲突：** `swarm.ts:457–474`
的 artifactType 仅要求 value/timestamp，previous 是可选
CID 字符串，没有“必须指向 Artifact 类型”的限制；
`parseArtifact:4162–4180` 只解析 previous CID；
`dependencies:8251–8316` 递归验证 previous 的有效 Bundle，并对非 Artifact
按自身类型收集依赖（App 的 source 仍保留），不会要求 previous 是 Artifact。
现有 `publishContent:8454–8461` 已直接写 previous=expected。
`artifactValue:6516–6548` 沿 value 解包，不重写 previous 或链尾。
因此保留 previous=D 正是既有格式／运行时契约，不需要合成基线节点。

**基线与重试：**Name 基线与 HEAD value CID CAS 是两层检查。Daemon 同域
mutex 内创建一次 T／A，8 次有界 HEAD 412 重试复用准确候选，并逐次核对 E，
允许其他路径并发推进，不自动接受同名变化。新 HTTP 调用会有新 T，不是可重放
发布 token；响应丢失后重复原请求可能 EDIT_CONFLICT，须 stat/get --raw 观察
实际 target，不能以“payload 一样”冒认成功。没有新增幂等 key 或跨调用事务。

**一次受保护的 Daemon 操作：**

1. 校验参数／选域，先验证目标 pointer／成员权限（local 不要求 HOME/Kubo），
   再创建现有 Ownership/session；来源在该 session 内校验、stage、导入并确认。
2. 验证 C 与其现有业务依赖，保留准确旧基线闭包；生成 A 也使用 staged
   import，不能先 `store.put` 再补 owner。按现有规则建立普通 C 的 CID pin。
3. 通过 `commitSwarmPaths` 的版本计划写 Name→A；路径目录块也在同一次操作
   stage，移交 durable owner 后才撤销 stage。只更新受影响路径。
4. 远端沿用 shallow CAR、路径目录 direct retention、内容 recursive provide、
   Pivot Receipt／solo self-Pivot 特例和准确 HEAD CAS；不拉无关当前 Name。
   local 沿用本机 SQLite HEAD CAS，不引入网络／身份。
5. 成功提交及必要 refresh 后才给成功结果；部分提交／确认未知非零报告。
   新 source／Artifact 路径复用已有取消选项与边界检查，保留已建立的
   pin／publication owner，临时 owner 在 durable 接管后释放；不扩建取消框架。

当前 payload C 的本机保护仍由普通 CID pin 提供，不将新 C 自动纳入版本历史
retainedRecursive；A 与准确 previous 的历史闭包通过现有 publication owner
显式保护。native DAG retain 不会追踪 value/previous 字符串。
local 的版本写必须同样落实该显式历史保留：现有 local pointer 只保留当前根，
忽略 plan.retainedRecursive，不能沿用旧文档“全链永久保护”的未实现承诺。
这是本次版本链／GC 安全的紧耦合修正，不回收或重写旧 owners。

## Q05：明确改变新调用的直接例外，已有数据不变

| 现有调用                                   | 目标／迁移说明                                                                   |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| 普通 `publish N C`                         | 原命令不变，仍生成 Artifact A                                                    |
| 普通 `publish N C --expect A`              | 原命令不变，仍生成 previous=A 的新 Artifact                                      |
| `publish N SOURCE --snapshot`              | 早期 INVALID_ARGUMENT／退出 2，指引 `fs set N --source SOURCE`                   |
| App／Meta `publish N SOURCE [--expect D]`  | 有意变为 Artifact 发布；需要 direct 时改 `fs set N --source SOURCE [--expect D]` |
| 已在 Store 的 App／Meta 或旧 snapshot 内容 | `fs set N C [--expect D]`，无需重复准备来源                                      |
| 有意将 App／Meta 或旧直接 Bundle 版本化    | `publish N SOURCE [--expect D]`；旧直接 D 作为准确 previous 链尾                 |

普通 FS 默认容许已相同 target 的 no-op，旧 snapshot 是严格 initial-only；
迁移说明明确这项不同，不将 source FS 描述为旧 snapshot 的完全等价别名。
出现 `--snapshot`（包括与 expect 并用）一律在访问 State／Daemon／来源之前
INVALID_ARGUMENT／退出 2；诊断明确“直接绑定请使用
`ipab fs set NAME --source SOURCE [--expect OLD_CID]`”，没有弃用成功路径。
源便利入口继续保护准备好的 C，裸 `fs set N C`
不额外建立普通 CID pin；两者既有／显式来源责任不同，不声称所有 FS 调用都会 pin。

App／Meta 不根据类型选择另一执行分支。Daemon 严格验证来源类型后，仅为迁移
输出 stderr diagnostic：“Publish now creates an Artifact version; target CID
will differ from content CID. For a direct binding use
`ipab fs set NAME --source SOURCE [--expect OLD_CID]`。”
成功时再明确 A 与 C；JSON 仍 `{cid:A,contentCid:C}`，不能添加警告包装。
普通内容不改变原版本语义，App／Meta 则有意改变新调用的 target CID；
旧自动化若需要直接 App／Meta 必须迁到 FS，不宣称旧双位置参数完全兼容。

仅保留既有版本发布的 `allowLegacyNames:true`，让 v2–v6 普通 Name 的 Artifact
发布保留原 State 格式；FS set/rm 仍只写 v7，不恢复类型切换的旧 direct pipeline。
旧 v2–v4 `ipab` Meta 的直接消费者无法用新版 Publish 维护直接 Meta：
诊断／文档明确此限制，需显式新建 v7 Swarm、审查后逐路径转移；
不新增迁移命令、不自动搬旧域、不声称版本化 Meta 等同根配置维护。
仓库需要 direct target 的调用改 FS；普通版本发布保持原命令。
旧 snapshot 仅保留拒绝／迁移诊断回归，不留成功兼容组。

已有数据完全不变。Registry 与 Type Skill 仍要求直接 App／Skill CID；
`register set TYPE ipab:///apps/tool` 可解包用户路径的版本化 App 再保存直接
App CID，不能将 Artifact CID 直接写入 registry。Global Skill／Template
读取保留既有有界 Artifact 解包。Template set 继续版本化其 Template，
不随 FS 的 set 命名改为 direct。

## 必须评审的取舍与交付边界

根 Publish 是通用版本发布入口，FS 是通用直接绑定入口；其余命令保留有效拼写并真正
按对象组织帮助。App／Meta 新调用有明确迁移诊断，snapshot 早期失败；
旧直接 Bundle 只作为 previous 链尾，不合成节点或改旧数据。
source/session/FS 复用现有 helper，仅修复新来源与 Artifact 操作紧耦合的
staging／历史 GC 保护，不借机重写取消、执行历史或保留框架。

所有源码、测试、帮助及直接调用者触点和分步验证在补充文档；本次只交付两篇技术
材料。无实现、无新增配置／远程 API／数据迁移工具，无 CI／部署完成声明。

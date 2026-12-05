# 补充设计：完整映射、来源契约与实施边界

父 Agent 已真实评审并批准当前技术内容。源码引用沿用 [Spec.md](Spec.md)
的准确基线。
回答调研范围 Q06–Q17；以下测试只是技术验证方向，不提前交付 test-scope/test-spec。

## Q06：全部既有命令到目标映射

表内 `=` 表示命令、位置参数和现有业务语义保留；不新增别名。
所有命令均保持现有具体选项，除单域累计重复 `--swarm` 的明确纠正、列明的新
FS source 语法及 Publish 直接例外的有意迁移。Swarm 选择规则统一不代表所有
本机命令必须选 Swarm；根帮助分区与完整发现契约见核心 Q01。

| 现有命令／参数                                                                    | 目标                                                                             | 作用域／性质                              |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------- |
| `--help`、`--version`                                                             | =                                                                                | 无状态                                    |
| `daemon`                                                                          | =                                                                                | 当前 state-dir 全域前台管理               |
| `daemon ui [--open]`                                                              | =                                                                                | 当前 state-dir 本机状态页                 |
| `doctor [--fix [--yes]]`                                                          | =                                                                                | 本机诊断／显式修复，免 Daemon             |
| `profile [--name N] [--description D]`                                            | =                                                                                | 账号，不接受 Swarm                        |
| `swarm create [--service U] [--resume OP]`                                        | =，保留 name/description/alias                                                   | 创建／恢复                                |
| `swarm request URL_OR_ALIAS [--pivot] [--output F]`                               | =                                                                                | 显式目标申请，不自动登记                  |
| `swarm approve REQUEST_FILE [--pivot] [--again] --yes`                            | =，`-` 为 Request STDIN                                                          | Owner 审批                                |
| `swarm export --output F`                                                         | =                                                                                | 单域 Request 导出                         |
| `swarm pivot grant MEMBER_PUBLIC_KEY --yes`                                       | =                                                                                | 单域 Owner 授权                           |
| `swarm exclude MEMBER_PUBLIC_KEY --yes`                                           | =                                                                                | 单域 freeze／轮换，不是本机 remove        |
| `swarm resume`                                                                    | =                                                                                | 单域恢复移除 journal                      |
| `swarm profile [--address M] [--pivot true 或 false]`                             | =                                                                                | 单域网络 Profile                          |
| `swarm status [--refresh 或 --no-refresh]`                                        | =，保留 local no-op 与 force 别名                                                | 单域公开检查缓存                          |
| `swarm replicate [--pivot MEMBER]`                                                | =                                                                                | 单域复制，不修改 HEAD                     |
| `swarm members [--refresh 或 --no-refresh]`                                       | =，保留 local no-op 与 force 别名                                                | 单域公开检查缓存                          |
| `swarm list`                                                                      | =                                                                                | 本机登记／默认选择                        |
| `swarm set ALIAS CONFIG_URL [--yes]`                                              | =                                                                                | 本机 alias 重定向需确认                   |
| `swarm use URL_OR_ALIAS`                                                          | =                                                                                | 保存默认域                                |
| `swarm remove URL_OR_ALIAS`                                                       | =                                                                                | 仅移除本机登记                            |
| `swarm update [--name N] [--description D]`                                       | =                                                                                | 单域 Owner 组织资料                       |
| 普通 `publish NAME SOURCE [--expect E]`                                           | =                                                                                | 单域 Artifact 版本链                      |
| App／Meta 同上                                                                    | 同一 Publish 生成 Artifact；direct 用 `fs set NAME --source SOURCE [--expect E]` | 有意改变新调用 target CID，stderr 指引 FS |
| `publish NAME SOURCE --snapshot`                                                  | INVALID_ARGUMENT／退出 2；指引 `fs set NAME --source SOURCE`                     | 早期拒绝，不保留成功兼容路径              |
| `get REF [--raw] [--refresh 或 --no-refresh] [-o DIR]`                            | =                                                                                | Bundle 原样导出，非 raw file cat          |
| `search QUERY [--all 或 --current] [FILTERS...]`                                  | =                                                                                | 默认单域，all 为显式多域只读              |
| `register list [--swarm S]`                                                       | =                                                                                | 单域关联列表                              |
| `register set SCHEMA APP [--swarm S]... [--replace]`                              | =                                                                                | 多域逐项直接 App 关联                     |
| `register remove SCHEMA [--swarm S]...`                                           | =                                                                                | 多域逐项删除关联                          |
| `templates list [--refresh 或 --no-refresh]`                                      | =                                                                                | 单域集合                                  |
| `templates show NAME [--refresh 或 --no-refresh]`                                 | =                                                                                | 单域 Template 描述／渲染预览              |
| `templates set NAME SOURCE [--expect E]`                                          | =                                                                                | 单域 Template 版本化便利操作              |
| `templates remove NAME --expect E`                                                | =                                                                                | 单域精确解除绑定                          |
| `templates render TEMPLATE NAME [DIR] [OPTIONS]`                                  | =                                                                                | 本地输出；selector／URI 才依赖域          |
| `skills list [--refresh 或 --no-refresh]`                                         | =                                                                                | 单域 Global 与 Type Skill                 |
| `skills show SCHEMA_OR_CONTENT [--refresh 或 --no-refresh]`                       | =                                                                                | 单域类型关联，不是任意 Skill cat          |
| `skills set SKILL [--global] [--type TYPE]... [--replace]`                        | =                                                                                | 单域多关联一次 CAS                        |
| `skills remove [--global NAME] [--type TYPE]...`                                  | =                                                                                | 单域多关联一次 CAS                        |
| `skills sync [NAMES...] [--agent A]... [--override-existing] [--dry-run] [--yes]` | =                                                                                | 单域发现，安装到显式 Agent 目录           |
| `build [SOURCE] [OPTIONS]`                                                        | =                                                                                | ipab.build.yaml 通用配方组装              |
| `bundle build SOURCE [--schema-only] [OPTIONS]`                                   | =                                                                                | Bundle／单 block 类型打包                 |
| `bundle inspect SOURCE`                                                           | =                                                                                | 定义、目录、CAR、CID 验证                 |
| `bundle import SOURCE`                                                            | =                                                                                | CAR／有效目录导入，不承诺持久 pin         |
| `exec [--log] [--refresh 或 --no-refresh] APP [ARGS...]`                          | =                                                                                | App opaque argv／stdio                    |
| `open [--log] [--raw] [--refresh 或 --no-refresh] CONTENT`                        | =                                                                                | 单域 registry；仅内容 CID argv            |
| `pin REF [--refresh 或 --no-refresh]`                                             | =                                                                                | CID 固定／Name 跟随                       |
| `pin list`                                                                        | =                                                                                | 本机 pins／归档发现                       |
| `pin show REF`                                                                    | =                                                                                | 本机保留信息                              |
| `unpin REF`                                                                       | =                                                                                | 原 Store 实际 roots 幂等释放              |
| `config get [KEY]`                                                                | =                                                                                | 本机 masked config                        |
| `config set KEY VALUE`                                                            | =，API key 仅 `-` + 安全 STDIN                                                   | 本机显式配置                              |
| `config reset KEY`                                                                | =，store.rpc 恢复特例保持免 Daemon                                               | 本机配置解除                              |
| `store usage`                                                                     | =                                                                                | 当前 Store block 字节统计                 |
| `store gc`                                                                        | =                                                                                | 显式 GC，不解除任何 holder                |
| `fs ls [PATH] [--all] [--recursive] [REFRESH]`                                    | =                                                                                | 单域原始目录                              |
| `fs stat PATH [REFRESH]`                                                          | =                                                                                | 单域原始 target                           |
| `fs set PATH CID [--expect E 或 --replace]`                                       | =；新增互斥 `fs set PATH --source SOURCE [--expect E 或 --replace]`              | 单域 direct，不解包／版本化               |
| `fs rm PATH [--expect E]`                                                         | =                                                                                | 单域解除路径                              |
| `history list [FILTERS] [--limit N] [--before ID]`                                | =                                                                                | 本机执行历史                              |
| `history show RUN_ID`                                                             | =                                                                                | 本机记录／关联现存日志                    |
| `history remove IDS... [--yes]` 或 `history remove FILTERS [--yes]`               | =                                                                                | 本机准确选择／确认删除                    |

已移除项保持错误，不借本次恢复：setup、root init、bundle init、
swarm add/request --alias、旧 Swarm 目标位置参数、name:、本机内容短名、
pin add/delete/rename、pin --type、store
RPC/backend:kubo、register 自定义 argv、
templates render --template、skills --all、daemon --swarm。
builtin 类型快捷名仅在原本接受的只读类型位置有效，不新增模板／Skill fallback。
不引入匿名 publish、全 Swarm 写入、运行日志独立 CRUD 或迁移命令。

## Q07–Q08：历史、动作与兼容边界

history 对应 `/v1/runs` 的已结束 RunRecord，而不是用户需学习的第二套 runs
命令。保留 ID／过滤／分页、完整 CID 与 argv 输出，show 仅给现存 stdout/stderr
日志路径；remove 先清自身日志，失败保留记录，释放其 history owner但不 GC。
`--log` 是单次 exec/open 调试开关，history 未开启仍明确失败，不记录 stdin。
源码：`history.ts:119–150,177–330`、`cli.ts:3908–4069`、`logs.ts`。

用户动作拼写遵循对象词汇，不追求机械统一。根帮助按核心 Q01 的对象分区呈现，
保留所有既有根与动作，包括 daemon/ui；不把 Publish 根命令标为 Deprecated。
主用法显示 `publish NAME SOURCE [--expect E]` 与 `fs set PATH --source SOURCE`，
明确“版本链”与“直接绑定”。App／Meta Publish 的迁移诊断只去 stderr，
JSON 不增加 deprecated/message 包装。旧 snapshot 一律早期
INVALID_ARGUMENT/退出 2并指引 source FS，snapshot+expect 同样拒绝，
不能作为“别名”开放覆盖。
URI 解析不从命令重命名推导；fs PATH 与 publish NAME 按各自现有路径限制处理。

## Q09：来源形式、职责与身份

### 来源矩阵

| 来源                                      | FS `set PATH CID`                 | FS `set PATH --source SOURCE`／Publish         | 其他原有入口                                   |
| ----------------------------------------- | --------------------------------- | ---------------------------------------------- | ---------------------------------------------- |
| 原始 Store CID（raw/file/dir/cbor/other） | 本机根及原生 DAG 可保留，直接绑定 | 非 Content Bundle 拒绝                         | stat 看原始块；不扩大 open/get/pin 输入契约    |
| 有效 Content Bundle CID                   | 同一原始 CID                      | 同一 C，经严格验证／依赖保留                   | exec/open/get/pin 按原有能力                   |
| 自足单根 Content Bundle CAR               | 不接受路径                        | 验证原始 roots／records／hash，保留原 C        | bundle import/open/exec/register/skills 原规则 |
| 单 block 类型 CAR                         | 先导入后可绑类型 CID              | 拒绝，不当 Content Bundle                      | bundle build --schema-only/inspect/import 保留 |
| 显式有效 Bundle 目录                      | 不接受路径                        | `.bundle-ignore` 选取，固定 Builder 参数生成 C | open/exec/import 可快照，不编译／回写          |
| 目录有非法／旧 manifest 或缺 type/entry   | 不接受路径                        | 失败，不降级源码项目                           | 所有 Bundle 输入同样严格                       |
| 无 manifest 源码项目                      | 不接受路径                        | captureSource 的 package.json 快照默认         | 不是 open/exec/import 的合法普通目录           |
| 独立 `.json/.yaml/.yml/.md/.txt` 文件     | 不接受路径                        | 显式 source 便利入口包装 Content Bundle        | 不是 open 输入，不执行／猜 App                 |
| 其他独立文件、隐藏文件、symlink／特殊文件 | 不接受路径                        | 失败，指引显式 manifest/type 目录              | 不新增 raw file 上传／cat                      |
| IPAB URI／builtin 引用                    | 不接受                            | SOURCE 不新增支持；先通过既有读取获得准确 C    | 原有 get/exec/open/template render 等仍支持    |

standalone source 包装的是明确选定的 Content Bundle，不是 Artifact；
FS core 对同一个 C 的行为不随来源改变。生成 manifest/type 不写回项目。
源码快照沿用 `source-bundle.ts:21–157` 的嵌套 .gitignore、强制排除
.git/.ipab/node_modules/dist/.bundle-ignore/.ipab-app-*，包含允许的未跟踪文件，
前后 sourceFingerprint 不同则失败；不套用机器全局 gitignore。
显式 Bundle 目录继续用 `selectedTree` 的 .bundle-ignore 与 dist 输出排除，
不能借重构 source helper 改选取规则。独立文件读取使用现有路径／字节预算。

CID 的 canonical 化只换表示，不重编码内容。CAR 导入不解包再构建；有效目录
快照有其确定编码身份，不宣称任意环境可复现。SOURCE C、Artifact A、类型 CID、
State root R、HEAD value 的 CID V 五者独立；准确 HEAD CAS 用 V，不用 R/A/C。

### 统一保护，不能先 import 再 set

`publish-source.ts:14–115` 目前用普通 `store.put` 导入生成块；
`authoring.ts:454–519` 的普通 bundle import 也不提供跨命令 durable owner。
新便利写**不能**沿这两个裸导入路径后才保留，也不能由 CLI 连续调用它们。
复用 `authoring.ts:279–332` 的 snapshotLocalBundle 的 CAR 校验／导入能力与
`history.ts:177–266` 的 Ownership.importBlocks；CAR、选定目录、源码快照、
独立文件、生成 Artifact 都进入同一个命令拥有的 session。保留原目录入口的
`selectedTree(..., output=dist)` 选取参数；不能直接换成 snapshotLocalBundle 的
目录默认选取而改变 C。只在现有 helper 内增加本次所需的 owner/session/options
接点；不扩建 source registry、操作框架或取消／执行历史恢复体系。

现有 Store `importBlocks` 的 stages→intent→prepare→onRetained 顺序见
`packages/ipfs-store/src/retention.ts:899–963`；onRetained 保存 Hold 后才撤销
intent。sourceFingerprint 复核和类型／内容验证通过前保留 stage/临时 owner，
不会发布部分来源。GC 同时到来必须保护 staged／intent／owner roots。

`unixfs-tree.ts:182–403` 的 applyUnixfsMutations 目前直接 put 新目录；
为本次受保护提交增加可选写块回调，commit 路径调用现有 stageBlock，默认调用方
仍用原 put。只改必要写块接点，不复制 UnixFS 算法、不给 CLI 新维护协议。
失败清自己的 session，不删共享 block／未知文件、不撤销已转交 durable roots。
普通 bundle import 的非持久契约不变。

## Q10：准确基线与幂等性

FS 规则见核心 Q03。Publish 的 absent/expect 是严格 Name 基线，不用
payload 相等忽略失配。旧直接 D 必须是有效 Bundle，先验证／保留 D 的准确依赖，
再仅生成 A（previous=D）并一次原子提交 Name→A；验证／保留失败不改 Name。
已有 Artifact 同样 previous=E，不合成基线、不改旧 bytes。raw／非 Bundle
旧目标不纳入版本链，用 FS 管理。snapshot 早期失败，source FS 的 same-target
no-op 与旧严格 initial-only 行为的差别明确写入迁移说明。

模板 set/remove 仍严格 expect 原 target，set 同 payload 仍产生新版本；
Registry set 相同 App 是 no-op，冲突需要 replace（现有退出 1，不统一改 3）；
Skill 多关联相同 CID 为 no-op，冲突退出 3。批量成功不能把这些规则改成自动 CAS。
remove 缺失的各业务错误、FS rm 与 unpin 的不同幂等性都保留。
源码证据：`commands-on-unixfs.test.ts:626–811,1084–1192`；
`swarm-workflow-catalog.test.ts:547–647`；`swarm.ts:7421–7660,8157–8216`。

只承诺单次请求的候选固定／HEAD 有界重试，不承诺跨请求幂等发布。
没有持久发布 journal、重试 token、事务服务或自动回滚。响应不明须查实际 HEAD；
普通 FS 可在准确 target 已相同且无旧 expect 时 no-op，但不能替 Publish 确认
一个未知的版本提交。误把内容 CID 作为 --expect 必须冲突。

## Q11：raw target、Bundle payload 与读输出

| 入口                    | 原始 target／payload 契约                                                |
| ----------------------- | ------------------------------------------------------------------------ |
| fs ls/stat              | cid 原始路径 CID；目录浅读，不探测 Artifact value                        |
| search                  | 当前搜索服务的 target/reference／metadata，保留现有 JSON                 |
| get                     | `{cid,targetCid,directory,...}`；默认解包 value，raw 保留 target         |
| open                    | 默认解析 payload；raw 选择原 target 的类型关联，唯一内容 CID argv        |
| exec                    | App 引用解析到 App payload；不解释 App 参数尾部                          |
| pin CID                 | 固定精确 Bundle，不隐式“只 pin Artifact 的 value”                        |
| pin URI                 | 保存 raw target 与实际 cid；有界 currentDependencies，不随 previous 全链 |
| register                | registry Name 必须直接 App CID；不把 Artifact 当 App                     |
| templates/global skills | 沿既有读取有界解包 Artifact                                              |
| type skills             | 直接准确 Skill Bundle 关联，不接受 Artifact                              |

artifactValue 上限 64／防循环、currentDependencies 上限 64、
publication dependencies 上限 256 均保持；不靠转换 CID links 绕过预算。
原始普通目录／文件可被 FS／Search 看见，不意味着 get/open/exec 能运行它：
Bundle 消费明确失败，不猜类型或临时创建 Bundle。v7 State root 采用浅 Bundle
验证，不全量拉兄弟子树；Name→Artifact 不是文件树的透明符号链接。
源码：`swarm.ts:6432–6547,6695–6763,8051–8127,8251–8317`。

get 输出目录生命周期、stdout 单绝对路径与完整 JSON 保持，不与 render 合并。
现有导出的默认临时目录由使用者清理；技术研究／验证不得操作已有用户导出或
共享 Store。templates show 的示例／参数表／有界文件树不是导出文件。

## Q12：单域、跨域与多关联

- fs、publish、templates、skills（含 sync）、register list、
  Swarm 既有域内管理命令严格单域；同值重复也拒绝，命令前后累计计数。
- Register set/remove 保留重复 `--swarm`，解析后按 canonical URL 去重并保留
  首次顺序；URI source 的显式 authority 优先，空 authority 在每个目的域
  独立解析。单个本地 App 来源快照一次，临时 owner 到全部目标结束才释放。
- set 多域已由一个 Daemon batch 请求顺序处理；remove 目前由 CLI 逐域调用，
  保持其准确 completed/error 行为，不为本次另造跨域事务。取消在两项之间停止
  后续目标，已提交不回滚，失败只给非零及已完成域诊断，不给完整成功 JSON。
- Skill 的 repeatable type 按准确 CID 去重排序；global+types 属于一个域、
  一个 snapshot、一次 HEAD CAS，任一冲突全部不提交。sync 安装不是 HEAD CAS，
  单个 Agent/Skill 失败逐项报告及 pending 归属，保持部分失败非零。
- Search `--all` 明确只读所有登记（含 local）；不能和 current／swarm 同用，
  不默默扩大单域查询。保持聚合／分页／远端 Pivot 失败规则。

证据：`cli.ts:2535–2665`、`daemon-api.ts:2021–2187`；
`swarm.ts:7421–7660`、`skills.ts` 的 manageSkills；不把多类型说成多 Swarm。

## Q13–Q14：解析、输出、Swarm 选择与免 Daemon 范围

全局 json/state-dir/store-gateway/swarm 仍在命令前，Register 的后置 swarm
特例保留；不把 exec APP 后面的任何 global-looking flag 抢回 CLI。
单域累计重复 swarm 统一拒绝。其他全局重复 json、state-dir、store-gateway
保留现状，不借此全面重写 parser。新 source 参数只能在 fs set，不接受
CID+source、空 source、重复 source，互斥检查在状态访问之前。

refresh/no-refresh 与 force/no-force 的正反组合互斥；同向旧别名沿现有规则。
status/members 缓存优先、缺失拉公开信息、refresh 不触碰 HOME/Kubo 的语义不变；
其他命令保持 TTL／miss／lazy private source，源码实际存在的 forced miss refresh
不由新命令命名偷偷重写。publish/fs 写从最新 HEAD 计划，不用 read-only 缓存
作为授权或写入权威。

普通结果在 stdout，进度／迁移／保留／错误在 stderr；JSON 只打印原有完整成功
payload。API 错误保留 `{code,message,exitCode,phase}`，NDJSON 仍为
diagnostic/result/error，不把 HTTP 200 的流中 error 当成功。
解析 2、业务 1、精确冲突原有 3、SIGINT 130、SIGTERM 143；
App exit 保持原返回，exec/open 不支持 json。终端 stdin/stdout/stderr 继承、
日志模式仅 pipe stdout/stderr、IPC prepare/finish/cancel 生命周期不变。

**前置实际实现不同于旧技术 Idea：**

- `cli.ts:1935–2256` 已有 build **与 bundle build** --no-import、
  本地 .car bundle inspect、config reset store.rpc 恢复特例；
  不只有旧技术文档列的四类免 Daemon。
- build 是 assembly.js 配方组装，不是 tsc/esbuild 编译。--no-import 分支若有
  State 会只读保存的 outputDir；“免 Daemon”不等于从不读本机配置。
- daemon ui 目前按需连接／启动选定 state-dir Daemon，并非旧记录说的“不启动”。
- `daemon-api.ts:1978–2187` 在 Daemon 内做 source/type/domain 业务；
  `wrapArtifact:true` 当前只额外校验块，**实际没有包装 Artifact**。
  不将它当作已有版本 API。本次 raw FS 拒绝 wrapArtifact=true（false/省略可
  兼容），并在 typed client 移除该无效承诺；kind publish 才是实际版本操作。
- API matchRoute 虽给请求 signal，fs set/rm 等 handler 当前没有接入；
  不能据旧 Idea 声称取消已经贯穿提交。本次新增来源／Artifact 操作只复用
  已有 request/options signal 和提交边界检查，不全面修复旧 FS／其他领域取消，
  也不承诺在途 CAS 可撤回，见 Q15。

常规 CLI→Daemon 边界、loopback Bearer/Host/Origin、state-dir 单例、health
api:v1、
无系统自启保持。仅本地来源而无需域的 bundle 工具／显式 Template render 不新增
成员选择限制；open 本地 Bundle 仍需要 registry 域，exec 本地 App 不因此要求
远端成员身份。API swarm 不得默默从保存默认值补齐。

## Q15：授权、保留、GC、失败与取消

新写链复用现有 readyMembership／pointer、root path guard、
writeNamesHead、provideShallowContent、Retention 两阶段协调，不能绕开 Receipt。
远端保留现有独立 Pivot 授权及单成员 Owner self-Pivot 特例；不新增 Worker API、
公共网 fallback、全量权限预检或跨进程锁。普通状态操作仍不全目录扫描／repair。

保留职责：

- source operation 的 Ownership/session 保护未完成输入及候选；source 成功准备后
  按现有发布来源契约建立 C 的普通 CID pin，冲突后该 pin 仍可显式 unpin。
  裸 FS CID 不建立普通 pin，提交所需的 durable retention 独立。
- 远端 v7 每次 commit 的路径目录 blocks 为 direct-retained，target/native
  dependencies 为 recursive provide；新版本 C 不进历史 retainedRecursive，
  A/准确 old dependencies 显式历史 owner。旧 v2–v6 原生 DAG 与
  publication v1 不重写，不把其他 current Names 拉进新出版依赖。
- local HEAD 的 stable owner 只递归保护当前根；direct target 是 native link，
  可被该根保护；Artifact value/previous 是字符串，必须另落实版本计划中的
  durable 历史 roots。普通 source pin 保护当前 C。历史 owner 新增保护不
  解除任何旧 owner，也不声称补救了已被 GC 的旧缺块版本。
- raw FS 绑定现有 Artifact 只保护它的 native DAG；不会自动遍历字符串版本链。
  高级 Publish 才按 dependencies 显式保留。rm/unpin/history remove 各自只管
  路径／记录／已有 owner，GC 仍是独立显式命令，无 Kubo GC。
- 旧 snapshot 的“永久 publication 历史”文案不准确：新 publication 不再链接
  旧 publication，local 只保留当前根。拒绝旧 flag 的迁移文案写实际 owners
  的保护，不把 Name 存在等同于全历史保证；已独立保留的远端 publication
  owners 不清理。

本次 GC 修正限于新 source／Artifact 事务：来源、A 与本次创建的路径块不能有
put→retain 空窗；local 显式落实版本历史 roots，准确 previous 的闭包验证／保留
失败不得继续提交。现有 sourceFingerprint、CAS、staged ownership 与 durable
移交机制保留。history CRUD、inactive recovery、通用 retain/release、普通 bundle
import 的非持久契约均不重写；不借此处理无关取消或保留缺陷。

失败时序与可观察事实：

1. 参数／路径／版本／授权不合法：不提交；source 未建立 pin前失败不谎称 pinned。
2. source/类型/闭包／stage/retain/confirm/provide/Receipt 失败：不继续 HEAD，
   保留已建立 durable roots；错误必须列出“未提交”或真实不确定状态。
3. HEAD 412：最多 8 次重新计划，固定准确版本候选；同名基线变化立即冲突。
4. HEAD 应答丢失／非确认错误：HEAD_UNCONFIRMED，不能断言“没改”；
   诊断带 candidate，既有 owner 保留，要求检查。
5. 已写 HEAD 的 refresh/Name pin 同步失败：PIN_STALE 非零，明确已提交 CID，
   不能返回正常成功 JSON、不能回滚或减旧 Name pin roots。
6. 新 source／Artifact 操作复用已有 CLI request 取消与来源／Store options
   signal，
   在慢准备后及每次 CAS 前检查本次请求是否取消，不因取消启动新尝试。
   CAS 已发出不能保证撤回；如应答不明保留 candidate 与 durable roots，明确
   未确认；已确认则报告真实提交 CID，不回滚、不释放 durable roots。
   清理只属本次 session。既有 SIGINT/SIGTERM、App IPC 与 stdio 契约保持；
   不取消其他客户端、daemon 周期任务或共享 daemon。

现有 Scope/Receipt 的远程请求超时／签名／幂等规则不改。只给新增来源／版本路径
传已有 signal 并加必要边界检查，不重构全 SwarmContext／网络 provider 的取消，
不新增 cancel endpoint／发布 journal，不顺带修复旧 fs rm 或执行 history。

## Q16：准确源码／文档／调用方触点

只改必要现有文件；以下是拟实施清单，不是已改文件：

| 文件／符号                                                                                                                        | 拟改内容                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/cli.ts` commands/groups/help/parse/performCli                                                                       | 对象分区帮助含 daemon；Publish 唯一版本语义、snapshot 早期拒绝、source 互斥、单域累计计数、稳定 emit            |
| `apps/cli/src/daemon-client.ts` swarms.fsSet                                                                                      | 用现有文件内 discriminated union 区分 raw/source/publish/domain；给各 result 准确类型，去无效 wrapArtifact      |
| `apps/cli/src/daemon-api.ts` matchRoute/handleSwarmFsSet                                                                          | kind publish 直接版本化；新 source／Artifact 单请求准备/持有/提交/释放，复用已有 signal；不改旧 rm 取消         |
| `apps/cli/src/publish-source.ts` publicationSource                                                                                | owner/session/options 的 staged 路径，保留所有原选取／来源判断                                                  |
| `apps/cli/src/authoring.ts` snapshotLocalBundle                                                                                   | 复用准确 CAR 校验／staged import；仅按需接选取参数，不扩大普通 import 契约或修复无关异常包装                    |
| `apps/cli/src/swarm.ts` publishContent/jsonBundle                                                                                 | 去 App/Meta/snapshot 类型分派；一个 Artifact A、previous=准确 E；生成块 staged；保持 domain helper 与旧数据格式 |
| `apps/cli/src/swarm-fs-core.ts` commit/set options                                                                                | 新操作 stage／提交边界接点，raw 不包装，local 落实显式高级历史 retention；rm 无关行为不改                       |
| `apps/cli/src/unixfs-tree.ts` applyUnixfsMutations                                                                                | 可选 writeBlock 回调，把 commit 的新目录放进 operation session                                                  |
| `apps/cli/src/content-provider.ts`                                                                                                | 复用现有 shallow/native/recursive roots 与 options；原则上不需改文件                                            |
| `apps/cli/src/templates.ts` templatePublicationSource                                                                             | 对接同一 owner/source；仍仅有效 Template 来源，不增加 URI fallback                                              |
| `apps/cli/src/history.ts` Ownership                                                                                               | 直接复用 hold/importBlocks/onRetained/release 与已有 options；不改 history／recovery                            |
| `README.md`、`docs/reference.md`、`docs/local-swarm.md`、`docs/swarm-meta.md`、`docs/design-overview.md`、`docs/agent-project.md` | 当前主命令／来源／版本与保留迁移；保留自定义 guidance／历史版本记录                                             |
| `skills/ipab/SKILL.md`、`skills/ipab/references/USAGE.md`                                                                         | 新版例子、原始/版本 CID、FS 不包装、snapshot 拒绝／App/Meta 迁移与 source 原子性                                |
| `silvermoon/cli/src/ipab-bridge.ts`、`silvermoon/cli/test/cli.test.ts`                                                            | 资产注入改 direct source 写／raw stat，保留准确 old target 与归属保护                                           |

不改 Artifact type、Variable/Pivot wire protocol、State format、package
manifest、
锁文件、Node/依赖版本、CI/hook/覆盖率配置或 AGENTS.md；不新建 command registry、
operation framework、配置模块或公共类型文件。类型可以在现有 daemon-client/
swarm-fs-core 文件定义，API URL 保持 `/v1/swarms/fs/set` 等；kind 不再虚假承诺
统一 raw FS 返回值。不保留旧类型切换发布适配或第二套业务函数。

### 精确 API 输入／输出

保持认证后的 `POST /v1/swarms/fs/set`，在现有类型文件内定义如下 union；
不要求用户学习 URL，不增加 remote endpoint：

```ts
type BindingRequest =
  | {
      kind: "fs";
      swarm: string;
      path: string;
      cid: string;
      expect?: string;
      replace?: boolean;
    }
  | {
      kind: "fs";
      swarm: string;
      path: string;
      source: string;
      expect?: string;
      replace?: boolean;
    }
  | {
      kind: "publish";
      swarm: string;
      name: string;
      source: string;
      expect?: string;
    };
```

`kind:"publish"` 就是实际 Artifact 版本操作，不新增另一 publish kind、不保留
旧 direct 类型切换。kind 省略仍表示原 raw fs；fs 的 cid/source 必须恰好一个，
不能仅以 TS 静态互斥代替 Daemon
runtime 校验。未知 kind、publish 的 snapshot/replace、
raw fs 的版本包装请求明确 INVALID_ARGUMENT，不能落入默认 raw 分支。
API 的 snapshot 字段同样在选域／来源访问前拒绝，并指引 source FS；
不是允许旧 HTTP 客户端继续 snapshot 的旁路。
已有 raw validator 的合法可选值继续是仅验证、不包装；不新增验证能力。
domain 的 template/register/skill variants 保留各自原参数／结果，不能让
上面的 BindingRequest 冒称覆盖全部 API payload。

CLI Publish 的 NAME/SOURCE 保持两位置参数，--expect 保持原普通选项位置；
不新增版本 opt-in flag／保留子命令。--snapshot 任意位置出现均在访问 State 前
拒绝。fs source 为 flag value，CID 不再必填但和 source 恰一；任何合法
Name（包括 version）都不成为新保留词。

raw/source fs 返回准确 SetSwarmFsPathResult（见核心 Q03），publish
返回 `{cid:A,contentCid:C}`；前者始终为本次新 Artifact，App/Meta 也不例外。
没有在稳定 CLI JSON 上增加 mode/previousArtifact/commitStatus。
错误 payload 保持 DaemonErrorPayload；同一个 HTTP 请求中的 diagnostic 输出
保留候选 CID与提交确认状态，失败不转换成正常 result。

shared helper 内的计划只需区分直接 FS 与 Artifact 发布的基线：
raw FS 允许同 target 无基线 no-op，source FS 使用同 raw 基线；
publish 严格 absent/expect，previous 恒为准确旧 target，不制造中间节点。
沿用既有高级发布的 allowLegacyNames，FS 仍 v7-only。
这些是边界已选定的业务策略，不再由 fs core 或 CLI 根据 Schema 偷偷推断。
typed client 重载将准确 variant/result 对应，避免现有 fsSet 的返回类型
SetSwarmFsPathResult 实际被 publish/domain as unknown 强转。

### 直接调用方迁移盘点

实际搜索 `publish/--snapshot/fs set` 已发现以下非兼容调用；实施时以同范围再查，
不能仅更新 README：

- `bundles/variables-worker/test/mvp.test.ts:785–1151`：snapshot 改 source FS；
  普通版本 CAS 保持 publish，调整 FS 输出 cid 的既有断言。
- `test/swarm-onboarding-publish/src/testcase.ts`、
  `test/member-role-and-exclude/src/testcase.ts`、
  `test/pivot-bridge-overlap/src/testcase.ts`：直接发布／权限失败用 source FS。
- `test/bundle-app-roundtrip/src/testcase.ts`、
  `test/daemon-sync-assets/src/testcase.ts`：App／Content／Template／Skill
  direct
  写改 source FS，配套 assertions.mjs 与 README 读取 FS
  cid，不再期待 contentCid。
- `test/pivot-search-incremental/src/testcase.ts`：首发 source
  FS，后续有意版本化
  用 publish --expect 原 direct CID；断言只有 A 且 previous=D，不重写旧 D。
- `test/publish-cas-conflict/src/scenario.ts`／`src/testcase.ts`：首发 direct
  source FS，竞态迭代 publish exact baseline；case.test.ts 同步预期命令。
- `packages/testlab/test/docker.test.ts`：独立文件发布明确 publish 或 source
  FS，
  根据原断言保持相同被消费的 CID；不改 Docker/topology。
- `apps/cli/test/local-swarm.test.ts`、`swarm-workflow*.test.ts`、`pins.test.ts`、
  `skills-cli.test.ts`、`mvp-contract.test.ts`：需要 direct 的调用改 source FS，
  普通版本发布不改 argv；App/Meta 改测新版本语义与诊断，snapshot 只测早期拒绝。
  `management.test.ts`、
  `fs-cli.test.ts`、`daemon-api.test.ts` 对解析／API 新字段定向更新。
- `bundles/bug-app/README.md`、`bundles/office-opener/README.md`、
  `bundles/swarm-explorer/README.md` 与上述 test README：用户示例迁新命令。
  `packages/devtool.package-smoke/test/smoke.test.ts`
  的 publish 禁止执行断言保持。
  `packages/open-sdk/test/open.test.ts` 的“不自动发布”断言不是 CLI 调用，
  不因关键词命中而重写。

Silvermoon 的 `--snapshot <rev>` 是 **Git 候选快照**，不是 ipab publish
snapshot，
`silvermoon/cli/src/cli.ts:331–346` 不改。当前 bridge 的
currentLocalEntry 用 get 得 `{cid,expectCid=targetCid}`，不得直接用 payload 当
版本基线。迁移资产注入到 `fs set localName --source asset.car`，替换仍带准确
expectCid，且先比较 prior.injected 的归属；不加 replace、不覆盖用户改动。
已有 Artifact 目标可以被显式 direct FS 替换，不自动删除其历史/pins。
raw event-schema block 注入仍有自己已确认的 direct owner，不伪装 Bundle。
对于需固定 CID执行且 Name 被用户改动的资产，保留现有 import 的独立用途；
正常写目标分支必须用原子的 source 写，不能 import→set 当受保护事务。

## Q17：最小验证方向与有界推进

复用现有测试，不创建本阶段用例文件或新增测试工具：

- `management.test.ts`／`cli-guards-unit.test.ts`：对象分区含 daemon／全部根与动作、
  publish 唯一版本语法、snapshot 早期拒绝／FS 迁移诊断、
  source 互斥、累计 swarm、exec opaque tail／JSON/refresh 互斥的纯解析 unit。
- `sources-unit.test.ts`／`source-bundle.test.ts`：来源五种形式、非法 manifest
  不降级、原 CID 保持、source fingerprint 变化与 stage 失败的 mock/unit。
- `swarm-fs.test.ts`／`unixfs-tree.test.ts`：raw
  CID 不包装、路径保护、精确基线、
  同 CID no-op、v2–v6 只读、writeBlock staging 的隔离 transport 验证。
- `commands-on-unixfs.test.ts`／`swarm-workflow-catalog.test.ts`：首发／迭代、
  App/Meta 默认 Artifact 与 direct FS、旧 direct previous=D 链尾、nested
  Artifact 读取、
  unrelated HEAD 412、同名冲突、previous/string 闭包与 domain 规则保留。
- `fs-cli.test.ts`／`daemon-api.test.ts`／`local-swarm.test.ts`：新真实
  薄 CLI→Daemon→Store/SQLite 的 source 与 publish 写、App/Meta CID／迁移警告、
  API kind publish 实际版本化与 snapshot 拒绝、local 无 HOME/Kubo、
  source+GC、准备失败与提交后 stale、新操作取消不误报成功。
- `content-provider.test.ts`／`pins.test.ts`／`history.test.ts`：确实受本次影响的
  source/A/路径块 staged→durable 移交及 local 旧 previous／App
  source 经 GC 仍可读，
  retain 失败不提交；只补紧耦合回归，不重复测无关常量／访问器或修复 history。
- `silvermoon/cli/test/cli.test.ts`：真实来源/原始 target 注入归属与并发基线；
  bridge mock 保留独立单元，实际本机自包含 CLI smoke 是 release-e2e。

已有部分 fs-cli/daemon-api/commands-on-unixfs suite 外层标 unit，却会使用真实
HTTP 或持久 Store；不能据该标签把新增真实 E2E 说成 unit/mock。新增／本次改动
的真实执行用例显式标 release-e2e，纯 mock 保持其标签。不全面重分类无关旧测试，
不删断言／skip／提高 timeout／降低 90% 四项门槛来通过。远端真实
Kubo/Worker 场景在现有 mvp.test.ts／Testlab 入口验证，不访问已有共享节点。

实施顺序（技术接受后仍先按 Silvermoon 完成测试两阶段）：

1. 准确 parser/help/client 请求契约与 focused unit/mock；保留有效根与动作，
   明确 snapshot 拒绝及 App/Meta 迁移，不保留 direct 类型切换发布。
2. source staging／raw binding／Artifact 计划与 local 历史保护；
   新操作复用已有取消接口与必要边界检查，不修复无关取消／retention；
   定向验证 guard、基线、失败／GC，模板／registry／skill 保留现有语义。
3. 更新仓库调用、Silvermoon、Skill 与当前文档；snapshot 只保留拒绝回归，
   输出字段按操作迁移，不全局替换 publish 字符串。
4. 真实 isolated thin CLI/API/local 持久链与适用远端场景验证；使用准确
   `.node-version`／packageManager，不装或升级依赖。根 `pnpm check` 必须通过，
   适用 E2E 单独运行并记录真实结果，不能用 check-ci 的标签过滤声称验证部署。
5. implementation Ledger 绑定实际测试改动／准确提交；每阶段真实目录 tree
   submit、评审 accept、普通 primary sync 分开 checked commits。
   deployment 单独留证，不擅自 npm 发布／生产变更。

本次窄修订验证格式／表格列数与 Silvermoon 候选合法性；不把文档检查当作源码、
根日常检查或 E2E 的新通过证据。以上列出的是后续必须运行的方向，不代表测试
已新增、E2E 已运行或 CI 已通过；技术 checkpoint 的提交／接受以事件日志及 Check 为准。

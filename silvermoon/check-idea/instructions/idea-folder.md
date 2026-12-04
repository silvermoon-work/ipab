只读取当前选中的 Idea。新版目录结构为：`.silvermoon/i/<id>/events.jsonl` 以及
`requirements`、`research-scope`、`technical-spec`、`test-scope`、`test-spec`、
`implementation`、`deployment` 七个平级文件夹，不再使用 `idea.json` 或嵌套结构。

先读取首条有界 `created` 行的 `idea`、`at`、`eventSchemaCid` 和可选
`language`，再按多版本受信任不可变 Draft 2020-12 Schema（v1 冻结旧版与 v2 新版）
逐行校验**整份日志**（含 `created` 本身）。遇到未知 CID 直接失败，不回退、不隐式
放行。Schema 字节采用 RFC 8785 JCS、无 BOM/末尾换行的 UTF-8、SHA-256 与 CIDv1
raw/base32 编码。执行 Check CID 与数据 Schema 身份相互独立。

事件不含 `id` 或 `version`。v1 允许 `created`、`submit`、`accept`、`setAlias`、
`setLanguage`、`abandon` 与 `resume`；v2 在此基础上新增
`setCheckpointAcceptance`
（`{at, mode: "consensus" | "delegated" | null, object, type}`）与
`upgradeEventSchema`（`{at, eventSchemaCid, fromEventSchemaCid, type}`）。旧 v1
Idea 如需启用按 Idea 策略调整，必须先在非废弃态显式追加合法单向 `v1 -> v2` 的
`upgradeEventSchema`，不得改写首行 `created.eventSchemaCid` 或任何既有历史字节。
`submit` 包含 `at`、`type`、`object`、`revision`、`upstream`；`accept`
在此基础上
增加 `authority=user|delegate`，且必须匹配完全相同的元组。根阶段 `upstream` 为
`null`，后续各阶段的 `upstream` 为直接前置文件夹的真实 Git tree ID；`revision`
为当前归属文件夹的真实 Git tree ID（含 Git mode 与 blob）。不要构造复合树或递归
依赖闭包。历史顺序以行序而非时间戳为准。相同元组的重复 `submit` 保持幂等，不会重
置已匹配的接受记录。文件夹改动或前置阶段失效时，检查会停在首个归属的
`submit` / `accept` / `synchronization` 步骤。不提供回滚或事件 ID。

接受策略按三级优先级求值：**Idea 级覆盖（`setCheckpointAcceptance`） > 项目配置
基线（`.silvermoon/config.yaml` 的 `checkpointAcceptance`） > 内置默认**（默认仅
`test-spec` 和 `implementation` 为 `delegated`，其余含 `deployment` 均为
`consensus`）。项目级 `checkpointAcceptance` 只允许七个推进检查点 ID，取值仅为
`consensus` 或 `delegated`（不支持 `null`）；单 Idea 的
`setCheckpointAcceptance`
可传 `null` 清除该阶段覆盖以回退继承。`consensus` 只认可 `user`，`delegated`
认可 `user` 或 `delegate`。归约按日志追加行序逐事件判定，每条 `accept` 在其发生
位置按当时生效策略固化授权资格且不追溯：先放宽后收紧不会撤销旧的合法 `delegate`
接受，先在 `consensus` 下被拒绝的 `delegate`
接受也不会在后续放宽后自动复活（须在
真实评审后追加新的
`accept`）；接受位置若无 Idea 覆盖而依赖项目配置快照基线，则随
当前检查快照中的项目配置重新求值。追加任何 `setCheckpointAcceptance`（含清除覆盖
前的继承预览）或 `upgradeEventSchema`
前，须取得用户对目标 Idea、阶段与取值的逐项
明确授权。接受来源与策略事件是记录在案的事实，不代表身份认证或推断授权。

Check **只**校验数据安全性、当前 `revision`/`upstream`、事件状态、接受策略、历史
与协议合法性、标准化以及同步状态，不判断测试、CI、报告真实性、用例完整性、受测代
码或声明的 commit/路径绑定。必需的材料文件夹须安全、可读且可度量；`Spec.md` 是主
入口提示，而非穷举模板门禁。实现阶段的提交细节应记录在支撑材料中（增删改的 TEST
CASES 以及对应提交的 commit）；在 `delegate`
接受前，Agent 须验证包含该 commit 的
本地测试或 CI 通过。部署阶段默认采用 `consensus`，须先由 Agent 自验实际部署结果
再由用户验收（`authority=user`）；仅在用户显式授权将该 Idea 的 `deployment` 调整
为 `delegated` 后，Agent 方可在真实验证部署结果并保留证据后以
`authority=delegate`
完成接受（生产变更、发布、付费、破坏性操作、Git 推送或工具安装等运维操作仍须各自
独立明确授权），不再另设独立的 `user-acceptance` 检查点。

必须保持 `created` 身份不可变，并保留相对 `primary` 的准确 UTF-8 事件前缀。事件
日志限制在 1 MiB / 4096 行以内，且每行须为以 LF 结尾的规范 JSON；整体数据保持有
界。不得截断历史、改写已有决策、自动转换旧格式记录或替换 CID。历史上的
`idea.json`/`checkCid`/`id`/`version` 日志继续按原隔离契约保持可读与可检查；导航
和写入需显式迁移。意外 I/O、取消操作和并发快照变化属于执行错误。

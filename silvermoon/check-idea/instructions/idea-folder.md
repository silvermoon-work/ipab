只读取当前选中的 Idea。新版目录结构为：`.silvermoon/i/<id>/events.jsonl` 以及
`requirements`、`research-scope`、`technical-spec`、`test-scope`、`test-spec`、
`implementation`、`deployment` 七个平级文件夹，不再使用 `idea.json` 或嵌套结构。

先读取首条有界 `created` 行的 `idea`、`at`、`eventSchemaCid` 和可选
`language`，再使用准确的离线可信自包含 Draft 2020-12 Schema 校验**整份日志**（含
`created` 本身）。遇到未知 CID 直接失败，不回退。Schema 字节采用 RFC 8785 JCS、
无 BOM/末尾换行的 UTF-8、SHA-256 与 CIDv1 raw/base32 编码。执行 Check CID 与数据
Schema 身份相互独立。

事件不含 `id` 或 `version`，仅允许 `created`、`submit`、`accept`、`setAlias`、
`setLanguage`、`abandon` 与 `resume`。`submit` 包含
`at`、`type`、`object`、`revision`、`upstream`；`accept` 在此基础上增加
`authority=user|delegate`，且必须匹配完全相同的元组。根阶段 `upstream` 为
`null`，后续各阶段的 `upstream` 为直接前置文件夹的真实 Git tree ID；`revision`
为当前归属文件夹的真实 Git tree ID（含 Git mode 与 blob）。不要构造复合树或递归
依赖闭包。历史顺序以行序而非时间戳为准。相同元组的重复 `submit` 保持幂等，不会重
置已匹配的接受记录。文件夹改动或前置阶段失效时，检查会停在首个归属的
`submit` / `accept` / `synchronization` 步骤。不提供回滚或事件 ID。

可选的严格项目配置 `checkpointAcceptance` 只允许七个推进检查点 ID，取值仅为
`consensus` 或 `delegated`。默认仅 `test-spec` 和 `implementation` 为
`delegated`，其余均为 `consensus`。`consensus` 只认可 `user`，`delegated` 认可
`user` 或 `delegate`。收紧策略会自然使旧的 `delegate` 接受失效。接受来源是记录在
案的事实，不代表身份认证或推断授权。

Check **只**校验数据安全性、当前 `revision`/`upstream`、事件状态、接受策略、历史
与协议合法性、标准化以及同步状态，不判断测试、CI、报告真实性、用例完整性、受测代
码或声明的 commit/路径绑定。必需的材料文件夹须安全、可读且可度量；`Spec.md` 是主
入口提示，而非穷举模板门禁。实现阶段的提交细节应记录在支撑材料中（增删改的 TEST
CASES 以及对应提交的 commit）；在 `delegate`
接受前，Agent 须验证包含该 commit 的
本地测试或 CI 通过。部署阶段须先由 Agent 自验实际部署结果，再由用户实际操作并明确
通过 `accept`（`authority=user`）验收，不再另设独立的 `user-acceptance` 检查点。

必须保持 `created` 身份不可变，并保留相对 `primary` 的准确 UTF-8 事件前缀。事件
日志限制在 1 MiB / 4096 行以内，且每行须为以 LF 结尾的规范 JSON；整体数据保持有
界。不得截断历史、改写已有决策、自动转换旧格式记录或替换 CID。历史上的
`idea.json`/`checkCid`/`id`/`version` 日志继续按原隔离契约保持可读与可检查；导航
和写入需显式迁移。意外 I/O、取消操作和并发快照变化属于执行错误。

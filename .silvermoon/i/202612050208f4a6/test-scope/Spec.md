# 测试范围

状态：父 Agent 已真实评审并批准当前测试范围；checkpoint 的提交／接受以事件日志及
Check 为准。未编写逐用例规格或实现。

范围绑定已接受的 [核心设计](../technical-spec/Spec.md) 与
[补充设计](../technical-spec/Supplemental.md)。只覆盖本次帮助／解析、source
直接绑定、统一 Artifact 发布及紧耦合的调用方、失败和保留变化；普通内容既有 argv、
旧 State 与 domain 行为只保留相关回归，不扩展为全仓库功能重测。
下列叶子是用例名称与简短描述，参数矩阵仍属同一用例；具体前置、步骤及预期留到
`test-spec`。

复用所列既有测试文件。纯解析／文件选取／内存 CAR 为 `unit`，外部服务、进程或
Store 端口实际被替换才为 `mock`；真实 CLI/App 子进程、HTTP、持久 Store/SQLite、
GC 与恢复必须为 `release-e2e`，即使同文件旧 suite 标为 unit/mock。
新增或修改用例按真实边界分组，不继承错误的外层标签、不全面重分类无关用例。
日常根 `pnpm check` 不代表 E2E、覆盖率或部署通过；完整门禁及四项 90% 阈值不变。

## 实现测试（自动化）

- **describe：帮助与解析边界（unit；`apps/cli/test/management.test.ts`、`fs-cli.test.ts`、`pins.test.ts`
  的独立纯解析分组）**
  - `test I01：根帮助按对象完整组织`：全部既有根入口各出现一次，含 daemon/ui；共享域不嵌入 swarm/host/runs，动作与 build/bundle、get/render 区别可发现。
  - `test I02：FS CID 与 source 恰一`：缺失、并存、空值、重复 source 及 expect/replace 冲突在执行前拒绝，合法双形式保留准确参数。
  - `test I03：snapshot 只给早期迁移错误`：Publish 中该 flag 的不同位置及与 expect 并用均在 State、Daemon 或来源访问前拒绝并指引 source
    FS；不接受新版本 opt-in／替换选项。
  - `test I04：单域累计重复 swarm 被拒绝`：覆盖 FS、Publish、Search、Template、Skill、register
    list 与域内 Swarm 动作，包含相同值和命令前后重复；保留合法 register
    set/remove 多目标。
  - `test I05：选域优先级不引入隐式 fallback`：显式 URI、flag、保存默认、未保存时 local 依次生效，保存 null、未知显式域不回退，IPAB_SWARM 不参与；仅本地来源且无需域的操作不新增限制。
  - `test I06：exec 尾部仍完全 opaque`：App 引用之后的 swarm/source/snapshot/json/help 等参数原样透传，不被新解析规则截取。

- **describe：统一 source 准备（unit/mock；`apps/cli/test/sources-unit.test.ts`、`source-bundle.test.ts`，内存 Store／注入 owner）**
  - `test I07：五类来源保留准确内容身份`：Bundle
    CID、自足单根 CAR、显式 Bundle 目录、无 manifest 项目及允许的独立文件交给同一 source
    helper，CID/CAR 不重编码，FS 不生成 Artifact。
  - `test I08：来源选取与拒绝规则不降级`：保留 Bundle 的 .bundle-ignore、项目的嵌套 .gitignore 和强制排除，不写回生成定义；非法 manifest、缺控制文件、非 Bundle/类型 CAR、URI/builtin、隐藏／链接／特殊来源明确失败。
  - `test I09：来源变化及 stage 失败不发布半成品`：捕获指纹变化、取消或导入／保留失败时停止准备，仅释放本次临时归属，不将失败宣称为已 pin／已提交。

- **describe：FS 原始绑定与基线（unit/mock 用内存 transport；持久夹具则 release-e2e；`apps/cli/test/swarm-fs.test.ts`、`unixfs-tree.test.ts`）**
  - `test I10：原始 target 不解包不包装`：raw、UnixFS
    file/dir、DAG-CBOR、Artifact 与 CIDv0 表示保持同一内容身份，FS
    set/stat/ls 输出原始 target，缺根／原生依赖不留下悬空写。
  - `test I11：直接 FS 的 CAS 与 no-op 矩阵`：裸 CID/source 共用 absent、same
    target、准确 expect 与显式 replace 规则，payload 不冒充 Artifact 基线、yes 不授覆盖；rm 保持缺失／冲突和裁剪边界。
  - `test I12：最新根元数据与旧只读投影受保护`：保护实际 typeFile/entryFile 及其首段而非整个 ipab 前缀，v2–v6 虚拟父目录保持无伪造 CID、写删失败且不迁移旧字节。

- **describe：版本发布及受影响消费者（release-e2e；`apps/cli/test/commands-on-unixfs.test.ts`、`swarm-workflow-catalog.test.ts`、`local-swarm.test.ts`）**
  - `test I13：所有 Content Bundle 统一生成 Artifact`：普通内容、App、Meta、Template、Skill 与 Artifact 输入均产生新版本；保持
    `{cid:A,contentCid:C}`／stdout
    A，App/Meta 迁移诊断仅在 stderr，无类型 direct 例外。
  - `test I14：准确旧 target 是唯一 previous`：已有 Artifact 或旧直接 Bundle
    D 只作准确链尾，一次 Name
    CAS、仅一个新 Artifact，不制造基线节点或改旧 bytes；raw 旧 target 和缺失旧业务依赖不被猜测接纳。
  - `test I15：相同 payload 也迭代且重试候选固定`：已有 Name 缺失／错误 expect 冲突，正确 expect 仍生成版本；无关 HEAD
    412 重试复用 T/A 并保留其他路径，同名漂移停止、有界耗尽非零。
  - `test I16：版本化读取与 domain direct 契约保持`：get/raw、App URI
    exec/open、register 的 App source 解包及 Template/Global
    Skill 有界读取区分 A/C，registry／Type
    Skill 保留直接目标；版本 Meta 不冒充 v7 根配置或旧 direct Meta 维护。
  - `test I17：受影响多目标与多关联不改事务边界`：register
    set/remove 的 canonical 去重、URI
    source 优先与逐域 completed/error 保持；Template
    set 仍版本化，Skill 单域多关联保持 no-op／冲突和一次 CAS。

- **describe：Daemon 写操作、失败与 GC（release-e2e；`apps/cli/test/daemon-api.test.ts`、`fs-cli.test.ts`、`local-swarm.test.ts`、`pins.test.ts`；远端 provide 故障复用
  `content-provider.test.ts` mock）**
  - `test I18：API variant 真实执行并早期拒绝无效模式`：raw/source
    FS 与 publish 的输入／返回准确对应且 swarm 必填；未知 kind、CID/source 非恰一、wrapArtifact=true、publish
    replace 和 snapshot 在选域／来源前拒绝，省略／false 的 raw 包装标识不产生版本。
  - `test I19：准备与保留故障不越过 HEAD`：新 source/Artifact 单请求持有来源到提交，授权、类型、准确旧闭包、stage/retain/confirm/provide/Receipt 失败均不继续写 HEAD，既有 durable 归属不误释放。
  - `test I20：新增操作取消不发起后续提交`：慢准备后及 CAS 尝试边界响应请求取消，不启动新尝试；已发送／已确认 CAS 按真实确认状态报告且保留候选，不取消其他请求或 daemon 周期工作。
  - `test I21：未知确认与提交后部分失败非零`：HEAD_UNCONFIRMED、已提交后 PIN_STALE 及受影响 register 批次失败／取消保留实际 candidate/completed，诊断不冒充成功 JSON、不能回滚或减少旧订阅 roots。
  - `test I22：来源与新 Artifact 的 stage 到 durable 无 GC 空窗`：并发 GC 覆盖 source、A 与本次路径块的 staged/intent/owner 移交，确认失败不撤销保护；裸 FS 不因此新建普通 payload
    pin。
  - `test I23：local previous 闭包在旧普通 pins 释放后仍可读`：新版及旧直接链尾／旧 Artifact
    payload、App
    source 的显式历史保留经换 HEAD 和 GC 仍有效；当前 C 仍由普通 pin 负责，rm/unpin 不隐式 GC 或清历史 owner。

- **describe：Silvermoon 调用迁移（mock；`silvermoon/cli/test/cli.test.ts`
  的 fake runner 分组）**
  - `test I24：资产注入用 source FS 与 raw 准确基线`：保持 prior.injected 归属、同目标幂等、旧 Artifact
    target 的准确 expect 及并发用户修改保护；正常写不走 import→set、不用 replace，冲突时固定 CID 执行的独立 import 与 raw
    schema owner 保持原职责。

## 部署测试（端到端／手工）

- **describe：实际构建结果的有界本机部署验证（release-e2e；复用
  `apps/cli/test/local-swarm.test.ts`、`daemon-api.test.ts`、`silvermoon/cli/test/cli.test.ts`）**
  - `test D01：built CLI → Daemon 的隔离 local smoke`：真实
    `node apps/cli/dist/main.js`
    在独立 state-dir、TASK_CONTENT_CONFIG/Store、HOME 与输出目录完成 source 原始绑定、App/Meta 版本发布、App
    URI 执行及 raw/payload 获取、准确旧 direct 基线迭代／冲突和 snapshot 早期拒绝，验证复用所属 Daemon 并鉴权清洁关闭；整例有界，不需要 npm 发布、全局 link/install、Docker 或外网 Kubo。
  - `test D02：built Silvermoon 离线注入与检查 smoke`：真实构建 CLI 与自包含 runtime 在独立状态完成 direct 资产注入、重复运行及受保护目标更新／冲突，runner/check 仍按准确 CID 运行；raw
    event schema 保留不变，结束仅关闭并清理本例拥有的进程／路径。

- **describe：受影响远端调用方的既有独立验证（手工／release-e2e，不作为本机命令 smoke 的依赖）**
  - `test D03：已准备远端夹具验证 direct／version 调用迁移`：复用
    `bundles/variables-worker/test/mvp.test.ts` 及 `test/`
    中 onboarding、CAS、App roundtrip、daemon assets、incremental
    search、成员权限／exclude、Pivot overlap 场景的既有断言，覆盖 source
    FS 输出与 exact
    direct→Artifact 基线及错误；仅使用明确准备的隔离 Worker/Kubo/Testlab 环境，缺必需环境或网络时记录未验证与阻塞，绝不静默 skip 或声称通过。

本稿仅界定计划，未声称以上用例、部署或远端验证已运行。
不新增本阶段逐用例文件、测试工具、实现代码或发布／生产变更。

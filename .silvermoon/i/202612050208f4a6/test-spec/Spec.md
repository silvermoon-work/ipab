# 测试规格（索引）

范围严格对应 [已接受的 27 个叶子](../test-scope/Spec.md)；
契约以 [核心设计](../technical-spec/Spec.md) 和
[补充设计](../technical-spec/Supplemental.md) 为准。

## 公共执行约束

- 使用根 `.node-version` 的 Node 26.14.0 与 `pnpm@11.28.12`，复用已安装依赖，
  不新增工具、脚本、manifest 或锁文件变更。每例的 `-t 'Ixx'`／`'Dxx'` 是后续
  实现中加入既有测试文件的用例名称前缀，不是今天已有测试通过的证据。
- CLI／Silvermoon 成员的 `test` 是实际 Vitest 转发，可传文件、`-t`、
  `--tags-filter`；各自 cwd 中使用现有
  `--root . --config ../../vitest.config.ts`。
  `test/*` 包的同名 Node 脚本不保证转发参数；D03 使用现有 Testlab runner，
  不编造 `test-e2e`、根多项目 Vitest 或从根运行成员 tests。
- unit 只用 parser、文件适配器或内存 CAR；mock 必须替换真正的服务／Store 端口。
  存在真实 HTTP、进程或持久 Store/SQLite 即显式 `release-e2e`；同文件旧外层
  unit 标签不能使新集成测试进入日常 CI。混合行为在同一 ID 下分组／矩阵。
- 真实夹具每例独占 state-dir、Store/TASK_CONTENT_CONFIG、HOME、输出与进程。
  runtime 及报告放所属 package 的已忽略 `.test-work/`，不得使用全局默认状态、
  既有用户 daemon、真实用户 Skill 安装或生产 Swarm。先等待本例在途任务，
  再关闭所属服务／Store/State，最后只清本例创建路径。
- 竞态用可等待的 Promise
  barrier／明确调用阶段，而非 sleep 或“spy 被调用即安全”。
  失败 mock 写明注入 owner 与阶段；真实 GC／历史持久性由 I22/I23 验证实际块、
  owner 和重开读取。未确认 CAS 不能推断没有写入，也不新增取消端点／journal。
- 定向命令只证明所选用例；后续实施先执行各例 selectors，再根 `pnpm check`
  （日常 unit/mock 与静态门禁）。适用完整发布验证仍是已有 `pnpm check-release`
  与四项 90% 覆盖率门槛；本次不执行、不以定向测试冒充整套或远端证据。
- D01/D02 是实际构建 CLI 的隔离部署 smoke，D03 独立依赖已准备的远端夹具。
  没有当前构建／环境／真实执行证据时，部署明确未验证或 blocked，不 silent skip。

## 实现测试（自动化）

### 帮助与解析边界

- [I01：根帮助按对象完整组织](cases/I01.md)
- [I02：FS CID 与 source 恰一](cases/I02.md)
- [I03：snapshot 只给早期迁移错误](cases/I03.md)
- [I04：单域累计重复 swarm 被拒绝](cases/I04.md)
- [I05：选域优先级不引入隐式 fallback](cases/I05.md)
- [I06：exec 尾部仍完全 opaque](cases/I06.md)

### 统一 source 准备

- [I07：五类来源保留准确内容身份](cases/I07.md)
- [I08：来源选取与拒绝规则不降级](cases/I08.md)
- [I09：来源变化及 stage 失败不发布半成品](cases/I09.md)

### FS 原始绑定与基线

- [I10：原始 target 不解包不包装](cases/I10.md)
- [I11：直接 FS 的 CAS 与 no-op 矩阵](cases/I11.md)
- [I12：最新根元数据与旧只读投影受保护](cases/I12.md)

### 版本发布及受影响消费者

- [I13：所有 Content Bundle 统一生成 Artifact](cases/I13.md)
- [I14：准确旧 target 是唯一 previous](cases/I14.md)
- [I15：相同 payload 也迭代且重试候选固定](cases/I15.md)
- [I16：版本化读取与 domain direct 契约保持](cases/I16.md)
- [I17：受影响多目标与多关联不改事务边界](cases/I17.md)

### Daemon 写操作、失败与 GC

- [I18：API variant 真实执行并早期拒绝无效模式](cases/I18.md)
- [I19：准备与保留故障不越过 HEAD](cases/I19.md)
- [I20：新增操作取消不发起后续提交](cases/I20.md)
- [I21：未知确认与提交后部分失败非零](cases/I21.md)
- [I22：来源与新 Artifact 的 stage 到 durable 无 GC 空窗](cases/I22.md)
- [I23：local previous 闭包在旧普通 pins 释放后仍可读](cases/I23.md)

### Silvermoon 调用迁移

- [I24：资产注入用 source FS 与 raw 准确基线](cases/I24.md)

## 部署测试（端到端／手工）

- [D01：built CLI → Daemon 的隔离 local smoke](cases/D01.md)
- [D02：built Silvermoon 离线注入与检查 smoke](cases/D02.md)
- [D03：已准备远端夹具验证 direct／version 调用迁移](cases/D03.md)

# 测试规格：IPAB System Console

承接 [测试范围](../test-scope/Spec.md)，26 个叶子用例逐一对应 26 个文件。
依据 [核心设计](../technical-spec/Spec.md) 和
[补充设计](../technical-spec/Supplemental.md)；表中 R1–R7 对应
[需求验收标准](../requirements/Spec.md) 的编号。
**本阶段是测试设计与可执行性评审，不是这些未来功能已通过测试的报告。**

## 公共测试环境与前置条件

- implementation 前需统筹确认 M3-d 管线已合入，再 rebase，核对实际 SDK／
  builtins 接口与设计。符号名是领域契约，不要求不存在的命令今天可执行。
- 每例记录受测 SHA、构建 CAR root、Node／pnpm、OS、分类、命令和退出码；
  自动化失败应中止相应用例，不能跳过断言或记录为成功。
- 使用项目固定开发 Node、packageManager 和既有工具；不升级／安装隐式依赖。
  CLI／SDK 调用遵循实现后实际公开类型，不用 raw SQL 或任意代理替代受测接口。
- unit：纯逻辑、组件或内存数据；mock：真实替换所有外部服务／持久端口；
  release-e2e：真实 build、CLI／App 进程、HTTP、SQLite、Store 或包安装。
  不以 spy 包裹真实实现就标 mock。
- 集成例使用唯一临时 HOME／state／Store、回环随机端口及本例生成身份，
  不连接开发者 Daemon，不使用现有真实 token，不写远端 Swarm。
  平台无法隔离时标 blocked 并报告，不退回共享目录。
- 普通控制台身份 C 为实际随包 root，伪装 X、旧版 O 均由 fixture 生成，
  绝不手工伪造多哈希。敏感字符串仅使用随机测试哨兵。
- 每例 finally 取消请求、关闭它创建的服务并等待确切子进程退出；
  必要时只按已记录 PID 终止本例进程。只移除已解析、本例创建的临时路径，
  不清共享缓存、不 GC、不递归删除宽泛目录。
- 时间测试使用注入时钟／fake timers；进程测试等待协议事件且设硬上限，
  不靠固定 sleep 或放宽全局 timeout 掩盖失败。
- 证据只保留脱敏摘要、CID、退出码、断言与相对路径；不能记录真实 bearer、
  原始环境或敏感日志。实现台账记录用例→测试文件／命令→commit→结果。

## 实现测试（自动化）

| 用例                                                      | 分类                   | 需求／问题            |
| --------------------------------------------------------- | ---------------------- | --------------------- |
| [TC-01 精确身份与 grant 生命周期](./cases/TC-01.md)       | mock                   | R7 / Q02              |
| [TC-02 严格领域契约与限额](./cases/TC-02.md)              | mock                   | R2、R7 / Q02、Q11     |
| [TC-03 活跃／历史组合快照](./cases/TC-03.md)              | unit                   | R2 / Q04              |
| [TC-04 SDK 元数据与结果证据](./cases/TC-04.md)            | mock                   | R2 / Q05              |
| [TC-05 关闭确认竞态](./cases/TC-05.md)                    | mock                   | R3、R7 / Q06          |
| [TC-06 关闭结果真实性](./cases/TC-06.md)                  | mock                   | R3 / Q06              |
| [TC-07 连接分层与观测过期](./cases/TC-07.md)              | mock                   | R4 / Q07              |
| [TC-08 空间去重与不完整统计](./cases/TC-08.md)            | mock                   | R5 / Q08              |
| [TC-09 冲突投影与业务语义](./cases/TC-09.md)              | mock                   | R6 / Q09              |
| [TC-10 日志脱敏与安全分页](./cases/TC-10.md)              | unit／mock，按子例标注 | R7 / Q11              |
| [TC-11 Web／MCP 共享领域与视图生命周期](./cases/TC-11.md) | mock                   | R1、R3、R7 / Q03、Q11 |
| [TC-12 无业务输入的只读启动](./cases/TC-12.md)            | mock                   | R1 / Q03、Q12         |
| [TC-13 安装后离线启动](./cases/TC-13.md)                  | release-e2e            | R1 / Q01              |
| [TC-14 原生 MCP Apps 与 Web 双入口](./cases/TC-14.md)     | release-e2e            | R1 / Q03              |
| [TC-15 活跃运行及 SDK 观测端到端](./cases/TC-15.md)       | release-e2e            | R2 / Q04、Q05         |
| [TC-16 真实关闭与失败保全](./cases/TC-16.md)              | release-e2e            | R3 / Q06              |
| [TC-17 真实 Retention 只读统计](./cases/TC-17.md)         | release-e2e            | R5 / Q08              |
| [TC-18 跨进程诊断 journal](./cases/TC-18.md)              | release-e2e            | R6 / Q09              |
| [TC-19 保留名称、损坏与升级](./cases/TC-19.md)            | release-e2e            | R1、R7 / Q01、Q02     |
| [TC-20 回环与凭据边界](./cases/TC-20.md)                  | release-e2e            | R7 / Q02、Q11         |
| [TC-21 断连与重启恢复](./cases/TC-21.md)                  | release-e2e            | R2、R3 / Q04、Q06     |
| [TC-22 仓库及交付门禁](./cases/TC-22.md)                  | release-e2e／验证命令  | R1–R7 / Q10、Q12      |

## 部署测试（端到端／手工）

| 用例                                              | 执行人           | 需求／问题          |
| ------------------------------------------------- | ---------------- | ------------------- |
| [TC-23 双入口只读总览](./cases/TC-23.md)          | 用户，Agent 协助 | R1、R2、R4–R6 / Q10 |
| [TC-24 用户显式结束工作台](./cases/TC-24.md)      | 用户             | R3 / Q06、Q10       |
| [TC-25 离线／故障与免 App 兜底](./cases/TC-25.md) | 用户，Agent 协助 | R4、R7 / Q10        |
| [TC-26 最终 deployment 共识](./cases/TC-26.md)    | 用户             | R1–R7 / Q10         |

## 委托测试设计评审

- 26/26 范围叶子均有独立文件及前置条件、步骤、可判定预期、清理／证据要求。
- R1–R7、Q01–Q12 均有覆盖；保存失败、退出未知、过期确认、journal 失败、
  重启、缺块、远端同名与凭据跨页均有反例，而非只测常量或普通成功。
- unit／mock 不越过真实网络／存储／进程边界；真实集成与用户验收独立。
- UI 销毁、只读查询和统计必须无业务写副作用；测试自身操作使用隔离 fixture。
- 实现验收须实际运行并记录结果；最终 deployment 仍需用户明确接受。

评审接受只表示设计覆盖完整且可执行，不表示未实现功能通过。
完成本阶段同步后暂停，等待统筹确认 Built-in App 管线及 implementation 放行。

# 补充设计：IPAB System Console

对应 [调研范围](../research-scope/Spec.md) Q11、Q12；
用户关注问题的设计见 [核心设计](./Spec.md)。

## Q11：日志、数据限额与脱敏

### 已有事实

[logs.ts](../../../../apps/cli/src/logs.ts) 的 logFiles 返回文件路径而非内容，
ExecutionLogs 只在显式启用日志时写 stdout／stderr。
日志不是可信元数据源，不能从 stdout Descriptor 或任意文本推导 Finish／发布。
[history.ts](../../../../apps/cli/src/history.ts) 使用 endedAt＋id 游标分页，
保持原 CLI API 行为；新增控制台 DTO 不应破坏它。

### 类型化查询

```ts
type Observation<T> = {
  value: T | null;
  source: string;
  observedAt: string | null;
  sampledAt: string;
  completeness: "complete" | "partial" | "unknown";
  stale: boolean;
  error: { code: string; message: string } | null;
};
```

严格区别值为 0、空集合、null、错误。来源缺失是 unknown，禁用日志为 disabled，
有记录但文件缺失为 missing，读取失败为 error，限额截断为 truncated。
每域自己的 observedAt，不能把整页刚刷新时间当作每条证据刚产生时间。

查询 union 按 `kind` 判别：

| kind        | 参数                                | 返回                                          |
| ----------- | ----------------------------------- | --------------------------------------------- |
| overview    | 无                                  | 各域计数、时间、coverage，不含未授权细节      |
| runs        | scope=active/history，limit，cursor | 运行投影、nextCursor                          |
| session     | sessionId                           | 无副作用 Session 快照、关闭能力及 observation |
| connections | limit，cursor                       | local／Hub／legacy 各层观测                   |
| storage     | ownerCursor，limit                  | 总体口径、owner 页、completeness              |
| diagnostics | limit，cursor                       | 白名单 journal 事件及 coverageStart           |
| log         | runId，stream，cursor，limitBytes   | 脱敏文本、状态、nextCursor、truncated         |

limit 默认 25、范围 1..100；history 使用稳定 endedAt/id，journal 使用
observedAt/id。opaque cursor 必须校验 scope／generation，禁止传 SQL。
单响应至多 1 MiB、日志单页至多 16 KiB、摘要至多 2 KiB；
达到限制返回明确 truncated＋后续游标，不静默丢弃末尾。
活跃数据游标跨 generation 失效需重取，不伪装稳定数据库快照。

### 脱敏与资源限制

- metadata 默认不返回原始 argv、环境变量、绝对 state 路径、mcpUrl 或配置凭据；
  参数只展示安全摘要，任何原始日志仍被视为潜在敏感数据。
- 宿主集中遮盖已知凭据值、Bearer 模式及敏感键；UI 同样不将错误对象直接 stringify。
  不承诺通用算法能识别任意业务秘密，因此日志仅按需读取且有风险提示。
- UTF-8 流式解码，分页跨界保留足够上下文，先脱敏后截断；
  超长行／无法安全判定的敏感键值整段省略并标记，不能让跨页 token 泄露。
- 日志身份由 runId 查权威位置，不接受文件路径；保持现有非链接文件检查，
  新读取使用安全打开并核对文件身份，拒绝 symlink／junction 和替换竞争。
- 诊断 path、标题及 App 文本均按文本渲染，不 innerHTML；
  不把 App 返回的未知 URL 当可导航 Web 入口，URL 必须合法回环且无凭据。
- UI 活跃时最多每 3 秒轮询，隐藏视图暂停；手动刷新显示运行／失败状态，
  请求取消沿 Web／MCP、IPC 到数据源，单 caller 最多 4 个观测任务。
- ticket 至多每 caller 16 个，60 秒清理；重复 commit 不会重复操作，
  通过 operationId 查询结果，close 等待最多 30 秒后 uncertain，不假装 completed。

## Q12：包边界、文件布局与兼容

### 计划布局

- `bundles/system-console/src/`：App 入口、领域 schemas／ConsolePort、MCP 定义、
  Web handler、共享视图与样式；build 输出 CAR 和资源。
- `apps/cli/src/system-console.ts`：宿主 grant、DTO 投影、查询和关闭门面。
  Session 状态／进程控制仍在 Registry／runner，Store 统计仍在 Store。
- `apps/cli/src/context.ts`／`ipc.ts`：窄客户端／宿主操作，
  通用 IPC 不导入 Bundle 前端代码。
- `packages/ipfs-store`：只读 retention observation；不暴露 SQLite 句柄给 App。
- SDK Session 可选元数据报告与 host adapter，旧 App 不要求重新编译。
- Hub journal helper 归 CLI 宿主，HubClient 以可注入回调报告观测；
  State 保持当前记录权威，journal 不是第二套连接注册表。

Bundle 只依赖公开 SDK、bundle 数据契约及自身结构化 ConsolePort，
不 runtime import CLI 源码／私有 DaemonClient。共享宿主类型可用结构化接口匹配，
两端各有运行时 schema 检验，不将安全决策放在可被 App 修改的类型声明。

CLI build 依赖 Console App build 的 CAR，但 Console build 不依赖 CLI build；
使用公开 bundle-builder 和 App Schema 定义生成，不引入 CLI devtools
循环。沿用 M3-d 的资源声明及 Turbo 输入，加入 CAR 完整性／包内容验证。
源码和配置进入 workspace／typecheck／lint／coverage，生成目录保持忽略。
新成员脚本使用无冒号同名 Node 入口，最低 Node 22.20.0，catalog／workspace
依赖遵守仓库约定；不趁机升级依赖或更改消费者最低环境。

### 兼容约束

- 新 RunRecord／SDK 观测字段可选；旧记录 unknown，不批量改写历史。
- CLI 原 runs/list/show 字段不删改，控制台使用新投影；
  新观测函数默认不触发下游工具发现或改变 detached 状态。
- SDK 报告是可选端口；旧 App 不具备 dirty、checkpoint 报告时明确 unknown。
  原输出 Space、旧 startOpenApp、模板／Skill seed 均保持语义。
- 进程关闭收紧是紧密相关的正确性修复，现有参数兼容但失败不能继续返回假成功；
  增补专门回归测试，不用改变 UI 文案掩盖原语义缺口。
- 读取 journal／statistics 失败以域错误呈现，不阻塞其他独立域，
  也不把整页显示成成功空集合；诊断持久化失败不会触发重复业务写入。

### 验证与实施停点

先运行变更成员最小测试，再 typecheck／lint／format-check；
交付时 root check、所涉成员 test-coverage 四项全局 90%、
CLI build／lint-package 以及标准包安装 smoke。
真实 HTTP、CAR、进程、State／Retention 持久化属于 release-e2e，
仅 unit/mock 进入日常 CI，Docker 场景不因本工作项自动启动。
安装和测试使用独立临时 state／Store／HOME，等待自己创建的进程退出后清理，
不读写开发者现有身份，不执行 GC 或删除共享目录。

本次只交付 specifications。test-spec 接受同步后停止；
主会话确认 M3-d 管线合入 main 后再 rebase，执行契约核对并进入实现。
最终 deployment 的真实用户验收不能由根 check、Agent 自测或委托评审替代。

## 补充设计评审

已核对日志 API 实际只返回路径，未把文件路径当作浏览器日志读取能力；
限制覆盖分页、跨页敏感值、响应容量、统计超时和关闭结果不确定。
包依赖方向明确为 CLI → CAR、Bundle → SDK，未引入反向 CLI 编译依赖。
测试分类、原 seed 行为和 deployment 用户权限保持不变。

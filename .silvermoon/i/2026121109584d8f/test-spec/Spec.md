# 测试规格（索引）：IPAB CLI 命令体系重整与 OS 心智模型统一规划

> Idea ID：`2026121109584d8f`（`cli-command-redesign`）  
> 范围严格对应 [测试范围](../test-scope/Spec.md)
> 中的全部 46 条用例（`I01`–`I41`、`D01`–`D05`）；契约以
> [核心设计](../technical-spec/Spec.md) 与
> [补充设计](../technical-spec/Supplemental.md) 为准。

## 公共执行约束

- **运行时与工具链**：使用根 `.node-version` 指定的 Node 与 `packageManager`
  指定的
  `pnpm`，在对应包目录运行 Vitest（`--root . --config ../../vitest.config.ts`），提交前运行根
  `pnpm check`。
- **隔离夹具**：凡涉及真实 Daemon、HTTP、SQLite、IPFS
  Store、本地 Hub 或子进程的用例，每例独占
  `--state-dir`、工作目录与输出目录（放在对应包已忽略的 `.test-work/`
  下），不得触碰用户默认状态目录或生产 Swarm；用例结束须等待在途任务并关闭 Daemon/Hub 后再清理。
- **验证层级**：
  - `unit`：纯解析器、帮助生成、URI 校验或内存/Mock 边界，不启动真实进程/HTTP/持久化 Store。
  - `integration`：真实 Daemon / Store / SQLite / 本地 Hub / 子进程集成验证。
  - `deploy-e2e`：基于真实构建产物（`ipab` CLI 成品）的独立 `--state-dir`
    端到端验收。
  - `deploy-manual`：基于真实构建产物的帮助树与内置 Skill 人工核验。

## 实现测试（自动化，共 41 条）

### 1. CLI 命令树、全局选项解析与路径消歧

| 用例                                                          | 所属分组                                 | 验证层级 |
| :------------------------------------------------------------ | :--------------------------------------- | :------- |
| [I01：顶层与分组帮助完备性](./cases/I01.md)                   | 15 顶层入口与帮助一致性（SSOT）          | `unit`   |
| [I02：零历史债旧命令与死参数拒绝](./cases/I02.md)             | 15 顶层入口与帮助一致性（SSOT）          | `unit`   |
| [I03：全局选项前置、后置与混合解析](./cases/I03.md)           | 全局选项前后置与作用域校验               | `unit`   |
| [I04：`--swarm` 数量边界与禁域命令拦截](./cases/I04.md)       | 全局选项前后置与作用域校验               | `unit`   |
| [I05：`--json` 禁令与 URI authority 冲突拦截](./cases/I05.md) | 全局选项前后置与作用域校验               | `unit`   |
| [I06：`exec` 首位置参数截断透传](./cases/I06.md)              | `exec` 参数透传与 `open`/`exec` 路径消歧 | `unit`   |
| [I07：前导 `/` 本地路径与 Swarm 路径消歧](./cases/I07.md)     | `exec` 参数透传与 `open`/`exec` 路径消歧 | `unit`   |
| [I08：刷新开关、浏览器开关与流契约](./cases/I08.md)           | 共享开关与退出码契约                     | `unit`   |

### 2. 共享文件系统（`ipab fs`）

| 用例                                                        | 所属分组                              | 验证层级      |
| :---------------------------------------------------------- | :------------------------------------ | :------------ |
| [I09：导出普通 UnixFS 目录与单文件](./cases/I09.md)         | `fs get` 通用导出                     | `integration` |
| [I10：Artifact 默认解包与 `--raw` 原始导出](./cases/I10.md) | `fs get` 通用导出                     | `integration` |
| [I11：导出目标冲突与符号链接安全保护](./cases/I11.md)       | `fs get` 通用导出                     | `integration` |
| [I12：Hub Swarm 与 `builtin://` 目标导出](./cases/I12.md)   | `fs get` 通用导出                     | `integration` |
| [I13：`fs cat --bytes` 字节上限与独立校验](./cases/I13.md)  | `fs cat`、`fs search` 与 `fs publish` | `integration` |
| [I14：`fs search` 过滤参数与作用域互斥](./cases/I14.md)     | `fs cat`、`fs search` 与 `fs publish` | `integration` |
| [I15：`fs publish` 版本链与 CAS 保护](./cases/I15.md)       | `fs cat`、`fs search` 与 `fs publish` | `integration` |

### 3. 运行态会话统一模型（`ipab session`）

| 用例                                                          | 所属分组                                               | 验证层级      |
| :------------------------------------------------------------ | :----------------------------------------------------- | :------------ |
| [I16：默认列表与 `--all` 归档合并去重](./cases/I16.md)        | `session list` 合并视图与 `SessionStatus v2` 过滤      | `integration` |
| [I17：8 状态枚举过滤、应用过滤与游标分页](./cases/I17.md)     | `session list` 合并视图与 `SessionStatus v2` 过滤      | `integration` |
| [I18：`session show` 活跃态与终态双视图](./cases/I18.md)      | `session show`、`view`、`call` 与 `close` 生命周期操作 | `integration` |
| [I19：`session view` 重连与浏览器开关](./cases/I19.md)        | `session show`、`view`、`call` 与 `close` 生命周期操作 | `integration` |
| [I20：`session call` 领域工具调用与错误映射](./cases/I20.md)  | `session show`、`view`、`call` 与 `close` 生命周期操作 | `integration` |
| [I21：`session close` 优雅关闭与保存发布选项](./cases/I21.md) | `session show`、`view`、`call` 与 `close` 生命周期操作 | `integration` |
| [I22：`session kill` 跨平台进程树强杀与归因](./cases/I22.md)  | `session kill` 强杀与 `session rm` 清理                | `integration` |
| [I23：`session rm` 安全保护与输出挂载清理](./cases/I23.md)    | `session kill` 强杀与 `session rm` 清理                | `integration` |

### 4. 共享域统一管理（`ipab swarm`）

| 用例                                                                | 所属分组                     | 验证层级      |
| :------------------------------------------------------------------ | :--------------------------- | :------------ |
| [I24：`swarm member list/set/rm` 合并与本地限制](./cases/I24.md)    | 成员、入群请求与权威公钥管理 | `integration` |
| [I25：`swarm request list/approve/reject` 审批拆分](./cases/I25.md) | 成员、入群请求与权威公钥管理 | `integration` |
| [I26：`swarm authority update` 位置参数与状态刷新](./cases/I26.md)  | 成员、入群请求与权威公钥管理 | `integration` |
| [I27：`--url`/`--owner` 直连与 `--swarm` 互斥校验](./cases/I27.md)  | 目标定位、状态摘要与显式同步 | `unit`        |
| [I28：`swarm status` Meta 摘要与 `swarm sync` 同步](./cases/I28.md) | 目标定位、状态摘要与显式同步 | `integration` |

### 5. `builtin://` URI 与内置 UI 清理

| 用例                                                               | 所属分组                          | 验证层级      |
| :----------------------------------------------------------------- | :-------------------------------- | :------------ |
| [I29：`builtin://` App 与 Schema URI 解析](./cases/I29.md)         | `builtin://` 统一解析与旧前缀拒绝 | `unit`        |
| [I30：废弃 `builtin:` 旧前缀拒绝](./cases/I30.md)                  | `builtin://` 统一解析与旧前缀拒绝 | `unit`        |
| [I31：移除 `daemon ui` 与 `hub ui` 入口及静态路由](./cases/I31.md) | 取消 `daemon ui` 与 `hub ui`      | `integration` |

### 6. 移除 `pin`/`unpin` 与 `store gc` 安全不变量

| 用例                                                                          | 所属分组                      | 验证层级      |
| :---------------------------------------------------------------------------- | :---------------------------- | :------------ |
| [I32：CLI、Daemon API 与 MCP 彻底移除 `pin`/`unpin`](./cases/I32.md)          | 全链路去 `pin` 清理与存量兼容 | `integration` |
| [I33：存量 SQLite `content_pins` 与历史 `pin:` hold 兼容清理](./cases/I33.md) | 全链路去 `pin` 清理与存量兼容 | `integration` |
| [I34：无 `pin` 场景下 `store gc` 有效数据零误删](./cases/I34.md)              | GC Roots 保留不变量           | `integration` |

### 7. 类型绑定、模板、Skill、打包、资料与 Daemon 控制

| 用例                                                                       | 所属分组                                            | 验证层级      |
| :------------------------------------------------------------------------- | :-------------------------------------------------- | :------------ |
| [I35：`binding list/resolve/set/rm` 契约](./cases/I35.md)                  | `binding`、`template`、`skill` 与 `bundle assemble` | `integration` |
| [I36：`template` 与 `bundle assemble` 单数收编](./cases/I36.md)            | `binding`、`template`、`skill` 与 `bundle assemble` | `integration` |
| [I37：`skill rm` 参数规整与 `skill sync --replace`](./cases/I37.md)        | `binding`、`template`、`skill` 与 `bundle assemble` | `integration` |
| [I38：`ipab [--swarm S] profile` 双作用域路由](./cases/I38.md)             | `profile` 归一与 `daemon` 生命周期                  | `integration` |
| [I39：`daemon start/stop/restart/run/status` 生命周期控制](./cases/I39.md) | `profile` 归一与 `daemon` 生命周期                  | `integration` |

### 8. Daemon MCP 对齐与文档／内置 Skill 一致性

| 用例                                                                    | 所属分组                          | 验证层级      |
| :---------------------------------------------------------------------- | :-------------------------------- | :------------ |
| [I40：MCP `session_*` 与 `builtin://` 工具契约](./cases/I40.md)         | `daemon-mcp.ts` 工具集对齐        | `integration` |
| [I41：内置 `skill.ipab.car` 种子校验与文档无旧入口残留](./cases/I41.md) | 文档、帮助与内置 Skill 资产一致性 | `unit`        |

## 部署测试（端到端／手工，共 5 条）

| 用例                                                            | 所属分组                  | 验证层级        |
| :-------------------------------------------------------------- | :------------------------ | :-------------- |
| [D01：`daemon` 全生命周期启停与状态探测](./cases/D01.md)        | 守护进程生命周期          | `deploy-e2e`    |
| [D02：`fs` 完整读写、发布、导出与搜索闭环](./cases/D02.md)      | 共享文件系统闭环          | `deploy-e2e`    |
| [D03：`session` 启动、查看、强杀与清理闭环](./cases/D03.md)     | 运行态会话闭环            | `deploy-e2e`    |
| [D04：`builtin://console` 启动与旧 UI 退场核验](./cases/D04.md) | 内置系统控制台            | `deploy-e2e`    |
| [D05：成品帮助树与内置 `ipab` Skill 人工核验](./cases/D05.md)   | 帮助文本与内置 Skill 核验 | `deploy-manual` |

# 测试范围：IPAB CLI 命令体系重整与 OS 心智模型统一规划

> Idea ID：`2026121109584d8f`（`cli-command-redesign`）  
> 依据规格：`requirements/Spec.md`、`technical-spec/Spec.md`、`technical-spec/Supplemental.md`

## 实现测试（自动化）

- **CLI 命令树、全局选项解析与路径消歧**
  - **15 顶层入口与帮助一致性（SSOT）**
    - `I01`
      顶层与分组帮助完备性：验证根帮助及各 2/3 级命令组帮助仅暴露 15 个规范顶层入口，且裸
      `ipab daemon` 仅输出帮助不启动守护进程。
    - `I02`
      零历史债旧命令与死参数拒绝：验证已移除的旧顶层命令（`get`/`search`/`publish`/`build`/`pin`/`unpin`/`history`/`register`/`templates`/`skills`/`hub`/`init`/`setup`）、旧
      `swarm`
      子命令及旧选项（`--force`/`--local`/`--hub-url`/`--override-existing`
      等）均以退出码 2 拒绝。
  - **全局选项前后置与作用域校验**
    - `I03` 全局选项前置、后置与混合解析：验证
      `--swarm`、`--json`、`--state-dir`、`--store-gateway`
      在子命令前或后传入等价生效，且重复单值选项报退出码 2。
    - `I04` `--swarm` 数量边界与禁域命令拦截：验证无域命令拒绝
      `--swarm`、单域命令拒绝重复
      `--swarm`，以及多域写命令（`binding set/rm`）支持前后置混合多 `--swarm`。
    - `I05` `--json` 禁令与 URI authority 冲突拦截：验证
      `mcp`、`daemon run`、`fs cat` 拒绝 `--json`，且 `ipab://` authority 与
      `--swarm` 指向不同 Swarm 时报退出码 2。
  - **`exec` 参数透传与 `open`/`exec` 路径消歧**
    - `I06` `exec` 首位置参数截断透传：验证 `exec` 在 `APP`
      之前消费全局与自身选项，遇到 `APP`
      后立即停止解析并将后续全部参数原样透传给目标 App。
    - `I07` 前导 `/` 本地路径与 Swarm 路径消歧：验证 `open`/`exec` 遇到前导 `/`
      路径时优先按本地路径解析，本地不存在且未传 `--swarm` 时报错，仅在显式传
      `--swarm` 时回退为该 Swarm 路径。
  - **共享开关与退出码契约**
    - `I08` 刷新开关、浏览器开关与流契约：验证 `--refresh`/`--no-refresh` 与
      `--open`/`--no-open`
      互斥校验，以及主结果走 stdout、诊断/错误走 stderr 和退出码（0/1/2/3）映射。

- **共享文件系统（`ipab fs`）**
  - **`fs get` 通用导出**
    - `I09` 导出普通 UnixFS 目录与单文件：验证 `fs get` 支持 `runs/.../output`
      等普通 UnixFS 目录与单文件导出，覆盖默认临时目录、`-o` 指定路径与 `--json`
      输出契约。
    - `I10` Artifact 默认解包与 `--raw` 原始导出：验证 `fs get`
      导出 Artifact 节点时默认解包 `payload`，传入 `--raw` 时直接导出原始节点。
    - `I11` 导出目标冲突与符号链接安全保护：验证 `-o`
      指向非空目录、已存在文件或穿越符号链接路径时拒绝覆写并报错。
    - `I12` Hub Swarm 与 `builtin://` 目标导出：验证 `fs get` 支持从已登记 Hub
      Swarm 路径及 `builtin://<name>` 导出内容。
  - **`fs cat`、`fs search` 与 `fs publish`**
    - `I13` `fs cat --bytes` 字节上限与独立校验：验证 `fs cat` 通过 `--bytes`
      控制大文件读取上限而不受 `history.limit` 误限，且非法数值报退出码 2。
    - `I14` `fs search` 过滤参数与作用域互斥：验证 `fs search` 的
      `--all`/`--current`/`--swarm` 互斥、`--kind`/`--schema`（含
      `builtin://schema/*`）及分页参数校验。
    - `I15` `fs publish` 版本链与 CAS 保护：验证 `fs publish` 在 `fs`
      命名空间下执行 `formalName` 校验、Artifact 版本链包装与 `--expect`
      乐观锁冲突（退出码 3）。

- **运行态会话统一模型（`ipab session`）**
  - **`session list` 合并视图与 `SessionStatus v2` 过滤**
    - `I16` 默认列表与 `--all` 归档合并去重：验证 `session list` 默认排除
      `finished` 且不扫归档表，传入 `--all` 时合并 `runs` 归档记录、按 `runId`
      去重并将旧状态映射至 `SessionStatus v2`。
    - `I17` 8 状态枚举过滤、应用过滤与游标分页：验证 `--status`
      严格校验 8 状态枚举、`--app`（含 `builtin://`）、`--since`/`--until`
      时间窗与 `--limit`/`--before` 游标分页。
  - **`session show`、`view`、`call` 与 `close` 生命周期操作**
    - `I18` `session show` 活跃态与终态双视图：验证 `session show` 按
      `sessionId` 或归档 `runId` 分别展示活跃会话（views/tools
      schema）与终态会话（退出码/耗时/输出挂载）详情。
    - `I19` `session view` 重连与浏览器开关：验证 `session view` 支持
      `--view-uri` 与 `--open`/`--no-open`（默认打开，`--no-open` 仅输出 URL）。
    - `I20` `session call` 领域工具调用与错误映射：验证 `--args`/`--args-file`
      互斥与 JSON Object 校验，以及工具返回 `isError: true` 时以退出码 1 退出。
    - `I21` `session close` 优雅关闭与保存发布选项：验证
      `--save`/`--discard`/`--publish`
      互斥、隐式保存语义与优雅关闭后的状态流转。
  - **`session kill` 强杀与 `session rm` 清理**
    - `I22` `session kill` 跨平台进程树强杀与归因：验证 `session kill`
      立即强杀无响应/卡死会话进程树、释放运行态锁、不保存输出并将终态精确归因为
      `interrupted`（对已终态会话幂等返回）。
    - `I23` `session rm` 安全保护与输出挂载清理：验证 `session rm`
      拒绝删除活跃或进程存活的 `disconnected` 会话，支持按 ID 或过滤条件清理并在
      `--delete-output --yes` 时删除 `local` Swarm 输出挂载。

- **共享域统一管理（`ipab swarm`）**
  - **成员、入群请求与权威公钥管理**
    - `I24` `swarm member list/set/rm` 合并与本地限制：验证 `swarm member list`
      统一输出 Hub 与 `local` Swarm 成员，以及 `member set`/`rm` 在 Hub 生效而在
      `local` Swarm 明确报错。
    - `I25` `swarm request list/approve/reject`
      审批拆分：验证请求列表查询、`approve` 支持 `--permissions` 授权、`reject`
      拒绝 `--permissions` 并正确驳回请求。
    - `I26` `swarm authority update`
      位置参数与状态刷新：验证接收一个或多个公钥位置参数（含 `--`
      前缀 Base64URL 公钥）更新 Hub 权威公钥并刷新本地 `hub-swarms.json`。
  - **目标定位、状态摘要与显式同步**
    - `I27` `--url`/`--owner` 直连与 `--swarm` 互斥校验：验证 Hub 管理命令支持
      `--url` + `--owner` 直连或经
      `--swarm`/默认 Swarm 定位，缺一或混用均报退出码 2。
    - `I28` `swarm status` Meta 摘要与 `swarm sync` 同步：验证 `swarm status`
      输出 `.ipab/meta` 摘要，以及 `swarm sync` 在 Hub 拉取校验最新 HEAD 并在
      `local` Swarm 幂等返回。

- **`builtin://` URI 与内置 UI 清理**
  - **`builtin://` 统一解析与旧前缀拒绝**
    - `I29` `builtin://` App 与 Schema URI 解析：验证
      `builtin://console`、`builtin://swarm-explorer`、`builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`
      在全链路正确解析。
    - `I30` 废弃 `builtin:` 旧前缀拒绝：验证
      `builtin:app.system-console`、`builtin:node-app.v1`
      等旧格式被解析器以退出码 2 拒绝。
  - **取消 `daemon ui` 与 `hub ui`**
    - `I31` 移除 `daemon ui` 与 `hub ui` 入口及静态路由：验证 CLI 拒绝
      `daemon ui`/`hub ui`，Daemon 保留 API/MCP/Session
      UI 路由而移除旧静态控制台 HTML，系统控制台统一由 `exec builtin://console`
      托管。

- **移除 `pin`/`unpin` 与 `store gc` 安全不变量**
  - **全链路去 `pin` 清理与存量兼容**
    - `I32` CLI、Daemon API 与 MCP 彻底移除 `pin`/`unpin`：验证 CLI 无
      `pin`/`unpin` 入口、Daemon 移除 `/v1/store/pins*` 端点、MCP 移除 `fs_pin`
      工具。
    - `I33` 存量 SQLite `content_pins` 与历史 `pin:` hold 兼容清理：验证含旧
      `content_pins`/`legacy_named_pins` 表与遗留 `pin:` hold 的 `state.sqlite`
      正常启动，并在 `store gc` 时安全释放旧 hold 与清理旧表。
  - **GC Roots 保留不变量**
    - `I34` 无 `pin` 场景下 `store gc` 有效数据零误删：验证 `store gc` 完整保留
      `local` Swarm
      UnixFS 树、Artifact 版本历史链、未清理 Session 输出挂载与已同步 Skill 缓存，仅回收不可达孤儿块。

- **类型绑定、模板、Skill、打包、资料与 Daemon 控制**
  - **`binding`、`template`、`skill` 与 `bundle assemble`**
    - `I35` `binding list/resolve/set/rm` 契约：验证 `binding resolve`
      解析 Bundle 与 `builtin://schema/*`（含内置默认回退与未找到报错），以及
      `set`/`rm` 的多 `--swarm` 与 `--replace` 语义。
    - `I36` `template` 与 `bundle assemble` 单数收编：验证
      `template list/show/set/rm/render`（含 `rm` 必填 `--expect`）与
      `bundle assemble`（含 `--no-import` 免 Daemon 离线路径）。
    - `I37` `skill rm` 参数规整与 `skill sync --replace`：验证
      `skill rm [NAME] [--type SCHEMA]...`
      支持按全局名、类型关联或组合删除（均缺失报退出码 2），以及
      `skill sync --replace` 显式覆写且不被 `--yes` 隐含。
  - **`profile` 归一与 `daemon` 生命周期**
    - `I38` `ipab [--swarm S] profile` 双作用域路由：验证无 `--swarm`
      读写账号级资料、传 Hub `--swarm`
      读写单域成员资料（支持无选项只读查询）、传 `--swarm local` 报退出码 2。
    - `I39` `daemon start/stop/restart/run/status` 生命周期控制：验证 `status`
      不触发自动拉起（未运行退出码 1、运行中退出码 0）、`start` 幂等拉起
      `daemon run`、`restart` 忽略未运行并重建进程、`stop`
      优雅排干（未运行退出码 1）。

- **Daemon MCP 对齐与文档／内置 Skill 一致性**
  - **`daemon-mcp.ts` 工具集对齐**
    - `I40` MCP `session_*` 与 `builtin://` 工具契约：验证 MCP 工具列表无
      `fs_pin`、新增 `session_kill`
      可强杀会话、`session_list(includeArchived: true)` 与 `session_inspect`
      合并归档记录，且相关工具全面采用 `builtin://` URI。
  - **文档、帮助与内置 Skill 资产一致性**
    - `I41` 内置 `skill.ipab.car` 种子校验与文档无旧入口残留：验证重建后的
      `skills/ipab/` 与 `seedSkillSource().cid` 校验一致，且核心文档、Skill 与
      `bundles/` 中无已废弃命令或旧 `builtin:app.*` 引用。

## 部署测试（端到端／手工）

- **真实构建产物端到端验收（`ipab` CLI 成品）**
  - **守护进程生命周期**
    - `D01` `daemon` 全生命周期启停与状态探测：使用真实构建的 `ipab` 产物在独立
      `--state-dir` 下依次验证
      `daemon status`、`daemon start`、`daemon status`、`daemon restart`、`daemon stop`
      的进程行为与退出码。
  - **共享文件系统闭环**
    - `D02` `fs` 完整读写、发布、导出与搜索闭环：使用真实 `ipab` 产物完成
      `fs set`/`fs publish`、`fs ls`/`fs stat`/`fs cat --bytes`、`fs search` 与
      `fs get`（普通目录及 Artifact 解包/`--raw`）端到端流程。
  - **运行态会话闭环**
    - `D03` `session` 启动、查看、强杀与清理闭环：使用真实 `ipab`
      产物启动后台会话，依次验证
      `session list [--all]`、`session show`、`session call`/`session close`、`session kill`
      强杀卡死进程及 `session rm --delete-output --yes`。
  - **内置系统控制台**
    - `D04` `builtin://console` 启动与旧 UI 退场核验：使用真实 `ipab` 产物执行
      `ipab exec --no-open builtin://console`
      启动系统控制台并确认会话就绪，同时确认 `ipab daemon ui` 与 `ipab hub ui`
      被拒绝（退出码 2）。
  - **帮助文本与内置 Skill 核验**
    - `D05` 成品帮助树与内置 `ipab` Skill 人工核验：抽检真实
      `ipab --help`、各命令组帮助及 `skills/ipab/`（`SKILL.md` /
      `USAGE.md`），确认 15 顶层入口、参数规范与 `builtin://`
      体系完整一致且无旧命令残留。

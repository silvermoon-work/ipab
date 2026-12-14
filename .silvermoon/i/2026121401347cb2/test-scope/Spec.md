# 测试范围：US-04 查看与理解全部 Sessions

> **Idea ID**：`2026121401347cb2`（`console-us04-session-overview`）
>
> **验收基准**：[需求规格](../requirements/Spec.md)（`AC-01`–`AC-09`）、[核心设计](../technical-spec/Spec.md)（`RQ-01`–`RQ-07`）与[补充设计](../technical-spec/Supplemental.md)（`RQ-08`）。

## 实现测试（自动化）

- **宿主层（`apps/cli` — `SystemConsoleHost` / `system-console-sessions`）**
  - **纯本地 Bundle 元数据解析与有界 LRU 缓存**
    - `TC-01`（纯本地 Bundle 元数据解析与 LRU 缓存）：验证内置 App 与本地内容块的
      `appTitle` / `contentTitle` / `outputTitle` / `outputAvailable`
      纯本地浅解析、`exec`
      绝不从参数猜测内容名、缺块短 TTL（`60_000 ms`）与零网络请求约束。
  - **启动参数留存语义与宿主脱敏管线**
    - `TC-02`（`redactLaunchArgs`
      敏感参数脱敏与空参数／未记录区分）：验证分立敏感 Flag、`--key=val`、`Bearer`、URL
      userinfo、`knownSecrets` 与超长敏感行脱敏，以及 `[]`（无启动参数）与
      `null`（启动参数未记录）的严格区分。
  - **`console_runs` 统一视角、去重、样本计数与排序**
    - `TC-03`（`console_runs`
      多视角查询、关联去重、样本计数与缺失时间排序）：验证
      `scope: "all" | "active" | "attention" | "history"`、`activeRuns` /
      `sessions` / `history` 按 `runId` 合并与 `finalizing`
      终态覆盖、`counts`（`loaded-sample`）、`historyLimited`
      及缺失时间戳排末尾不虚构当前时间。
  - **保存、草稿、写回、发布与来源字段透传**
    - `TC-04`（保存／草稿／发布／来源真实字段透传）：验证
      `confirmedCid`、`lastSavedRevision`、`pendingDraft`、`published`、`sourceSwarm`
      与 `sourcePath` 从底层快照如实透出，未知来源不从当前浏览 Swarm 反推。
- **服务端与 MCP 适配器层（`bundles/system-console` — `server` / `mcp-view`）**
  - **`console_runs` 工具契约向后兼容**
    - `TC-05`（`console_runs` 工具 `scope: "all"`
      扩展与既有视角兼容）：验证服务端工具与 MCP View 客户端接受
      `scope: "all"`，并完整保留 `"active" | "attention" | "history"` 与缺省
      `"active"` 的向后兼容行为。
- **前端纯模型与 Sessions UI 层（`bundles/system-console` — `sessions-model` /
  `SessionsView` / `SessionInspector`）**
  - **双状态轴诚实映射**
    - `TC-06`（双状态轴 `deriveRuntimeStatus` 与 `deriveSaveOutputStatus`
      映射）：验证 `dirty === null` 不判已保存、`dirty === false`
      单独不判已保存、正常结束不等同已发布／已写回，以及崩溃、连接中断、无人附着与无历史退出等诚实标签。
  - **工作列表可辨认性与诚实降级**
    - `TC-07`（Sessions 列表主信息辨认、缺名降级与同 App 区分）：验证以可靠 App 名称为主、可选内容与来源路径为辅，缺名显示“应用名称未提供”，同一 App 多次工作可区分，默认主列不回退显示 CID 或 revision。
  - **单行省略启动参数与详情键盘展开**
    - `TC-08`（单行启动参数省略、详情键盘展开与零敏感泄漏）：验证列表行严格单行省略不换行不撑宽、详情
      `<details>` 支持键盘展开完整脱敏参数、`[]` 与 `null`
      分别表达，且文本、`aria-label` 与 `title` 均无敏感值泄漏。
  - **本地筛选、视角切换与顶栏隔离**
    - `TC-09`（本地查找、视角 Tabs、样本口径提示与顶栏 Swarm／Spotlight 隔离）：验证
      `全部 / 进行中 / 需关注 / 已结束` 视角、已载入样本计数与 `historyLimited`
      提示，以及顶栏 Swarm 切换和 Spotlight 与 Sessions 列表严格隔离。
  - **成果辨认、引用复制与排障详情**
    - `TC-10`（详情成果分层、引用复制反馈、缺块提示与技术详情展开）：验证已确认输出／候选输出／本机草稿／独立发布边界、`CopyContentLinkAction`
      成功与降级反馈、本机缺块提示“记录存在，但本机内容块当前不可取”，以及准确起止时间与按需展开的技术详情。
  - **既有日志、受控关闭与非目标红线**
    - `TC-11`（日志分页、受控关闭确认流与非目标操作缺席）：验证
      `stdout`/`stderr`
      分页日志、受控关闭预览→确认→`expectedControlVersion`→提交→状态轮询及防自关保护，并确认不存在假“继续工作／嵌入 App”及强杀、删历史、发布按钮。
  - **边界状态与窄屏多视口布局**
    - `TC-12`（加载、空态、无匹配、错误重试、过期观测与窄屏无横向溢出）：验证各类反馈态清晰区分不用空态掩盖错误，以及
      `<= 760px` 窄屏单栏切换、返回保留选中上下文且无横向滚动条。

## 部署测试（端到端／手工）

- **内置 Console 构建、本机 Daemon 切换与双入口验收**
  - **完整构建、注入与实机验证**
    - `TC-13`（内置 `app.console.car` 重建、`local`
      Swarm 同 CID 注入、Daemon 重启与 Web／MCP
      Apps 双入口验收）：验证构建产物更新、重启本机 Daemon 切换精确内置 CID 授权、导入
      `local` Swarm 且 CID 一致，并在真实 Web 与 MCP
      Apps 入口完成全链路手工验收。

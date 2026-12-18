# 测试范围：OS 风格的 Session 资源压力与后台回收

> Idea：`202612171227437d`；alias：`session-resource-pressure-management`。

## 实现测试（自动化）

- **协议扩展与跨平台进程树内存采样**
  - **协议帧与能力约束（`@ipab/app-protocol`）**
    - `TC-01 ABI v1 后台保留与资源压力协议帧校验`：验证 `"resource_pressure"`
      退出原因白名单与 `lifecycle.retention.set/release/response`
      控制帧的类型守卫及非法字段拦截。
  - **进程树内存采集与候选排序（`process-memory.ts` / `SessionRegistry`）**
    - `TC-02 跨平台进程树内存采样、宿主内存口径与降级`：验证 Linux/macOS/Windows 进程树与宿主机内存解析、当前宿主机真实子进程树探针、`daemonRssBytes`
      独立统计及失败降级为 `null`（`"unavailable"`）且不伪造为 `0`。
    - `TC-03 确定性候选排序与未知内存降级（rankReclaimCandidates）`：验证按触发路径资格过滤及「保护层级 → 内存可知性 → 可释放内存降序 →
      LRU 升序 → `sessionId`」全序确定性排序与 `reasonSummary` 输出。
- **三态分级与 Viewport 活跃性判定**
  - **运行期分类与非豁免边界（`SessionRegistry`）**
    - `TC-04 三态分类、启动附着宽限期与 dirty/草稿及旧 App 非豁免`：验证 6 级优先级分类、`DEFAULT_LAUNCH_ATTACH_GRACE_MS`
      启动宽限期，以及
      `dirty`、草稿和未注册协商处理器的旧 App 均不自动获得后台保留。
  - **Viewport 空闲清扫与统一前台判定（`SessionRegistry` /
    `DaemonBrowserHost`）**
    - `TC-05 MCP Per-Session Viewport 空闲清扫、被动轮询不续活与统一前台判定`：验证仅主动交互刷新按会话
      `attachedViewports`、被动
      `session_ui_wait`/只读查询不续活、MCP 长驻 SSE 不断连且单会话超时转
      `detached`，以及环路安全 `isSessionEffectivelyForeground`
      对嵌套父子会话的一致判定。
- **后台保留租约（Background Retention Lease）**
  - **App 自声明与能力广告（`ipc.ts` / `context.ts` / `SessionRegistry`）**
    - `TC-06 App IPC 自声明、条件化能力广告与 singleton 独立性`：验证
      `"background-retention"`
      仅在 Daemon 托管会话广告而不在 CLI 来源会话广告，以及 App
      IPC 授予/续期/撤销、自身 `sessionId` 绑定、TTL 过期自愈与
      `session.singleton` 正交性。
  - **Operator 干预与空闲计时协同（`daemon-api.ts` / `daemon-mcp.ts` /
    `SessionRegistry`）**
    - `TC-07 Operator 保留声明、覆盖权限与 idleTimeoutMs 协同`：验证 HTTP/CLI/MCP 授予与撤销租约、Operator 覆盖或强撤 App 租约，以及
      `idleTimeoutMs` 跳过保留会话、到期恢复计时并保持既有 `TC-19`
      退避不强杀行为。
- **双路径资源压力触发与槽位管理**
  - **Quota 槽位压力与管理可用性（`SessionRegistry`）**
    - `TC-08 Quota 槽位压力回收（全部 5 个占槽入口）与增强 MAX_SESSIONS_REACHED`：验证全部 5 个占槽入口在满额时先回收
      `background_reclaimable` 再启动，全受保护时拒绝并返回含 `blockedSummary`
      的详细错误且绝不静默强杀受保护会话。
    - `TC-09 Canonical Console 专用管理槽位与只读／控制满额可用性`：验证基于
      `console.cid` 规范解析的至多 1 个独立管理槽位（抗伪造标记、兼容
      `maxManaged`
      调低及非单例旧 Console 限额）与满额时只读/控制接口零占槽可用。
  - **真实内存压力监控器（`SessionRegistry`）**
    - `TC-10 Opt-in 内存压力监控器：滞回状态机、冷却期、单轮预算与极端压力边界`：验证默认
      `null`
      关闭自动内存回收，启用后按预算与宿主机水位滞回状态机、30 秒冷却期、单轮最多 2 个预算及
      `reclaimRetainedOnCritical` 极端压力边界执行调度。
- **有界协商到受控强杀闭环与并发仲裁**
  - **协商退出与受控强制终止（`SessionRegistry` / `process-kill.ts`）**
    - `TC-11 有界协商退出、升级强杀、uncertain 未验证退出与 user_close 严格隔离`：验证
      `"resource_pressure"` 协商优雅退出、拒绝/超时/旧 App 升级
      `resource_pressure_killed` 强杀、`process_exit` 超时保持占槽并返回
      `uncertain`、零隐式保存/写 Swarm、历史与便签保全及 `user_close`
      非强杀隔离。
  - **并发竞态防护与父子嵌入边界（`SessionRegistry` /
    `daemon-embed-session.ts`）**
    - `TC-12 无死锁两阶段并发、原子去重合并、lifecycleEpoch 抢占与父子嵌入边界`：验证并发启动去重合并、两阶段无锁回收防死锁、协商期重新附着/新获租约/并发
      `user_close`
      抢占中止强杀，以及父回收级联临时子会话而不误杀外部附着子会话与凭据隔离。
- **配置、可观测性与 MCP 工具目录回归**
  - **实时配置与管理面诊断（`config.ts` / `daemon-api.ts` / `daemon-mcp.ts` /
    `system-console.ts`）**
    - `TC-13 session.* 实时配置、管理面可观测性与 MCP 工具数量回归`：验证新增
      `session.*`
      配置键默认/校验/环境变量与免重启生效、`daemon_status`/`/v1/sessions/pressure`/`session_list`/`inspect`/Console 宿主观测增量字段及
      `daemon-mcp-tools.test.ts` 工具数量更新（49→50、10→11）。

## 部署测试（端到端／手工）

- **本机隔离 Daemon 与真实 App 进程验证**
  - **Quota 压力回收、Console 预留槽位与真实内存观测**
    - `D-01 Quota 满额自动回收、Console 专用管理槽位与真实内存采样验证`：在隔离
      `--state-dir`
      的真实本地 Daemon 上验证脱离前台的真实 App 进程被按内存+LRU 自动回收、真实进程树内存与
      `daemonRssBytes` 可观测，以及普通满额时仍可打开 System Console。
  - **保留租约干预与拒绝协商升级强杀**
    - `D-02 真实 IPC 后台保留租约、Operator 干预与拒绝协商升级强杀验证`：在隔离真实 Daemon 上验证 App
      IPC 保留声明与 `ipab session retain/unretain` 干预，以及拒绝
      `resource_pressure`
      的真实后台 App 被升级强杀且历史记录与交接便签完整保留。

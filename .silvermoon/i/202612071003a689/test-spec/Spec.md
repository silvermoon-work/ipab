# 测试规格（索引）：IPAB Daemon 常驻 MCP Server

> 对应 Idea：`202612071003a689`（`daemon-mcp-server`）。本文件依据
> [测试范围](../test-scope/Spec.md)、[核心技术规格](../technical-spec/Spec.md)
> 与 [补充工程规格](../technical-spec/Supplemental.md)
> 索引全部 56 条测试用例（`TC-01`–`TC-56`，其中实现测试 48 条、部署测试 8 条），每条用例对应
> `cases/TC-XX.md` 独立规格文件。

## 公共测试环境与前置条件

- **隔离状态目录**：所有自动化用例均使用独立的临时
  `stateDir`，避免污染本机默认配置、Swarm 状态与 `swarm-daemon/endpoint.json`。
- **回环与凭据**：Daemon 仅绑定 `127.0.0.1` 随机端口并生成受保护的 Bearer
  Token；薄 stdio 代理测试统一通过 `ipab mcp` 接入。
- **测试夹具**：准备标准可编辑 Open App（支持 `revision` 乐观锁、Checkpoint 与
  `ui://` 视图）、只读 Open App、独立运行 Exec App、超阈值（`> 8`
  工具）App 及既有未改动 M2 `@ipab/open-sdk/mcp-apps` 示例 App。
- **部署测试宿主**：端到端／手工测试使用真实 Agent Host（支持
  `io.modelcontextprotocol/ui`
  的客户端与纯文本 MCP 客户端）、独立终端、现代浏览器及
  `runtime-session-console`。

## 实现测试（自动化）

- **静态工具契约与 7 域原生工具**
  - **工具集稳定性与通用协议契约**
    - [TC-01：静态工具清单与禁止动态污染](./cases/TC-01.md)（实现测试（自动化））：验证 tools/list 始终返回固定 7 域工具集，新开或关闭 Session 不触发 tools/list_changed。
    - [TC-02：双形态返回与统一错误格式](./cases/TC-02.md)（实现测试（自动化））：验证工具响应同时包含可读 content 摘要与强类型 structuredContent，业务错误返回 isError:
      true 及稳定错误码。
    - [TC-03：统一目标寻址解析](./cases/TC-03.md)（实现测试（自动化））：验证支持 ipab://<swarm>/<path>、显式 swarm+path（缺省默认 Swarm）与精确 cid 寻址及非法输入报错。
  - **Swarms 域工具**
    - [TC-04：swarm_list 与 swarm_meta 查询](./cases/TC-04.md)（实现测试（自动化））：验证列举本机含 local 在内的已注册 Swarm，并读取目标 Swarm 元信息与 headCid。
    - [TC-05：swarm_status、swarm_members 与 swarm_sync](./cases/TC-05.md)（实现测试（自动化））：验证查询同步连接状态、成员角色列表及触发远端 HEAD 同步更新。
  - **File System 域工具**
    - [TC-06：fs_ls、fs_stat 与 fs_get 读取](./cases/TC-06.md)（实现测试（自动化））：验证目录枚举、路径绑定元数据查询及按 filePath/maxBytes 读取 Bundle 内容与截断标记。
    - [TC-07：fs_set 与 fs_rm 乐观锁写入](./cases/TC-07.md)（实现测试（自动化））：验证路径绑定写入与删除在 expectCid 匹配时成功，失配时返回 PATH_CONFLICT。
    - [TC-08：fs_search、fs_pin 与 fs_history](./cases/TC-08.md)（实现测试（自动化））：验证 Swarm 检索、本机 Pin 增删查及运行产物历史按条件过滤查询。
  - **Profile 域工具**
    - [TC-09：profile_get 与 profile_update](./cases/TC-09.md)（实现测试（自动化））：验证读取当前身份资料及更新昵称与说明字段并持久化生效。
    - [TC-10：config_get 脱敏与 daemon_status 运行态](./cases/TC-10.md)（实现测试（自动化））：验证配置读取自动脱敏密钥，且 daemon_status 准确返回进程信息与活跃／脱管 Session 计数。
  - **Apps (Registry)、Templates 与 Skills 协议化资产域**
    - [TC-11：app_list、app_resolve 与 app_associate](./cases/TC-11.md)（实现测试（自动化））：验证已注册 App 列举、按 Bundle／Schema 解析默认 App 及绑定／解除类型关联。
    - [TC-12：template_list、template_inspect 与 template_set](./cases/TC-12.md)（实现测试（自动化））：验证模板清单枚举、输出目录树检视及模板声明的注册与移除。
    - [TC-13：skill_list、skill_get、skill_set 与 skill_sync](./cases/TC-13.md)（实现测试（自动化））：验证技能按类型筛选、正文读取、绑定维护及同步至本机 Agent 技能目录。
- **Sessions 双模式托管与工具路由**
  - **open 与 exec 双模式启动与能力发现**
    - [TC-14：session_open 启动目标工作台](./cases/TC-14.md)（实现测试（自动化））：验证针对 Bundle／本地目录启动 mode:
      "open" Session 并返回 sessionId、webUrl、viewUri 与内联工具清单。
    - [TC-15：session_exec 启动独立应用](./cases/TC-15.md)（实现测试（自动化））：验证无需目标对象直接运行 App
      Bundle 进入 mode: "exec" Session 并透传 argv 参数。
    - [TC-16：工具内联阈值与 session_inspect 检视](./cases/TC-16.md)（实现测试（自动化））：验证下游工具数 <=
      8 时内联完整 inputSchema，超阈值时返回摘要并可通过 session_inspect 获取完整 Schema 与 Checkpoint。
  - **session_call 确定性路由与参数校验**
    - [TC-17：session_call 正常转发与观测同步](./cases/TC-17.md)（实现测试（自动化））：验证转发下游 App 工具调用、透传 content/structuredContent/isError 并同步更新 Session 最新 revision/Checkpoint。
    - [TC-18：工具缺失与可见性过滤校验](./cases/TC-18.md)（实现测试（自动化））：验证调用不存在或非 "model" 可见工具时返回 TOOL_NOT_FOUND 并附带该 Session 可用工具名列表。
    - [TC-19：前置 JSON Schema 参数校验](./cases/TC-19.md)（实现测试（自动化））：验证非法 arguments 在 Daemon 侧拦截并返回 INVALID_ARGUMENTS 及精确 inputSchema，不向下游发送脏请求。
- **显式 Session 生命周期状态机（零静默回收）**
  - **脱管保留与重新接管（detached）**
    - [TC-20：视口断开转为 detached 且零静默回收](./cases/TC-20.md)（实现测试（自动化））：验证 MCP 连接断开或 UI 面板关闭仅将 Session 置为 detached，不终止 App 进程、不自动保存也不超时回收。
    - [TC-21：detached 态自动接管激活](./cases/TC-21.md)（实现测试（自动化））：验证对 detached
      Session 调用 session_view 或 session_call 后自动切回 active 并刷新活跃时间戳。
  - **显式关闭与保存语义（session_close）**
    - [TC-22：可编辑 open Session 强制显式指定 save](./cases/TC-22.md)（实现测试（自动化））：验证可编辑 open
      Session 调用 session_close 省略 save 时拒绝执行并返回校验错误。
    - [TC-23：session_close 保存提交与发布（saved: true）](./cases/TC-23.md)（实现测试（自动化））：验证 save:
      true 触发 /v1/runs/:runId/finish，按需写入 publishTarget 并进入 finished 终态。
    - [TC-24：session_close 放弃更改（saved: false）](./cases/TC-24.md)（实现测试（自动化））：验证 save:
      false 触发 /v1/runs/:runId/cancel，丢弃未保存改动、释放进程并返回 outputCid:
      null。
    - [TC-25：只读 open 与 exec Session 优雅关闭](./cases/TC-25.md)（实现测试（自动化））：验证只读 open 与 exec
      Session 可省略 save 直接关闭至 finished 并如实记录产物 outputCid。
  - **异常退出与重启恢复（crashed）**
    - [TC-26：子进程异常退出标记为 crashed](./cases/TC-26.md)（实现测试（自动化））：验证 App 子进程非预期退出时 Session 转为 crashed 并保留现场元数据，按 includeCrashed 控制 session_list 可见性。
    - [TC-27：Daemon 重启巡检失联进程标记 crashed](./cases/TC-27.md)（实现测试（自动化））：验证 Daemon 重启后探测持久化未终结记录的 pid 存活状态，失联记录自动标记为 crashed。
    - [TC-28：显式清理 crashed 记录](./cases/TC-28.md)（实现测试（自动化））：验证对 crashed
      Session 调用 session_close 清理现场元数据并推进至 finished 终态。
- **CLI 与 Daemon 统一注册及跨宿主接管**
  - **CLI 统一注册与双向协同**
    - [TC-29：ipab open / ipab exec 统一注册与注销](./cases/TC-29.md)（实现测试（自动化））：验证终端启动的 open/exec
      App 通过内部 API 注册为 origin:
      "cli" 并维持心跳，正常退出或中断时推进至 finished 并注销。
    - [TC-30：跨宿主发现与接管 CLI Session](./cases/TC-30.md)（实现测试（自动化））：验证 MCP 客户端通过 session_list/session_inspect/session_call/session_view 发现并操作 origin:
      "cli" Session。
    - [TC-31：MCP 显式关闭 CLI 发起的 Session](./cases/TC-31.md)（实现测试（自动化））：验证通过 MCP
      session_close 向 origin: "cli"
      Session 发送受控关闭指令并完成保存或放弃收尾。
  - **并发编辑一致性与 Console 数据源协同**
    - [TC-32：多视口共享 OpenSession 乐观锁一致性](./cases/TC-32.md)（实现测试（自动化））：验证 Web
      UI、MCP
      Frame 与 session_call 并发编辑同一 Session 时遵循 revision 乐观锁并返回冲突提示。
    - [TC-33：Daemon /v1/sessions 接口与 Console 共享数据源](./cases/TC-33.md)（实现测试（自动化））：验证 /v1/sessions 与 /v1/sessions/:id/close 返回完整多态会话数据并与 /v1/runs 保持 runId 关联。
- **MCP Native Frame 外壳、隔离与降级（ui://ipab/session-host）**
  - **Unified Session Host Shell 与隐藏拉取工具**
    - [TC-34：静态 UI 资源绑定与 session_ui_fetch 权限隔离](./cases/TC-34.md)（实现测试（自动化））：验证 session_open/session_exec/session_view 绑定 ui://ipab/session-host，且 session_ui_fetch 仅声明 visibility:
      ["app"]、对 LLM 隐藏并保持零外联 CSP。
    - [TC-35：postMessage 透明桥接与工具调用翻译](./cases/TC-35.md)（实现测试（自动化））：验证外层 Shell 回复内层 ui/initialize、将内层 tools/call 翻译为外层 session_call，并透传 ui/update-model-context、ui/message 与 ui/resource-teardown。
    - [TC-36：@ipab/open-sdk 应用零改动兼容](./cases/TC-36.md)（实现测试（自动化））：验证现有基于 defineMcpApp/connectMcpAppView 的 M2
      App 无需修改代码即可在内层 <iframe srcdoc> 中正常运行。
  - **多会话隔离、重复视图与降级共存**
    - [TC-37：多 Session 并发 iframe 内存闭包隔离](./cases/TC-37.md)（实现测试（自动化））：验证多个不同 Session 的 Shell 实例仅在内存闭包持有 sessionId，不使用共享存储且操作互不串台。
    - [TC-38：重复 session_view 防误重载与会话切换](./cases/TC-38.md)（实现测试（自动化））：验证单面板宿主收到相同 sessionId+viewUri 通知时不重建内层 srcdoc 保留焦点与输入，切换新 Session 时平滑重载。
    - [TC-39：非 MCP Apps 宿主与受限环境自动降级](./cases/TC-39.md)（实现测试（自动化））：验证不支持 io.modelcontextprotocol/ui 或阻止嵌套 srcdoc 时无损回退为结构化文本、session_call 交互与本地 webUrl。
- **薄 stdio 代理（ipab mcp）**
  - **冷启动、透明重连与断连退场**
    - [TC-40：冷启动 Daemon 与凭据发现转发](./cases/TC-40.md)（实现测试（自动化））：验证无 Daemon 时 ipab
      mcp 自动通过 ensureDaemon 拉起服务，读取 endpoint.json 并完成 NDJSON 与 Streamable
      HTTP 的 Mcp-Session-Id 转发。
    - [TC-41：Daemon 重启后静默重建会话与幂等重试](./cases/TC-41.md)（实现测试（自动化））：验证遇 ECONNREFUSED/断连/401/403/404 时自动重新发现端点、重放缓存 initialize 参数并自动重试一次幂等请求。
    - [TC-42：重启期间非幂等写操作防重保护](./cases/TC-42.md)（实现测试（自动化））：验证 Daemon 重启中断非幂等写操作时不静默重发，返回明确的 DAEMON_RESTARTED_RETRYABLE 错误。
    - [TC-43：宿主关闭 stdin 优雅退场并触发 detached](./cases/TC-43.md)（实现测试（自动化））：验证 stdin 关闭时代理发送 DELETE
      /mcp 通知视口断开后退出，Daemon 将关联 Session 转为 detached。
- **Daemon `/mcp` 安全边界与空闲退出守卫**
  - **回环鉴权、防跨站与资源限额**
    - [TC-44：回环绑定与 Bearer 常量时间鉴权](./cases/TC-44.md)（实现测试（自动化））：验证 Daemon 仅监听 127.0.0.1，且 /mcp 的 POST/GET/DELETE 缺失或错误 Bearer
      Token 均被拒绝。
    - [TC-45：Host 与 Origin 防 DNS Rebinding 校验](./cases/TC-45.md)（实现测试（自动化））：验证非回环 Host 或非预期 Origin 访问 /mcp 一律返回 403。
    - [TC-46：请求体大小上限与最大并发 Session 限制](./cases/TC-46.md)（实现测试（自动化））：验证超大 JSON-RPC 请求体被拒绝，且超过 MAX_MANAGED_SESSIONS 时拒绝新建并返回明确错误。
  - **hasActiveWork 空闲退出协同**
    - [TC-47：活跃／脱管 Session 或活跃视口阻止空闲退出](./cases/TC-47.md)（实现测试（自动化））：验证存在任意 starting/active/detached
      Session 或未关闭 MCP 视口时，hasActiveWork() 返回 true 阻止空闲退出。
    - [TC-48：全部终态且无视口时恢复空闲退出](./cases/TC-48.md)（实现测试（自动化））：验证所有 Session 显式进入 finished 且 MCP 视口全部关闭后，hasActiveWork() 返回 false 允许 Daemon 正常空闲退出。

## 部署测试（端到端／手工）

- **Agent Host 一次注册与常驻稳定性**
  - **真实 MCP 宿主接入与故障恢复**
    - [TC-49：单次注册 ipab mcp 与无明文凭据验证](./cases/TC-49.md)（部署测试（端到端／手工））：在真实 Agent
      Host（如 VS Code／Claude Desktop）仅配置一次 ipab
      mcp（不写入静态 Token），验证冷启动 Daemon 并稳定列出 7 域静态工具。
    - [TC-50：Daemon 手动重启后的无感重连](./cases/TC-50.md)（部署测试（端到端／手工））：在宿主保持运行期间重启 Daemon，验证继续调用原生只读工具可透明恢复且无需重载宿主配置。
- **跨终端与跨宿主协作接管**
  - **CLI 与 Agent 协同及多窗口隔离**
    - [TC-51：终端 ipab open / ipab exec 跨宿主接管](./cases/TC-51.md)（部署测试（端到端／手工））：在终端启动 App 后，通过另一窗口的 Agent 发现、检视、调用工具、唤起视图并显式关闭该 Session。
    - [TC-52：多窗口无工具污染与多视口并发编辑](./cases/TC-52.md)（部署测试（端到端／手工））：在两个独立 Agent 窗口分别操作不同 Session 验证工具列表互不污染，并验证浏览器 Web
      UI 与 MCP Frame 同时编辑同一 Session 时的冲突提示。
- **MCP Native Frame 真实渲染与降级体验**
  - **原生内嵌交互与非 MCP Apps 宿主回退**
    - [TC-53：MCP Native Frame 真实渲染与重复 session_view 防误重载](./cases/TC-53.md)（部署测试（端到端／手工））：在支持 io.modelcontextprotocol/ui 的宿主中验证内嵌 App
      UI 交互正常，重复调用 session_view 保留编辑焦点与未提交内容。
    - [TC-54：不支持 MCP Apps 宿主的纯文本与 Web UI 降级](./cases/TC-54.md)（部署测试（端到端／手工））：在纯文本 MCP 客户端中通过 session_call 完成协作，并验证通过返回的 webUrl 在独立浏览器访问同一 Session。
- **显式生命周期、断连恢复与 Console 观测闭环**
  - **脱管保留与异常清理端到端验证**
    - [TC-55：关闭宿主窗口后脱管保留与重新接管](./cases/TC-55.md)（部署测试（端到端／手工））：直接关闭 Agent 窗口或断开连接，验证 Session 保持 detached 不丢失未保存状态，重开宿主后可接管并显式选择保存或放弃关闭。
    - [TC-56：异常终止进程后在 MCP 与 Console 侧显式清理](./cases/TC-56.md)（部署测试（端到端／手工））：手动强杀 App 进程或重启机器后，验证 session_list 与 runtime-session-console 均准确展示 crashed 状态并支持显式清理归档。

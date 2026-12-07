# 测试范围：`@ipab/open-sdk` 引入 MCP Apps 支持（最小闭环）

> 所属 Idea：`202612061518b5b5`（`open-sdk-mcp-apps`），总追踪 Idea：`202612061518501a`（`ga-release-roadmap`
> / M2）。

## 实现测试（自动化）

- **`@ipab/open-sdk/mcp-apps` 服务端协议与向后兼容**
  - **定义校验与包导出契约**
    - `TC-01：defineMcpApp 定义校验与冻结`：验证 `resourceUri` 必须以 `ui://`
      开头、拒绝重复 view/tool 名称及引用未声明
      `viewUri`，合法定义返回冻结对象。
    - `TC-02：同包多子路径导出与既有根导出向后兼容`：验证 `@ipab/open-sdk`
      既有根导出（`runOpenApp`、`startOpenApp`、`defineEditor`
      等）行为零破坏，同时 `./mcp-apps`、`./mcp-apps/view`
      满足 ESM 类型导出、浏览器入口零 `node:*` 依赖及 `publint --strict` 校验。
  - **工具元数据与 `ui://` 资源契约**
    - `TC-03：工具 _meta.ui 双键兼容与 visibility 独立序列化`：验证绑定
      `viewUri` 的工具同时输出 `_meta.ui.resourceUri` 与
      `_meta["ui/resourceUri"]`，未绑定 `resourceUri` 但声明 `visibility`
      的工具（如 `session_state`）仍独立输出 `_meta.ui.visibility`。
    - `TC-04：ui:// 资源注册、MIME 类型与默认离线 CSP`：验证 `resources/list` 与
      `resources/read` 返回 `text/html;profile=mcp-app`、默认全空域名离线 CSP 及
      `prefersBorder`，并正确规范化自定义 CSP。
  - **无状态回退、受限资源读取与生命周期**
    - `TC-05：Stateless tools/call 纯文本与 structuredContent 无损回退`：验证无状态 Streamable
      HTTP 下不依赖 `getClientCapabilities()`，始终静态声明 `_meta.ui`
      并返回信息自足的纯文本 `content` 与 `structuredContent`；独立验证
      `initialize` 能力检测辅助函数对
      `extensions["io.modelcontextprotocol/ui"].mimeTypes` 的判定。
    - `TC-06：readAppAsset 受限封装与内联 HTML 渲染来源`：验证 `readAppAsset`
      基于 `OpenHostContext.readFile(context.appCid, path, options)` 强制校验
      `safePath`、`2 MiB` 上限与 `AbortSignal`
      取消，同时支持构建期内联 HTML 常量零运行时 I/O 渲染。
    - `TC-07：读写与只读 Session 生命周期工具边界及 runMcpApp 集成`：验证读写 Session 自动注册受控
      `session_state` / `checkpoint` / `finish` /
      `cancel`，只读 Session 不暴露写生命周期工具并拒绝一切写尝试，且
      `runMcpApp` 完整输出包含 `mcp` 与可选 `web` 接口的 `OpenDescriptor`。
- **`@ipab/open-sdk/mcp-apps/view` 浏览器视图客户端**
  - **握手、通知与工具名映射**
    - `TC-08：ui/initialize 握手流程与宿主通知分发`：验证挂载后发送
      `ui/initialize`（协议版本 `2026-01-26`）、收到 `hostContext` 后发送
      `ui/notifications/initialized`，并正确回调 `tool-input`、`tool-result` 与
      `host-context-changed`。
    - `TC-09：#ipab-mcp-app-config toolMap 映射与 callTool 代理`：验证从
      `#ipab-mcp-app-config` 读取 `toolMap`
      将逻辑工具名映射为带前缀的实际工具名（缺失标签时恒等映射），并正确处理
      `callTool` 的成功、错误与超时。
  - **上下文共振、轮询刷新与 Teardown 解耦**
    - `TC-10：updateModelContext 请求语义、错误处理与防抖去重`：验证
      `updateModelContext` 严格以带 `id` 的 JSON-RPC 请求发送
      `ui/update-model-context`
      并等待宿主响应与处理错误，连续选区变更具备防抖与同值去重，取消选中可同步清空上下文。
    - `TC-11：受控轮询刷新与页面可见性暂停恢复`：验证按间隔拉取 `session_state`
      时存在在途请求不重叠发包、`visibilitychange`
      隐藏时暂停轮询、重新可见立即拉取，并支持显式手动刷新。
    - `TC-12：ui/resource-teardown 资源清理与 Session 生命周期解耦`：验证收到
      `ui/resource-teardown` 时立即停止轮询定时器、取消未完成请求、解绑
      `message` 监听器并响应确认，不再发送后续 `postMessage`，且不触发 Session
      `finish` 或 `cancel`。
- **`apps/cli` `ipab mcp` 固定 stdio 桥接**
  - **协议洁净性与受管并发状态机**
    - `TC-13：stdio 协议洁净性与首行 OpenDescriptor 捕获`：验证 `ipab mcp`
      主进程 `stdout` 仅输出合法 JSON-RPC 帧，受管子进程 `stdout` 仅解析首行
      `OpenDescriptor`（含 `64 KiB` 行上限），首行后 `stdout`、全部 `stderr`
      与 Daemon 诊断日志均带会话前缀隔离转发至 `process.stderr`。
    - `TC-14：受管并发状态机、8 槽位原子预留与超时错误映射`：验证启动前原子预留槽位且
      `starting` 与 `active` 合并上限为 `8`、超限时立即拒绝新
      `ipab_open`，并验证启动握手超时、下游调用超时与子进程提前退出的标准错误映射及统一 exactly-once 收尾。
  - **多会话路由、URI 改写与通知**
    - `TC-15：多会话工具前缀路由、resources/read 双向 URI 改写与 toolMap 注入`：验证多会话（`s1`
      / `s2`）工具前缀与 `ui://<sessionId>--<rest>` 路由隔离，`resources/read`
      转发还原下游 URI 并把响应 `contents[].uri`
      反向改写为上游 URI，同时安全转义 JSON 注入 `#ipab-mcp-app-config`
      `toolMap`。
    - `TC-16：动态 list_changed 通知与已关闭会话前缀拒绝`：验证会话就绪或退出时发送
      `notifications/tools/list_changed` 与
      `notifications/resources/list_changed`，单会话退出不影响其他并发会话，对已关闭会话前缀的
      `tools/call` 与 `resources/read` 立即返回错误。
  - **会话元工具与退出回收**
    - `TC-17：ipab_list_sessions / ipab_close_session 与宿主断连有序清理`：验证元工具准确返回活跃会话列表并支持按
      `close` / `cancel` 关闭指定会话；验证 `stdin`
      EOF、`Server.onclose`、`SIGINT` / `SIGTERM` 触发 `closing`
      状态并完成全量受管子进程终止、IPC drain 与 `runs.finish`
      收尾，无孤儿进程与悬挂 Run。
- **`bundles/open-note` 读写闭环**
  - **Markdown 分块、原子冲突检测与服务端契约**
    - `TC-18：Markdown 分块解析与增强 NoteDraft 冲突状态机`：验证
      `markdown-blocks`
      确定性切分标题、段落、代码块与列表等结构块及边界输入，以及增强 `NoteDraft`
      的 `dirty` / `conflict` 标记、`resolveKeepLocal()` 与
      `resolveAcceptRemote()` 流转。
    - `TC-19：update_note 串行原子 expectedRevision 冲突拒绝与 force 强制覆盖`：验证在
      `OpenSession` 串行队列内，传入过期 `expectedRevision` 且未传 `force: true`
      时拒绝覆盖并返回含最新 `model` 与 `revision` 的结构化冲突响应；显式
      `force: true` 时强制覆盖并返回原子 `{ model, revision }` 快照。
    - `TC-20：open-note MCP 服务端工具、生命周期闭环与纯文本回退`：验证
      `show_note` / `read_entry` / `update_note` / `session_state` /
      `checkpoint` / `finish` / `cancel`
      工具注册、可见性分级与纯文本/`structuredContent` 回退，以及 `checkpoint`
      维持会话、`finish` 提交新 CID、`cancel` 不提交结果。
  - **MCP Apps 视图、产物构建与既有兼容**
    - `TC-21：open-note MCP Apps 视图分块共振、轮询刷新与冲突条交互`：在 `jsdom`
      中验证点击分块触发
      `updateModelContext`、轮询感知远端新 revision、本地存在未提交草稿或 Apply 冲突时展示非阻塞冲突条并支持“保留本地并强制应用”与“放弃本地并重新加载”。
    - `TC-22：open-note 双格式、独立 Web UI 回归与内联 HTML 产物校验`：验证
      `noteV1` / `noteV2` 双格式与独立 Web UI 零回归，`ipab-prebuild`
      产出单文件内联 `resources/mcp/editor.html`（转义 `</script`、体积
      `< 2 MiB`）并通过 `safePath` 与 App Bundle 构建校验。
- **`bundles/testcase-viewer` 只读闭环**
  - **只读 Format、写入拒绝与纯文本回退**
    - `TC-23：testcase-viewer 只读 OpenSession 契约与写入拒绝`：验证 CID 模式通过无
      `save` 的只读 Format 加载 `testcaseType` Bundle，`show_testcase` /
      `read_testcase` / `session_state` 元数据与纯文本/`structuredContent`
      回退正确，且不暴露任何写工具或写生命周期工具并在内部拒绝一切写入。
  - **MCP Apps 视图、双模式 Web 兼容与产物校验**
    - `TC-24：testcase-viewer MCP Apps 视图只读标识与拓扑/步骤/断言共振`：在
      `jsdom` 中验证视图基于共享 `CaseViewer`
      展示只读查看模式，选中拓扑节点、执行步骤或断言区域时调用
      `updateModelContext` 上报焦点上下文。
    - `TC-25：--folder 兼容分支、CID 独立 Web SSR/hydrate 适配与内联产物校验`：验证
      `--folder` 路径保留
      `runBundleViewer`（`bundle-viewer-sdk`）零破坏，CID 分支通过共享
      `CaseViewer` 轻量 SSR 与初始数据注入正确渲染独立 Web UI，`ipab-prebuild`
      产出单文件内联 `resources/mcp/viewer.html`（体积
      `< 2 MiB`）并通过 Bundle 校验。

## 部署测试（端到端／手工）

- **真实打包 CAR 与 `ipab mcp` 联调**
  - **打包产物与多路径降级验证**
    - `TC-26：真实打包 CAR 经 ipab mcp 打开双样例及纯文本与 Web 回退联调`：使用真实构建的
      `open-note` 与 `testcase-viewer` App Bundle 及数据 CAR，通过 `ipab mcp`
      stdio 桥接验证会话打开、工具发现、`resources/read` 改写与 `toolMap`
      注入、普通非 MCP Apps 客户端纯文本回退，以及独立 Web URL 与 `--folder`
      路径可用性。
- **官方参考 Host（`@modelcontextprotocol/ext-apps` `basic-host`）实测**
  - **协议 `2026-01-26` 互操作验证**
    - `TC-27：basic-host 实测 open-note 与 testcase-viewer 协议互操作`：将运行中的
      `open-note` 与 `testcase-viewer` 接入官方参考宿主 `basic-host`，核验
      `_meta.ui.resourceUri` 识别、`ui://` iframe 渲染、`ui/initialize`
      握手、选区 `ui/update-model-context`
      上报，以及外部写入后动态刷新与脏草稿冲突条表现。
- **VS Code 真实宿主端到端闭环实测**
  - **读写协作与生命周期解耦（`bundles/open-note`）**
    - `TC-28：VS Code 真实宿主 open-note 对话打开、共振迭代、冲突解决与 Finish 存回`：仅配置
      `.vscode/mcp.json` 固定 `ipab mcp` 入口，在 Copilot Chat 对话内打开 Note
      Bundle → 渲染嵌入 UI
      → 点击区块共振并由 Agent 迭代内容触发动态刷新 → 触发并解决本地草稿并发冲突 → 验证关闭 UI 面板不触发 Finish 且可重开 → 显式执行 Checkpoint 与 Finish 将最终新 Bundle
      CID 存回 IPAB。
  - **只读浏览与定位讨论（`bundles/testcase-viewer`）**
    - `TC-29：VS Code 真实宿主 testcase-viewer 对话打开、只读浏览共振与写入拒绝`：通过同一固定
      `ipab mcp` 入口在 Copilot Chat 对话内打开 test case Bundle → 渲染只读
      `ui://`
      视图 → 选中拓扑节点、步骤或断言区域进行上下文共振讨论 → 验证任何修改尝试均被明确拒绝。

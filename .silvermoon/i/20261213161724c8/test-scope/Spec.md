# 实现测试（自动化）

- `describe` TypeScript 契约与原生多模态
  - `test TC-01` 精确类型变更与显式迁移：覆盖 Query 移除 Output 泛型、
    OperatorApplyResult、Node
    state/result 分离、浏览器 CallToolResult 与类型导出，
    以及仓内应用和 open-app 模板的类型检查；不按业务字段猜测旧格式。
  - `test TC-02` 有效 PNG 原生形状输入：Viewer Query、Editor Query 与 Operator
    均通过声明的 ImageContentSchema 和 JSON arguments 接收真实 PNG；
    浏览器非对象参数、非法编码与 data URL 不被静默接受，不自动获取 URI。
  - `test TC-03` 完整原生结果与无图片退化场景：三类处理函数的有效 PNG 混合输出
    保留标准非文本块、块顺序、字节、MIME、annotations、块级／结果级 _meta、structuredContent
    与显式 isError false；覆盖纯文本、数据-only 和 Operator 省略 result，
    不自动公开完整 Model 或将 _meta 提升为正文。

- `describe` Session 事务与有界传输
  - `test TC-04` 错误与取消不提交候选状态：覆盖原生 isError 图片诊断、
    非法 Model、缺 content、非 JSON／非法结果、handler 异常及排队／等待期间取消；
    revision 和状态不被错误推进，失败后队列仍可继续。
  - `test TC-05` UTF-8 业务预算与真实整帧边界：arguments 和完整 CallToolResult
    分别覆盖 786,432 字节（768 KiB）及超一字节，计入多字节文本、多图与元数据；
    真实 ipab.mcp envelope 仍受 1,048,576 字节（1 MiB）限制，超预算结果不提交。

- `describe` 浏览器结果、状态与竞态
  - `test TC-06` 原生返回与提交后状态刷新：query/apply 保留完整 CallToolResult，
    原生 isError 正常返回；成功 apply 及 restore/discard draft
    经独立 session_state 更新 current，不误解析业务 model/meta，也不向模型侧开放状态工具。
  - `test TC-07` 刷新竞态与保存顺序：覆盖事件在途刷新、apply 回复后的新读取、
    本地 apply/save 串行、同 revision 保存元数据更新，以及迟到 open／状态响应
    不覆盖新状态、终态或 dispose。
  - `test TC-08` 已提交但刷新失败可辨识：OpenViewSyncError 保留完整原生 result
    与失败 cause、维持最后已知 current，不自动重放写入；传输失败／超时不冒充回滚，
    后续队列仍可使用。

- `describe` 真实桥接与既有行为
  - `test TC-09` CLI／Daemon／Shell 原生图片往返（release-e2e）：复用现有真实
    CLI 子进程与零端口握手 harness，覆盖图片输入输出经 session_call、
    app-only session_ui_call、本地 browser RPC 及 Shell typed／inline 路径；
    版本化 `_meta["io.ipab/session-call"]` 不误解业务同名字段，保留业务元数据，
    保留键碰撞被拒绝，Layer 2 碰撞不提交。
  - `test TC-10` 只读、队列、保存与关闭保护：保留 Viewer／readOnly 写保护、
    隔离克隆、提交后 Query/save 可见性、预览与提交状态对应、close 已接受任务排空，
    以及显式保存的 CAS／conflict、confirmedCid、dirty、draft 与原格式 roundtrip。
  - `test TC-11` assetRoot 与 View 加载兼容：保留 app/view
    assetRoot 校验、传递与
    静态资源隔离，以及 assetEntry 默认加载器和可选 renderHtml 行为。

# 部署测试（端到端／手工）

- `describe` 具备视觉能力的真实 Host／模型（用户 Deployment 共识验收）
  - `test TC-12` 真实图片输入、渲染与内容识别：由用户在明确支持相应能力的
    Host／模型中验收 Query／Operator 图片输入可达、原生图片输出可见及真实内容识别；
    缺少能力或环境时记录未验证，不以协议自动化或 base64 比较代替用户最终接受。

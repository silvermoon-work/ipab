# 补充设计：事务、边界与验证

> 配套 [Spec.md](./Spec.md)。以下为实施约束，不代表已完成实现或 Host 验收。

## 1. Operator 的提交与工具结果是两个概念

| 情形                                            | Model / revision               | 工具结果                           |
| ----------------------------------------------- | ------------------------------ | ---------------------------------- |
| 合法 Model，合法 result，`isError` 缺省或 false | 有变化才提交、revision +1      | 原生结果                           |
| 合法 Model，合法 `isError: true`                | 不提交、不递增、不发布状态变化 | 原生错误结果，包括图片／结构化信息 |
| 省略 result                                     | 正常校验并按需提交             | `{ content: [] }`                  |
| 非法 Model、非法／非 JSON／超限 result          | 不提交                         | Node reject；MCP 转为短工具错误    |
| handler 抛错或提交前取消                        | 不提交                         | 异常／取消，不交付成功预览         |

在既有 Session 队列内按以下顺序处理：

1. 取得已克隆、经输入 Schema 解析的参数和已校验、克隆的 `prev`。
2. 调用 `apply` 并 await；其间不执行后续 Query / Operator / save。
3. 要求明确的 `{ model, result? }` envelope；校验并克隆候选 Model。
4. 将省略的 result 变为 `{ content: [] }`；完成原生形状、JSON 数据、
   大小和 SDK 保留元数据校验，克隆结果。
5. 再检查组合 AbortSignal；有效 `isError: true` 返回原状态与完整错误结果。
6. 非错误时同步提交，随后沿用 publish / metadata report；返回
   `{ state, result }`。

错误结果中的候选 Model 也必须合法；应用通常返回原 `prev`，不能用错误分支绕过
状态类型校验。校验工具结果必须发生在状态变化之前，不能先提交再发现图片结果
不可传输。Query 使用相同结果校验但不提交状态。

预览在本次 Operator 内生成，且应对应经 Model Schema 规范化后的候选状态。
如果应用使用 transforming Model Schema，应先规范化再生成预览；SDK 不验证图片
像素与业务状态的语义等价。即使结果合法，另一个客户端随后仍可继续修改状态。

## 2. 只读、取消、队列及保存

- Viewer 不注册写 Operator、save、draft restore；Editor readOnly 保护保持。
  `readOnlyHint` 不是替代 Session 写保护的授权机制。
- 继续使用现有单队列，保留输入、`prev`、结果的隔离克隆；失败不阻塞后续任务。
- 在入队前、开始执行时以及 await handler 后／提交前检查现有请求与 lifetime
  组合信号。取消不增加 revision，不提交候选 Model，不返回成功图片预览。
- close 当前会先标记 `closing`，再排入队列；它之前已接受的操作仍须按原顺序
  排空。不要在这些回调中新增无条件 `assertOpen()`，误杀已接受任务。
- 提交后的断线、超时或取消不能撤销已提交状态；不得把传输失败解释为自动回滚，
  也不得自动重放 Operator。调用方读取当前状态后再决定下一步。
- save 仍显式生成不可变 Checkpoint，保留 CAS、conflict、confirmedCid、
  dirty、draft 以及原格式 roundtrip 保护；图片工具结果不触发自动保存。
- 不扩大到任意应用副作用事务。Operator 仍应是纯状态变换；外部写入不能靠克隆
  Model 自动撤销。

MCP 层保持既有工具执行错误机制：handler／业务输入校验失败返回短
`isError: true`；JSON-RPC 畸形请求与传输故障由协议层处理。
不为本任务重写 MCP SDK 的全局错误分类。

## 3. 输入、输出必须是有界 JSON 数据

### 3.1 最小校验实现

使用小型私有校验函数，复用现有纯 JSON 校验逻辑；不建立公开通用序列化框架，
不引入图片解码依赖，不通过 stringify/parse 静默“修复”非法值。

- tools/call 参数根必须是普通 JSON 对象，先做 JSON／大小保护，再按声明 Schema
  parse。自定义 `SchemaParser` 仍可使用；希望 Host 发现具体图片 Schema 时应使用
  示例中的真实 Zod object，而非现有 loose-object fallback。
- result 根必须是普通对象，且显式含有数组 `content`。再用
  `CallToolResultSchema` 验证内容块、`structuredContent`、`isError`、`_meta`。
  不把整个 `CallToolResult` 当成工具的 `outputSchema`：
  MCP `outputSchema` 校验的是 `structuredContent`。
- 对结果整棵数据树校验 JSON 安全：仅 JSON primitive、有限数字、稠密数组、
  普通数据对象；拒绝循环、函数、undefined 值、symbol、bigint、Date、Map、
  typed array、accessor 与自定义序列化行为。可选字段应省略，而不是携带
  `undefined`。这不改变内部 Model 的既有类型契约。
- 验证通过后保留原字段再克隆，不用 schema 解析后的投影结果替代原内容，
  避免丢掉协议允许的字段。内容块级 annotations / `_meta` 也必须保留。
- 在 Node Session 路径实施上述检查，使直接 Node 调用与 MCP 调用的提交语义相同。
  浏览器参数也不得静默把数组／字符串转换为 `{}`。

已安装 SDK 1.32.2 的只读探测发现：`CallToolResultSchema` 会为缺少的 content
补 `[]`，其任意 metadata / structured values 不排除 NaN 和 Date。因此必须先
检查显式 content 与 JSON 数据，不能仅调用原生 schema 或 structuredClone。

### 3.2 固定产品预算与真实通道限制

| 边界                                  | 决策                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------- |
| 完整 `ipab.mcp` 通道消息              | 沿用现有 1,048,576 字节（1 MiB）硬上限                                     |
| 业务 arguments 对象的 UTF-8 JSON      | 最多 786,432 字节（768 KiB）                                               |
| 完整原生 CallToolResult 的 UTF-8 JSON | 最多 786,432 字节（768 KiB），包括所有内容块、structuredContent 与 `_meta` |

768 KiB 是本产品的保守预算，不是 MCP 标准。为 JSON-RPC envelope、内部路由
元数据等留空间；最终仍执行通道实际整帧检查，不声称任何任意长 id 的 envelope
都必然可发送。Daemon 的 16 MiB HTTP body 限制不等于 App 通道可以传 16 MiB。

不再叠加每张图片 256 KiB、块数或任意可配置上限；多张图片共享同一总预算。
base64 长度约为原始字节的 4/3；UTF-8、多处复制的同一 payload、metadata 都计入。
先检查数据与字符串规模，避免对明显超限输入做无意义的大量克隆／base64 解码。
result 的预算校验必须在提交前完成，bridge 元数据使用预留空间并受整帧硬限制。

### 3.3 图片的具体保证

- 默认输入直接复用 `ImageContentSchema`，不自造更窄的 png/jpeg/webp 枚举。
  输出也不能因此删除协议支持的其他块类型。
- data 必须是裸 base64，不能用 URI / data URL 代替；沿用原生 schema 的 base64
  校验语义，不再另造规范化编码。MIME 应准确描述实际图片。
- schema 能检查编码形状，但不能证明解码数据是真实图片，或与 MIME 相符。
  处理／渲染图片的应用和 Host 应按其支持格式做解码、MIME 一致性、
  像素／帧数与资源消耗检查。SDK 不承诺通用图片解码与净化。
- 不自动获取 URI、resource link、本地文件或远端 URL，不加入 SSRF／媒体资源
  管理子系统。输入调用者自行取得和编码已授权文件。
- 校验错误只提供操作名／字段路径及简短原因，最长 2,048 字符；不返回原始参数、
  base64、完整 schema issues 或堆栈。MCP 错误结果自身也须是小型合法 JSON。

## 4. 浏览器状态同步与错误可观察性

### 4.1 原生结果与 Model 分流

成功 `runtime.apply` 的执行路径：

```text
callTool(operator, args) → 保留原生 result
                       → callTool("session_state", {})
                       → 校验已知内置 state payload，更新 current
                       → 返回原生 result
```

只解释明确的内置 `session_state`，不从普通业务结果中的 `model` / `meta`
猜测状态。
Node Session 返回的 state 是本次操作快照；浏览器二次读取的是最新可见状态，
可能已包含其他客户端后续修改，不能把它冒充预览对应的准确旧 revision。

`isError: true` 的 Query / Operator 返回值完整 resolve，调用方显式处理。
不因它携带图片／结构化诊断而丢弃内容。内置 `save` / `close` 保持既有 API。
现有通过 `runtime.apply("restore_draft" / "discard_draft")` 的用法也统一按原生
结果返回，并经同一 state refresh 更新 current，不再依赖其旧状态返回形状。

### 4.2 最小竞态处理

- 浏览器自身的 apply＋状态读取与 save 串行，防止本地调用互相抢覆盖；
  失败后队列继续可用。Node 队列仍是最终状态权威。
- 事件触发、手动操作后的刷新共用有序的状态获取／安装路径；合并重复刷新。
  apply 后必须实际完成一次不早于该 apply 回复的 state 读取，不能把之前已在途
  的 fetch 当作本次完成。不要简单 await 当前 `subscription.refresh()`：
  现实现会返回旧 in-flight promise，且通过 onError 吞掉 fetch 失败。
- 不能只按 revision 去重：save 可在同 revision 改 confirmedCid / dirty /
  targetBaseCid。避免旧请求覆盖新状态，也不能让迟到 open 状态覆盖终态或 dispose。
- 只修正这条新增刷新链及相关保存竞态，不另造多客户端一致性／历史快照协议。

若 Operator 已成功返回，但随后的 state fetch 失败，不能伪装成 Operator
未执行。提供一个窄用途的浏览器导出错误：

```ts
declare class OpenViewSyncError extends Error {
  readonly result: CallToolResult; // 已收到且完整保留的 Operator 结果
  // 使用 Error.cause 保存刷新失败原因，不复制参数／图片到 message。
}
```

`apply` 此时 reject `OpenViewSyncError`，保留最后已知 current，不自动重试写入；
提示状态尚未确认，调用方仍可通过 `error.result` 获得原始结果。
不把本地 request timeout 等同于服务端取消成功。

## 5. `_meta` 与 SDK 保留元数据

- 用户结果的 `_meta` 保持在原位置，包括内容块内 `_meta`；不转换为正文、
  structuredContent、日志或 `scheduleModelContext` 参数。
- `content` 和 `structuredContent` 不作为私有通道。`_meta` 也不是加密存储；
  Host 能接收它，应遵守适用协议的模型可见边界，应用不应放凭据。
- 完整 Model 只通过已有 app-only `session_state` 等明确内置工具传给浏览器；
  不在 domain Operator 结果 `_meta` 中自动附加 Model 快照。
- 固定保留结果级 `_meta["io.ipab/session-call"]`，形状为
  `{ version: 1, sessionId, tool }`，仅供 Daemon / Shell 路由。
  Layer 2 对作者占用此键的结果在提交前拒绝；Daemon 对其他来源的冲突也拒绝，
  不覆盖原值。此保证不把任意 Layer 1 handler 的外部副作用变成事务。
- Shell 只按明确版本标记处理 domain 路由。业务对象含 `content`、`result`、
  `model`、`sessionId` 等字段不触发解包；typed controller 与 inline JS 同步。
  内层 View 收到完整 CallToolResult，保留业务 `_meta`；SDK 标记不提升为正文。
- app-only visibility 由现有 Registry 调用方检查执行；模型侧 `session_call`
  不能借此调用 `session_state`，app-only `session_ui_call` 的既有边界不放宽。

## 6. 最小聚焦验证

优先在现有测试文件补充行为回归，不为每个类型或常量另建测试框架：

1. **真实图片往返**：一张有效 PNG 经广告 JSON Schema 分别输入 Viewer Query、
   Editor Query、Operator；返回 text/image/text，验证字节、MIME、顺序、
   annotations、块级／结果级 `_meta`、structuredContent 与显式 isError false。
   同时覆盖纯文本、结构化-only 与 Operator 无 result。
2. **原子性**：非法 Model、缺 content、非 JSON、超预算 result、抛错、
   isError true、排队取消与 handler 等待期间取消均不提交；有效结果提交后
   Query / save 观察新状态，错误不阻塞下一任务。
3. **真实桥接**：沿用 CLI 的真实零端口握手／子进程 harness，经过
   `session_call` 与 Shell / browser RPC 验证图片仍是原生块，不仅断言 JSON
   字符串含 base64；覆盖旧 wrapper 形状业务数据与保留键冲突。
4. **浏览器**：返回完整结果且不误解析业务 model；应用处理 native isError；
   apply 后 state 实际刷新、刷新失败携带 result 且不重放；事件在途、
   同 revision 保存、终态／dispose 时不被旧响应覆盖。
5. **边界／既有保护**：768 KiB 边界与超一字节（含 UTF-8、metadata、
   多图合计）、最终 1 MiB 帧限制；保留 readOnly、队列顺序、close 排空、
   CAS 保存、draft 与 `assetRoot` / `renderHtml` 既有回归。

最小落点为 Open SDK `session.test.ts`、`mcp-apps-server.test.ts`、
`mcp-apps-view.test.ts`，Layer 1 `view.test.ts` / `define-and-assets.test.ts`，
CLI `daemon-mcp-apps-phase2.test.ts` 与现有 Shell 测试；迁移应用测试不继续断言旧
wrapper。不能为了迁移把非法图片测试 fixture 换成同样非法的新占位符。

协议测试与视觉验收分开：最终在明确具备能力的 Host 上记录图片输入可达、
图片渲染以及模型对真实图片内容的识别；无此环境时报告未验证，不声称所有 Host
支持附件映射或图片理解。仅比较 base64 不构成视觉验收。

本阶段仅编写技术文档，不运行源码测试。实施阶段按仓库定向命令开发，并在提交前
完成根 `pnpm check`；不涉及 npm 发布或生产环境修改。

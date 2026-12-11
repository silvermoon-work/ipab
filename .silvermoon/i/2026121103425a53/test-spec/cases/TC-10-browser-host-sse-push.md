# TC-10-browser-host-sse-push：浏览器 Host 同源 SSE 鉴权与状态变更实时推送

## 对应需求/技术规格

- 需求规格：目标一第 3 条（多端内存状态实时同步与可观察反馈）；验收标准 1
- 技术规格：`technical-spec/Spec.md`
  Q3 第 2、3 节（`GET /ui/sessions/:id/events` Loopback/同源与 `ipab_ui_session`
  HttpOnly Cookie 校验、单调 `eventSeq`、`SessionStateEvent` 载荷与终态推送）

## 前置条件

1. Daemon 本地浏览器 Host 已启动，存在一个活跃 Open Session `s1`（通过可写 URI
   `ipab://local/demo/note` 打开，初始基线 `baseCid`）。
2. 已通过合法 `?token=...` 换取到有效 `ipab_ui_session` HttpOnly Cookie。

## 操作步骤

1. 不携带 Cookie（或携带非法 Origin/Host）请求
   `GET /ui/sessions/s1/events`，检查拒绝响应。
2. 携带合法 `ipab_ui_session` Cookie 与同源头连接
   `GET /ui/sessions/s1/events`，建立 SSE 流。
3. 通过另一端（如 MCP `session_call`）触发一次写工具修改内存模型，使 `revision`
   从 `0` 递增到 `1`。
4. 触发一次目标 URI Save 成功写回，使目标基线从 `baseCid` 更新为 `localCid`。
5. 触发 `s1` 进入 `finished` 终态（产出
   `outputCid`），观察 SSE 流事件并检查连接收尾。

## 预期结果

1. 步骤 1 未鉴权或非法 Host/Origin 请求被拒绝（返回 `401` 或
   `403`），不泄露任何会话状态。
2. 步骤 2 成功建立 `Content-Type: text/event-stream`
   连接，收到初始/后续 SSE 事件且 `eventSeq` 严格单调递增。
3. 步骤 3 触发后无需手工刷新，SSE 流即时推送新事件，载荷包含
   `sessionId: "s1"`、`status: "active"`、`revision: 1`。
4. 步骤 4 触发后 SSE 流即时推送新事件，载荷包含更新后的
   `targetBaseCid === localCid`。
5. 步骤 5 触发后 SSE 流即时推送终态事件（`status: "finished"`、`outputCid`
   非空），浏览器 Host 壳层据此更新终态 Banner 并向内层 iframe 转发
   `ui/notifications/session-updated`。

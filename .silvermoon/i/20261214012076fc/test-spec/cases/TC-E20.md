# TC-E20：/embed/events SSE Last-Event-ID 断线补齐与 /embed 路由二次深度环路校验

> 所属模块：Daemon 静态资产 CSP 与无 Chrome 嵌入壳（Surface
> B 无 Chrome 嵌入端点与单作用域 Token）
> 建议测试落点：`apps/cli/test/daemon-browser-host.test.ts`

## 前置条件

1. 已启动 `DaemonHttpServer` 与 `EmbedSessionManager`。
2. 父会话 `consoleSession` 已附着 Open 子会话 `childSession` 并取得
   `embedToken`，初始事件序号 `eventSeq = s0`。

## 测试步骤

1. 连接
   `GET /ui/sessions/<childSession>/embed/events`，读取首帧快照并记录最后收到的 SSE
   `id: <s0>`，然后主动断开 SSE 连接。
2. 在断开期间，通过外部 `session_call` 对 `childSession`
   连续执行两次修改与一次保存，使 `childSession.eventSeq` 推进至 `s3 > s0`，且
   `dirty` / `confirmedCid` 发生变化。
3. 携带请求头 `Last-Event-ID: <s0>`（及另一组携带查询参数
   `afterSeq=<s0>`）重新连接
   `GET /ui/sessions/<childSession>/embed/events`，检查立即补发的事件内容。
4. 构造深度/环路不变量失效或已吊销附着状态（例如通过测试钩子模拟目标会话已不满足嵌套深度限制或附着已过期），向
   `GET /ui/sessions/<childSession>/embed` 与
   `POST /ui/sessions/<childSession>/embed/rpc` 发起请求。

## 预期结果

1. 断线重连携带 `Last-Event-ID: <s0>`（或 `afterSeq=<s0>`）后，服务端立即识别
   `childSession.eventSeq > s0` 并补发最新的完整 `SessionBrowserSnapshot`，其
   `seq === s3`，包含最新 `dirty`、`confirmedCid` 与
   `status`，保证断线期间状态最终一致、无丢失。
2. 若重连时 `Last-Event-ID` 已等于当前
   `eventSeq`，不重复推送过期快照，保持连接等待新事件。
3. 当深度/环路二次校验失败时，`/embed`、`/embed/events` 与 `/embed/rpc`
   均拒绝请求并返回 `403 Forbidden`（错误码
   `EMBED_NESTING_FORBIDDEN`）；当附着已吊销或过期时返回 `403`（错误码
   `EMBED_REVOKED`）。

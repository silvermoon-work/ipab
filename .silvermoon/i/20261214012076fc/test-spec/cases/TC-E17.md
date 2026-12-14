# TC-E17：未注册或已回收资产 CID 404 拒绝与既有路径收紧 CSP 基线零回归

> 所属模块：Daemon 静态资产 CSP 与无 Chrome 嵌入壳（静态资产精确 `frame-src`
> 门禁）
> 建议测试落点：`apps/cli/test/daemon-static-assets.test.ts`

## 前置条件

1. 已启动 `DaemonHttpServer` 与 `SessionRegistry`。
2. 准备：
   - 一个从未注册过的合法格式 CID `unregisteredCid`；
   - 一个曾经注册并已随会话关闭被回收的 CID `reclaimedCid`；
   - 一个活跃普通资产包 `activeAssetsCid`（内含 `index.html`、`app.js` 与
     `style.css`）。

## 测试步骤

1. 依次请求 `GET /ui/r/<unregisteredCid>/index.html` 与
   `GET /ui/r/<reclaimedCid>/index.html`。
2. 尝试路径穿越请求 `GET /ui/r/<activeAssetsCid>/../secret.txt` 与非法 CID 请求
   `GET /ui/r/not-a-cid/index.html`。
3. 请求合法资产 `GET /ui/r/<activeAssetsCid>/index.html` 与
   `GET /ui/r/<activeAssetsCid>/app.js`，逐项核查既有路径收紧 CSP 指令。

## 预期结果

1. `unregisteredCid` 与 `reclaimedCid` 均返回
   `404 Not Found`，不暴露目录内容或底层存储信息。
2. 路径穿越与非法 CID 请求均被安全拒绝（`400` 或 `404`）。
3. 合法资产返回 `200 OK`，既有安全响应头基线保持零回归：
   - `X-Content-Type-Options: nosniff`；
   - CSP 维持既有路径收紧策略（仅限当前 `/ui/r/<canonicalCid>/`
     资产自身脚本/样式/连接来源，普通资产
     `frame-src 'none'`，`base-uri 'none'`，`object-src 'none'`）；
   - 响应不包含 `Access-Control-Allow-Credentials: true` 与 `Origin: null`
     凭证白名单。

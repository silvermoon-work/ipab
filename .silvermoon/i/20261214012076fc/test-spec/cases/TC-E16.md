# TC-E16：/ui/r/<cid>/ 静态资产精确 frame-src 按需放行、深度限制与缓存头切换

> 所属模块：Daemon 静态资产 CSP 与无 Chrome 嵌入壳（静态资产精确 `frame-src`
> 门禁）
> 建议测试落点：`apps/cli/test/daemon-static-assets.test.ts`

## 前置条件

1. 已启动 `DaemonHttpServer` 与 `SessionRegistry`，监听
   `http://127.0.0.1:<port>`，默认 `maxEmbedDepth: 1`。
2. 准备三份已注册到资产表的静态多文件前端包：
   - `consoleAssetsCid`：绑定到活跃特权父会话 `consoleSession`（持有
     `"embed-session"`，`embedDepth === 0`）；
   - `ordinaryAssetsCid`：绑定到普通无嵌入权限的活跃会话 `ordinarySession`；
   - `childAssetsCid`：绑定到已作为深度 1 子会话嵌入的 `childSession`（即便具备
     `"session.embed"` 能力，其有效 `embedDepth === 1 >= maxEmbedDepth`）。

## 测试步骤

1. 请求
   `GET /ui/r/<ordinaryAssetsCid>/index.html`（`Host: 127.0.0.1:<port>`），读取响应头
   `Content-Security-Policy` 与 `Cache-Control`。
2. 请求
   `GET /ui/r/<childAssetsCid>/index.html`（`Host: 127.0.0.1:<port>`），读取响应头
   `Content-Security-Policy` 与 `Cache-Control`。
3. 请求 `GET /ui/r/<consoleAssetsCid>/index.html`，分别使用
   `Host: 127.0.0.1:<port>` 与 `Host: localhost:<port>`，读取响应头
   `Content-Security-Policy` 与 `Cache-Control`。
4. 关闭 `consoleSession` 使其退出活跃/已分离状态，再次请求
   `GET /ui/r/<consoleAssetsCid>/index.html`（若资产仍可读则检查其 CSP 回落）。

## 预期结果

1. `ordinaryAssetsCid` 响应：
   - `Content-Security-Policy` 包含 `frame-src 'none'`（不放行任何子帧）；
   - `Cache-Control` 保持默认不可变静态缓存
     `public, max-age=31536000, immutable`。
2. 深度 `>= 1` 的 `childAssetsCid` 响应：
   - `registry.isEmbedCapableAssetBundleCid(childAssetsCid)` 返回 `false`；
   - `Content-Security-Policy` 强制保持
     `frame-src 'none'`，在浏览器层物理封死二次套娃。
3. 活跃可嵌入父会话 `consoleAssetsCid` 响应：
   - `Host: 127.0.0.1:<port>` 时，`Content-Security-Policy` 包含精确前缀
     `frame-src http://127.0.0.1:<port>/ui/r/`（不含通配符 `*`、不放行
     `/ui/sessions/` 或外部域名）；
   - `Host: localhost:<port>` 时，对应精确放行
     `frame-src http://localhost:<port>/ui/r/`；
   - `Cache-Control` 自动切换为 `private, no-cache`，防止浏览器复用到不含
     `frame-src` 的旧不可变缓存头。
4. 任意响应头均**不包含** `frame-ancestors *`；当 `consoleSession`
   不再活跃后，`isEmbedCapableAssetBundleCid(consoleAssetsCid)` 返回
   `false`，不再放行 `frame-src`。

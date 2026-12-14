# TC-D02：浏览器 DevTools 验证缩略图端点安全响应头、不可变缓存命中与未授权 CID 403 拦截

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 3、验收标准 2、验收标准 4（安全静态交付与防未授权探测）。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 4（4.2）；`technical-spec/Supplemental.md` 补充问题 9（9.1–9.3）。
- **测试类型**：部署测试（端到端／手工）。

## 前置条件与测试数据

1. 延续 `TC-D01` 已运行的本地 Daemon 与 System Console（已知监听端口
   `<port>`）。
2. 额外准备 1 个已导入本地
   `IpfsStore`（带合法缩略图）但**从未绑定或浏览过**的孤立 Bundle CID
   `<unauthCid>`。

## 操作步骤

1. 打开浏览器 DevTools → Network 面板（保持 Disable cache
   **未勾选**），在 System Console 卡片视图进入
   `/demo-cards/`，选中任意一条缩略图请求
   `GET http://127.0.0.1:<port>/ui/preview/thumbnail/<bundleCid>`，检查其状态码与全部响应头。
2. 导航离开 `/demo-cards/`（例如返回根目录 `/`），再重新进入
   `/demo-cards/`，在 Network 面板观察相同缩略图 URL 的加载来源（disk/memory
   cache 或 `304`）。
3. 在终端或浏览器直接请求未授权 CID：
   `curl -i http://127.0.0.1:<port>/ui/preview/thumbnail/<unauthCid>`。
4. 在终端伪造非本机 `Host` 头请求已授权 CID：
   `curl -i -H "Host: evil.example:<port>" http://127.0.0.1:<port>/ui/preview/thumbnail/<bundleCid>`。
5. 检查 System Console 页面 HTML/静态资产的 `Content-Security-Policy`
   响应头，核实仅 `img-src` 放行 `/ui/preview/thumbnail/`。

## 预期结果

1. 合法缩略图请求返回
   `200 OK`，URL 不含任何 Bundle 内部文件路径参数，且响应头完整包含：
   - `Content-Type: image/png`（或 `image/jpeg` / `image/webp` /
     `image/avif`）；
   - `X-Content-Type-Options: nosniff`；
   - `Content-Security-Policy: default-src 'none'; sandbox`；
   - `Cache-Control: private, max-age=31536000, immutable`；
   - `ETag: "<canonicalBundleCid>"`；
   - `Referrer-Policy: no-referrer`；
   - `Cross-Origin-Resource-Policy: cross-origin`。
2. 二次返回 `/demo-cards/`
   时，相同缩略图请求直接命中浏览器内存/磁盘强缓存（`from memory cache` /
   `from disk cache` 或条件请求 `304 Not Modified`），无需重复传输图片字节。
3. 直接请求 `<unauthCid>` 返回 **`403 Forbidden`**，且响应头包含
   `Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 与
   `Content-Security-Policy: default-src 'none'`。
4. 伪造 `Host: evil.example:<port>` 请求已授权 CID 同样返回 **`403 Forbidden`**
   与 `Cache-Control: no-store`。
5. System Console 静态资产响应的 CSP 中仅 `img-src` 放行
   `http://127.0.0.1:<port>/ui/preview/thumbnail/`，`script-src` / `frame-src` /
   `connect-src` / `object-src` 均无放宽。

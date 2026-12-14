# TC-C18：`GET`/`HEAD`/`OPTIONS /ui/preview/thumbnail/<bundleCid>` 正常交付、条件请求 304 与安全响应头矩阵

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 3、验收标准 2（免子进程安全交付缩略图）。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 4（4.2）；`technical-spec/Supplemental.md`
  补充问题 9（9.1 安全响应头矩阵、9.2 `PreviewThumbnailRegistry`）。
- **目标模块**：`apps/cli/src/daemon-preview-assets.ts`、`apps/cli/src/daemon.ts`。

## 前置条件与测试数据

1. 启动监听于本机随机环回端口 `127.0.0.1:<port>` 的测试 HTTP 服务，挂载
   `daemon-preview-assets` 路由、测试 `IpfsStore` 与
   `PreviewThumbnailRegistry`。
2. 在 `IpfsStore`
   中存入 4 个分别包含合法 PNG、JPEG、WebP、AVIF 缩略图的 Bundle，记录其 canonical
   CIDv1（`<canonicalCid>`），并将其注册到活跃 `scopeId` 授权集合中。
3. 额外确认：全程**不启动任何 App Session 子进程**（`SessionRegistry`
   活跃会话数为 0）。

## 操作步骤

1. 发送
   `GET http://127.0.0.1:<port>/ui/preview/thumbnail/<canonicalCid>`（带合法
   `Host: 127.0.0.1:<port>`），对 4 种图片格式逐一检查状态码、响应头与响应体字节。
2. 使用 `Host: localhost:<port>` 重复一次 `GET` 验证 `localhost`
   环回别名允许通过。
3. 发送 `GET` 请求携带 `If-None-Match: "<canonicalCid>"` 验证条件缓存协商。
4. 发送 `HEAD /ui/preview/thumbnail/<canonicalCid>` 验证仅返回响应头无响应体。
5. 发送 `OPTIONS /ui/preview/thumbnail/<canonicalCid>` 验证预检响应。

## 预期结果

1. 4 种合法格式的 `GET` 均返回
   **`200 OK`**，响应体与原始缩略图逐字节相等，且响应头精确符合安全矩阵：
   - `content-type`：精确白名单 MIME（`image/png` / `image/jpeg` / `image/webp`
     / `image/avif`）；
   - `x-content-type-options`: `nosniff`；
   - `content-security-policy`: `default-src 'none'; sandbox`；
   - `cache-control`: `private, max-age=31536000, immutable`；
   - `etag`: `"<canonicalCid>"`；
   - `referrer-policy`: `no-referrer`；
   - `cross-origin-resource-policy`: `cross-origin`；
   - `access-control-allow-origin`: `*`。
2. `Host: localhost:<port>` 同样返回 `200 OK`。
3. 携带匹配 `If-None-Match: "<canonicalCid>"` 时返回
   **`304 Not Modified`**，响应体为空且保留 `etag` 与 `cache-control`。
4. `HEAD` 返回 **`200 OK`**、完整上述响应头及空响应体。
5. `OPTIONS` 返回成功预检状态（`204`）及允许方法 `GET, HEAD, OPTIONS` 与
   `access-control-allow-origin: *`。
6. 全程未启动任何 App Session 子进程，URL 不包含任何文件路径参数。

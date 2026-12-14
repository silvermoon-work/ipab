# TC-C19：`/ui/preview/thumbnail/<bundleCid>` 鉴权、Host、CID、路径、体积、MIME 与离线错误码及 `no-store` 策略

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md`
  目标 3、验收标准 4（安全门禁与非法载荷拦截）。
- **覆盖规格**：`technical-spec/Spec.md`
  核心设计不变量 5、问题 4（4.2）、问题 5；`technical-spec/Supplemental.md`
  补充问题 9（9.1 错误响应头、9.2 作用域隔离与关闭回收）。
- **目标模块**：`apps/cli/src/daemon-preview-assets.ts`（`PreviewThumbnailRegistry`
  与 HTTP 处理器）。

## 前置条件与测试数据

启动挂载 `daemon-preview-assets` 的环回测试 HTTP 服务，并在 `IpfsStore`
中准备以下样本（除第 2 项外，其余均已授权到测试作用域）：

1. 正常已授权 Bundle `cidOk`（用于测试非法 Host 与会话关闭回收）。
2. 未授权合法 Bundle `cidUnauth`（存在于本地 `IpfsStore`，但从未注册到
   `PreviewThumbnailRegistry`）。
3. 存量无 `preview` Bundle `cidNoPreview`、有 `preview` 但 `thumbnail.path` 含
   `..` 或目标缺失的 Bundle `cidBadPath` / `cidMissingThumb`。
4. 预览 YAML >16 KiB 或缩略图 >512 KiB 的 Bundle `cidTooLarge`。
5. 缩略图后缀 `.svg` 的 Bundle `cidSvg` 与 `.png` 实为 `<html><script>`
   的 Bundle `cidSpoofed`。
6. 缩略图块缺失（模拟离线）的 Bundle `cidOffline`。

## 操作步骤

1. **非法 `Host` 头（DNS Rebinding 防护）**：使用
   `Host: evil.example:<port>`、`Host: 127.0.0.1:9999`（错误端口）或缺失 `Host`
   访问 `/ui/preview/thumbnail/<cidOk>`。
2. **未授权与作用域回收**：
   - 请求 `/ui/preview/thumbnail/<cidUnauth>`；
   - 将 `cidOk` 注册到 `scopeA` 与 `scopeB`，先释放 `scopeA` 再请求
     `cidOk`，再释放 `scopeB` 后再次请求 `cidOk`。
3. **非法 CID / 附加路径段**：请求 `/ui/preview/thumbnail/not-a-valid-cid` 与
   `/ui/preview/thumbnail/<cidOk>/../.bundle.yaml`。
4. **内容级错误映射**：依次请求
   `cidNoPreview`、`cidBadPath`、`cidMissingThumb`、`cidTooLarge`、`cidSvg`、`cidSpoofed`、`cidOffline`。
5. **不支持的 HTTP 方法**：发送 `POST /ui/preview/thumbnail/<cidOk>`。
6. 检查所有错误响应的响应头集合。

## 预期结果

1. 非法 `Host` 头返回 **`403`**。
2. 未授权 `cidUnauth` 返回 **`403`**；释放 `scopeA` 后因 `scopeB` 仍持有
   `cidOk`，请求仍返回 **`200`**；再释放 `scopeB` 后 `cidOk`
   立即回收，再次请求返回 **`403`**。
3. 非法 CID 格式返回 **`400`**；试图追加路径段（如
   `/../.bundle.yaml`）被路由拒绝（`400` / `404`），绝不泄露 Bundle 内部文件。
4. 内容级错误状态码精确映射：
   - `cidNoPreview`、`cidBadPath`、`cidMissingThumb` → **`404`**；
   - `cidTooLarge`（预览 YAML >16 KiB 或缩略图 >512 KiB）→ **`413`**；
   - `cidSvg`、`cidSpoofed`（非法 MIME 或魔数不符）→ **`415`**；
   - `cidOffline`（离线缺块）→ **`503`**。
5. 非法 HTTP 方法（如 `POST`）返回 **`405`**。
6. **所有错误响应**均强制返回安全错误头：`content-type: application/json; charset=utf-8`、`x-content-type-options: nosniff`、`content-security-policy: default-src 'none'`、`cache-control: no-store`、`referrer-policy: no-referrer`、`cross-origin-resource-policy: same-origin`，且不包含
   `etag` 与 `access-control-allow-origin: *`。

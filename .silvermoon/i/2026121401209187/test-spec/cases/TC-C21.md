# TC-C21：`POST /v1/bundles/card-previews`、MCP `fs_stat`/`fs_get` 与 `BundleCardPreviewCache` 缓存语义

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 3、验收标准 2、验收标准 4。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 4（4.3 第 2 点）；`technical-spec/Supplemental.md` 补充问题 8（8.2
  `BundleCardPreviewCache`）、补充问题 9（9.2）、补充问题 11（禁止批量内联 Base64）。
- **目标模块**：`apps/cli/src/daemon.ts`、`daemon-api.ts`、`daemon-mcp.ts`、`BundleCardPreviewCache`。

## 前置条件与测试数据

1. 启动测试 Daemon HTTP API（配置 bearer
   token 与环回端口）与 MCP 服务端，使用带观测计数器的临时 `IpfsStore`
   和本地 Swarm：
   - `bundleA`：带合法 PNG 缩略图，绑定到 `ipab://local/cards/a`；
   - `bundleB`：存量无 `preview`，绑定到 `ipab://local/cards/b`；
   - `bundleTransient`：初始缺失缩略图块（产生 `THUMBNAIL_UNAVAILABLE`），随后向
     `IpfsStore` 补齐缺失块以模拟网络恢复。
2. 构造 101 个目标的超大请求列表（验证单次上限 100 条）。
3. 构造 `BundleCardPreviewCache`
   实例（或配置 LRU 容量上限测试 512 条淘汰行为）。

## 操作步骤

1. **鉴权与边界校验**：
   - 无 `Authorization: Bearer <token>` 或携带非环回
     `Origin: https://evil.example` 调用 `POST /v1/bundles/card-previews`；
   - 携带合法 token 与 `targets.length === 101` 调用
     `POST /v1/bundles/card-previews`。
2. **正常批量查询与缩略图授权**：
   - 携带合法 token 请求 `POST /v1/bundles/card-previews`，体为
     `{ targets: ["ipab://local/cards/a", "ipfs://<cidB>"] }`；
   - 检查响应 JSON 中 `items` 的 `cardPreview`
     结构与是否包含任何 base64 图片字节；
   - 随即用返回的 `items[0].cardPreview.thumbnail.url` 发 `GET`
     请求验证已自动授权。
3. **MCP `fs_stat` 与 `fs_get`**：
   - 分别对 `ipab://local/cards/a` 与 `ipab://local/cards/b` 调用 MCP `fs_stat`
     与 `fs_get`（清单模式，不传 `filePath`），校验保留全部既有字段并附带
     `cardPreview`。
4. **缓存命中与瞬时错误不缓存**：
   - 对 `bundleA` 连续两次查询，统计 `IpfsStore` 块读取次数增量；
   - 对 `bundleTransient` 第一次查询（触发
     `THUMBNAIL_UNAVAILABLE`），补齐缺失块后立刻第二次查询，观察是否读到恢复后的有效缩略图；
   - 向 `BundleCardPreviewCache`
     写入 513 条不同确定性 CID，验证最旧条目按 LRU 淘汰且总条数 ≤
     512、条目仅存元数据不含缩略图二进制字节。

## 预期结果

1. 缺失/错误 bearer token 返回 `401`；非法非环回 `Origin` 返回
   `403`；`targets.length > 100` 返回 `400`。
2. 合法批量请求返回 `200`，零子进程启动，`items` 保序包含精确
   `cardPreview`（`bundleA` 含显式 `thumbnail.url`，`bundleB` 为
   `source: "manifest-fallback"`、`thumbnail: null`），响应体**绝不包含批量内联 base64 图片数据**；对返回的
   `thumbnail.url` 发起 `GET` 返回 `200`（已被注册到全局临时 LRU 授权池）。
3. MCP `fs_stat` 与 `fs_get` 既有返回字段 100% 向后兼容，且新增 `cardPreview`
   与批量接口一致。
4. **缓存语义精确**：
   - 不可变 `bundleA` 第二次查询命中 `BundleCardPreviewCache`，新增块读取次数为
     `0`；
   - `bundleTransient` 第一次返回 `degradedReason: "THUMBNAIL_UNAVAILABLE"`
     且**未写入缓存**，补齐块后第二次查询立即返回完整有效 `thumbnail` 与
     `degradedReason: null`；
   - LRU 上限严格维持 `<= 512`，不存储 `Uint8Array` 缩略图二进制内容。

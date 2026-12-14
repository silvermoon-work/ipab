# TC-C20：`buildStaticAssetCsp` 仅精准扩展 `img-src` 放行 `/ui/preview/thumbnail/` 且其余指令零放宽

## 目标与覆盖

- **覆盖需求**：`requirements/Spec.md` 目标 3、验收标准 4（最小权限安全边界）。
- **覆盖规格**：`technical-spec/Spec.md`
  问题 4（4.2 既有 App 静态资产 CSP 同步放行）；`technical-spec/Supplemental.md`
  补充问题 9（9.3 既有静态资产 CSP 精准扩展）。
- **目标模块**：`apps/cli/src/daemon-static-assets.ts`（`buildStaticAssetCsp`）。

## 前置条件与测试数据

准备有效端口 `port = 43210`、有效 canonical CIDv1 `validCid`（由真实 `CID`
生成），以及 `hostHeader` 变体：

- `"127.0.0.1:43210"`；
- `"localhost:43210"`；
- 异常参数组合：`port = undefined`、`port = 0`、`port = 70000`、`canonicalCid = "invalid!!cid"`。

## 操作步骤

1. 调用 `buildStaticAssetCsp(43210, "127.0.0.1:43210", validCid)`，按 `;`
   拆分解析每条 CSP 指令。
2. 调用 `buildStaticAssetCsp(43210, "localhost:43210", validCid)`，验证 `origin`
   跟随 `localhost`。
3. 依次使用无效端口或非法 CID 调用 `buildStaticAssetCsp`，检查指令回退。

## 预期结果

1. 当端口与 CID 有效（`127.0.0.1:43210`）时：
   - `img-src` 精确包含
     `data:`、`blob:`、`http://127.0.0.1:43210/ui/r/${validCid}/` 与
     **`http://127.0.0.1:43210/ui/preview/thumbnail/`**；
   - **其余指令零放宽**（绝不包含 `/ui/preview/thumbnail/`）：
     - `default-src 'none'`；
     - `script-src 'unsafe-inline' 'wasm-unsafe-eval' http://127.0.0.1:43210/ui/r/${validCid}/`；
     - `style-src 'unsafe-inline' http://127.0.0.1:43210/ui/r/${validCid}/`；
     - `connect-src http://127.0.0.1:43210/ui/r/${validCid}/`；
     - `frame-src 'none'`、`object-src 'none'`、`base-uri 'none'`、`form-action 'none'`。
2. 当 `hostHeader` 为 `"localhost:43210"` 时，`img-src` 放行
   `http://localhost:43210/ui/preview/thumbnail/`，与 `scopedSource` 同源。
3. 当 `port` 无效或 `canonicalCid` 非法时，`img-src`
   保持安全收紧（不拼出非法 URL，不含 `/ui/preview/thumbnail/`，仅回退至
   `'none'`）。

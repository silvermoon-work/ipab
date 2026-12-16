# 需求规格：将 `/ui/preview/` 的全局 CSP 打洞收敛为会话级按需授权

> Idea：`202612161343bd34`；alias：`preview-csp-on-demand-grant`。
> 触发来源：在排查多快照预览图片被 CSP 拦截问题，并对比新合入的会话级静态资源代理
> `ipab.static`（`/ui/s/`）机制后，确认 `/ui/preview/`
> 应保留为专用预览出口，但不应继续在所有 `/ui/r/` 页面中全局写死 `img-src`
> 放行。

## 问题背景

当前 IPAB Daemon 为 `/ui/r/<cid>/`
静态视图页面生成 CSP 时（`apps/cli/src/daemon-static-assets.ts` 中的
`buildStaticAssetCsp`），会在**所有** `/ui/r/` 页面的 `img-src` 中默认拼接
`/ui/preview/thumbnail/`（及补充后的
`/ui/preview/snapshot/`）前缀，形成事实上的全局权限打洞：

1. **普通 App 无需预览能力却被动获得 `/ui/preview/` 访问放行**：与
   `ipab.static`（`/ui/s/`）通过会话级 `?viewGrant`
   按需动态放行、未声明时零放宽的最小权限模型不一致。
2. **`ipab.static` 无法直接一刀切替代 `/ui/preview/`**：
   - **安全校验与语义边界不同**：`/ui/preview/` 理解 `.bundle.yaml` 与
     `.bundle-preview.yaml`，按 `snapshotId` 路由，负责光栅魔数校验与 Safe
     Static SVG 白名单校验，并为 SVG 下发
     `style-src 'unsafe-inline'; sandbox`；而 `ipab.static`
     是通用原始文件流出口，不做 Safe Static SVG 校验，其 `assets` 档 CSP 为
     `default-src 'none'; sandbox`（会导致带内联 `<style>` 的 SVG 样式失效）。
   - **规模与缓存语义不同**：`/ui/preview/`
     支持单 scope 最高 2,048 个 CID 批量授权、LRU 缓存以及
     `Cache-Control: private, max-age=31536000, immutable` +
     `ETag`/`304`，适合文件浏览器卡片列表与多页快照切换；`ipab.static`
     单会话上限 32 个 mount、持有 run Ownership 防 GC，且响应头为
     `private, no-store`。
   - **暴露粒度不同**：`/ui/preview/` 仅暴露声明的缩略图和指定
     `snapshotId`，不暴露 Bundle 内其他文件。

因此，合理的演进方向不是用 `ipab.static` 替换 `/ui/preview/`，而是**保留
`/ui/preview/` 的专用校验与缓存能力，同时取消其在 `/ui/r/`
中的全局默认 CSP 放行，收敛为与 `ipab.static`
一致的会话级按需授权（`?viewGrant`）**。

## 目标与预期结果

1. **消除 `/ui/r/` 的全局 `/ui/preview/` CSP 打洞**：
   - 未使用预览能力的普通 MCP / Open App 视图页面（`/ui/r/<cid>/`），其
     `img-src` 不再包含 `/ui/preview/thumbnail/` 或 `/ui/preview/snapshot/`。
2. **复用会话级 `?viewGrant` 实现 `/ui/preview/` 按需放行**：
   - 仅对明确需要展示 Bundle 预览的会话（例如 System
     Console 及后续声明或启用预览能力的 App 会话），通过会话级 `?viewGrant` 在
     `img-src` 中按需放行 `/ui/preview/thumbnail/` 与
     `/ui/preview/snapshot/`（同时兼容 `127.0.0.1` 与 `localhost` loopback
     origin）。
3. **保持 `/ui/preview/` 既有安全校验、配额与缓存语义不变**：
   - 保留 `PreviewThumbnailRegistry` 的 scope 授权与撤销机制、2,048
     CID 规模、Safe Static SVG 校验、安全响应头及 `immutable`/`ETag`/`304`
     缓存行为。
4. **保持其余 CSP 指令零放宽**：
   - `default-src`、`script-src`、`style-src`、`connect-src`、`frame-src`、`object-src`、`base-uri`、`form-action`
     不因预览授权产生任何额外放宽。

## 范围与非目标

### 包含范围

- `apps/cli` 中 `/ui/r/` 视图 CSP 策略与 `viewGrant` 授权模型对 `/ui/preview/`
  的按需放行改造；
- System Console（及使用预览协议的宿主会话）在启动与视图加载时获取预览
  `viewGrant` 的衔接；
- 对应单元测试与回归测试覆盖（普通 App 零打洞、授权会话正常加载 thumbnail/snapshot、非法 port/CID 与撤销后拒绝）。

### 非目标

- 不以 `ipab.static`（`/ui/s/`）替代 `/ui/preview/thumbnail/` 或
  `/ui/preview/snapshot/` 端点；
- 不放宽 `ipab.static` 的 `assets` 档 CSP 或改变其 32 mount / `no-store` 语义；
- 不改动 `.bundle-preview.yaml` 协议格式或存量 Bundle CID。

## 验收标准

1. **普通 App 零打洞**：未申请/未启用预览授权的普通 `/ui/r/<cid>/` 视图响应头
   `Content-Security-Policy` 中不再出现 `/ui/preview/` 前缀。
2. **授权会话按需放行**：System Console 等获授权会话的 `/ui/r/<cid>/` 视图通过
   `?viewGrant` 在 `img-src` 中准确放行 `/ui/preview/thumbnail/` 与
   `/ui/preview/snapshot/`，其余指令不泄露；`localhost` 与 `127.0.0.1`
   双 loopback origin 均工作正常。
3. **现有预览体验与安全边界无回归**：System
   Console 的卡片缩略图列表与多快照（SVG + PNG）切换、`ETag`/`304`
   缓存、未授权 CID 返回 `403` 及 Safe Static SVG 校验保持通过。
4. **质量门禁通过**：相关单测与仓库根 `pnpm check` 全部通过。

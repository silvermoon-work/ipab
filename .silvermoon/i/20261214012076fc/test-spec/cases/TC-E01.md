# TC-E01：边界入参规范化函数与默认配置展开

> 所属模块：Daemon 嵌入会话管理与 Attach-or-Spawn（入口规范化与 Attach-or-Spawn 解析）
> 建议测试落点：`apps/cli/test/daemon-embed-session.test.ts`、`packages/mcp-apps-sdk/test/embedded-session-host.test.ts`

## 前置条件

1. 已导入
   `apps/cli/src/daemon-embed-session.ts`、`apps/cli/src/daemon-static-assets.ts`
   与 `packages/mcp-apps-sdk/src/embedded-session-types.ts`
   中的全部规范化纯函数与默认常量：
   - `normalizeEmbedSessionOpenRequest`
   - `resolveEmbedSizingPolicy`、`resolveEmbedControlParams`（及
     `DEFAULT_EMBED_AUTO_HEIGHT_SIZING`、`DEFAULT_EMBED_CONTROL_PARAMS`）
   - `resolveEmbedDetachRequest`
   - `resolveEmbedEventsRequest`
   - `resolveEmbedLimitsConfig`（及 `DEFAULT_EMBED_LIMITS_CONFIG`）
   - `resolveStaticAssetCspPolicy`（及 `DEFAULT_STATIC_ASSET_CSP_POLICY`）
2. 本用例为纯函数单元测试，无需启动真实子进程或 HTTP 服务器。

## 测试步骤

1. 分别以最小必填对象 `{ kind: "session", sessionId: "s1" }` 与显式覆盖对象
   `{ kind: "session", sessionId: "s1", viewUri: "ui://note/main", readOnly: true }`
   调用 `normalizeEmbedSessionOpenRequest`。
2. 分别以最小必填对象 `{ kind: "target", target: "ipab://local/notes/a" }`
   与完整覆盖对象
   `{ kind: "target", target: "bafy...", swarm: "team", appCid: "bafyapp", newSession: true, viewUri: "ui://app/v2", readOnly: true }`
   调用 `normalizeEmbedSessionOpenRequest`。
3. 分别传入
   `undefined`、`{ sizing: { mode: "auto-height", minHeight: 200 }, theme: "dark" }`
   与
   `{ sizing: { mode: "fixed", height: 520, width: { kind: "fixed", px: 640 } }, displayMode: "fullscreen", readOnly: true }`
   调用 `resolveEmbedControlParams`。
4. 分别以默认配置 `limits = resolveEmbedLimitsConfig()` 与自定义覆盖
   `limits = resolveEmbedLimitsConfig({ ephemeralCleanupGraceMs: 2500, eventPollTimeoutMs: 5000 })`
   调用：
   - `resolveEmbedDetachRequest({ embedId: "emb_01" }, limits)`
   - `resolveEmbedDetachRequest({ embedId: "emb_01", dirtyPolicy: "save", graceMs: 0 }, limits)`
   - `resolveEmbedEventsRequest({ embedId: "emb_01" }, limits)`
   - `resolveEmbedEventsRequest({ embedId: "emb_01", afterSeq: 7, timeoutMs: 1000 }, limits)`
5. 分别传入 `undefined`、`{ allowEmbedFrames: true }` 与
   `{ allowEmbedFrames: true, cacheControl: "no-store" }` 调用
   `resolveStaticAssetCspPolicy`。
6. 向 `resolveEmbedSizingPolicy` 传入非法边界值（如
   `mode: "fixed", height: 0`、`height: Number.NaN`、`minHeight: 500, maxHeight: 200`），观测参数校验行为。

## 预期结果

1. `normalizeEmbedSessionOpenRequest`：
   - `kind: "session"` 默认展开为全必填
     `{ kind: "session", sessionId: "s1", viewUri: null, readOnly: false }`；显式覆盖值准确保留，无任何
     `undefined` 字段。
   - `kind: "target"` 默认展开为全必填
     `{ kind: "target", target: "ipab://local/notes/a", swarm: null, appCid: null, newSession: false, viewUri: null, readOnly: false }`；显式覆盖值准确保留。
2. `resolveEmbedControlParams`：
   - 传入 `undefined` 返回与 `DEFAULT_EMBED_CONTROL_PARAMS`
     完全等价的结构：`sizing: { mode: "auto-height", width: { kind: "fill" }, minHeight: 120, maxHeight: 4096, initialHeight: 320 }`、`displayMode: "inline"`、`theme: "system"`、`readOnly: false`。
   - `mode: "fixed"` 分支返回
     `{ mode: "fixed", width: { kind: "fixed", px: 640 }, height: 520 }`，不包含
     `auto-height` 专属的 `minHeight`/`maxHeight`/`initialHeight` 字段。
3. `resolveEmbedLimitsConfig()`
   返回全部 9 个必填数值字段并严格匹配默认值：`maxEmbedDepth: 1`、`maxEmbedsPerParent: 4`、`ephemeralCleanupGraceMs: 1500`、`httpMountTimeoutMs: 3000`、`initHandshakeTimeoutMs: 8000`、`eventPollTimeoutMs: 20000`、`maxDiscreteEventsPerEmbed: 32`、`surfaceTokenTtlMs: 900000`、`maxAutoHeightPx: 8192`。
4. `resolveEmbedDetachRequest` 默认返回
   `{ embedId: "emb_01", dirtyPolicy: "keep-detached", graceMs: limits.ephemeralCleanupGraceMs }`，显式
   `graceMs: 0` 原样保留；`resolveEmbedEventsRequest` 默认返回
   `{ embedId: "emb_01", afterSeq: 0, timeoutMs: limits.eventPollTimeoutMs }`。
5. `resolveStaticAssetCspPolicy`：
   - 无入参时返回
     `{ allowEmbedFrames: false, cacheControl: "public, max-age=31536000, immutable" }`。
   - 仅传 `{ allowEmbedFrames: true }` 时，`cacheControl` 自动切换为
     `"private, no-cache"`。
   - 显式传入 `cacheControl: "no-store"` 时以显式覆盖为准。
6. 所有规范化结果均无 `undefined`
   值；非法尺寸输入被确定性拒绝抛出明确校验错误或被安全归一化而不产生 `NaN`
   / 负高度 / 倒挂区间。

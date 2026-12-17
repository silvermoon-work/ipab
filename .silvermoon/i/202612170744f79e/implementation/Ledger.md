# 实现记录（Ledger）：普通 App 默认支持受限子会话嵌入

> Idea：`202612170744f79e`（`default-session-embed`）；阶段：`implementation`。

## 实现内容（做了哪些东西）

实现 commit：`c66b5adf7c2142eaf97bddedab84da3ffbf1a96e`（`feat(cli): enable ordinary app session.embed by default and remove allowlist`）。

1. **删除能力声明与白名单模块**：
   - 删除 `apps/cli/src/app-capabilities.ts`。
2. **默认开放普通 App 的 `scoped-app` 嵌入能力并保留特权隔离**：
   - `apps/cli/src/daemon-api.ts`：移除 `embedPolicy`、`snapshotEmbedPolicy` 与
     `resolveEmbedGrant`；普通 App 在 `prepareRun` 时默认授予
     `IPAB_EMBED_CAPABILITY`（`consoleGrant ? [] : [IPAB_EMBED_CAPABILITY]`）；完整保留
     `builtin://console` 的
     `consoleGrant`、`systemConsole.assertEmbedAuthorized`、`isRunEmbedCapable`、`resolveScopedTarget`
     与 `openChannel` 边界校验。
   - `apps/cli/src/cli-daemon.ts`、`apps/cli/src/daemon-session-registry.ts`：移除子进程环境中过时的
     `IPAB_SESSION_EMBED_ALLOWLIST: undefined` 剥离逻辑。
3. **移除构建声明与目录字段**：
   - `apps/cli/src/app-authoring.ts`：移除 `ipab.yaml` 顶层 `capabilities` 与
     `resources/ipab-capabilities.v1.json` 生成/冲突拦截，保留
     `discovery.capabilities`。
   - `apps/cli/src/space.ts`：移除 `LoadedApp` 与 `ValidatedAppCache`
     中的能力声明字段（兼容加载包含旧 `resources/ipab-capabilities.v1.json`
     的既有 Bundle）。
   - `apps/cli/src/swarm-directory.ts`：移除 `CachedAppStaticInfo` 与
     `AppInspectResult` 中的 `embedCapability` 字段。
4. **同步更新文档**：
   - 更新
     `docs/open-app.md`、`docs/reference.md`、`docs/static-content-proxy.md`、`README.md`、`SECURITY.md`。

## 测试用例变更记录

- 新增：
  - `apps/cli/test/daemon-static-content.test.ts`：新增 TC-06，验证启动期默认
    `allowEmbedFrames` 与 `ipab.static` 文档模式 CSP/缓存联动及关闭吊销。
  - `apps/cli/test/daemon-api.test.ts`：新增默认可用
    `ipab.embed/v1`、App 升级新 CID 免重启持续可用、旧声明 Bundle 兼容加载与
    `CHANNEL_FORBIDDEN` 边界用例（TC-01、TC-02、TC-08）。
- 修改：
  - `apps/cli/test/app-authoring-prebuild.test.ts`（TC-07：拒绝顶层
    `capabilities`、保留 `discovery.capabilities`、不生成
    `ipab-capabilities.v1.json`）。
  - `apps/cli/test/swarm-directory.test.ts`（TC-08：断言 `app inspect` 不再包含
    `embedCapability`）。
  - `apps/cli/test/bundle-startup-perf.test.ts`（TC-01/TC-08：移除
    `capabilityDeclaration` 缓存断言与 TC-13
    E2E 中的白名单环境变量和声明文件）。
  - `apps/cli/test/cli-daemon-branches.test.ts`（TC-09：移除
    `IPAB_SESSION_EMBED_ALLOWLIST` 环境变量桩与断言）。
  - `apps/cli/test/qa-track3-boundaries.test.ts`（TC-03/TC-04：移除旧白名单策略用例，保留
    `builtin://console` 隔离、防提权、`EMBED_FORBIDDEN` 与成环/回收校验）。
- 删除：
  - `apps/cli/test/app-capabilities.test.ts`（对应已删除的
    `app-capabilities.ts`）。
- 提交 commit：`c66b5adf7c2142eaf97bddedab84da3ffbf1a96e`

## 验证记录（验了哪些东西）

- `pnpm build`：7/7 包构建通过。
- `pnpm typecheck`：13/13 任务通过。
- `pnpm lint`：`eslint . --max-warnings=0` 通过。
- `pnpm format-check`：全部代码、测试与文档（含
  `.silvermoon/i/202612170744f79e/`）通过。
- 定向测试（11 个测试套件）：`app-authoring-prebuild.test.ts`、`swarm-directory.test.ts`、`daemon-api.test.ts`、`daemon-embed-session.test.ts`、`daemon-embed-http.test.ts`、`daemon-static-assets.test.ts`、`daemon-static-content.test.ts`、`qa-track3-boundaries.test.ts`、`cli-daemon-branches.test.ts`、`system-console.test.ts`、`bundle-startup-perf.test.ts`
  全部通过（264+ 用例全绿）。
- 根级 `pnpm check`：6 个依赖包
  `test-ci`、`format-check`、`build`、`check-static`、`lint`
  全部通过；`@ipab/cli:test-ci` 1,021/1,022 通过，唯一超时项为无关既有测试
  `test/swarm-discovery-mcp.test.ts`（5000ms 默认超时在并发下抖动，单跑
  `vitest run test/swarm-discovery-mcp.test.ts` 3/3 通过）。

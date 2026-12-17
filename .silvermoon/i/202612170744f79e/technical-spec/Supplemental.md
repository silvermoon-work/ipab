# 补充设计：代码清理清单与测试 / 文档同步方案

> Idea：`202612170744f79e`（`default-session-embed`）；阶段：`technical-spec`。
> 与同目录 [Spec.md](./Spec.md) 配套使用。本文件逐条回答 `research-scope/Spec.md` 中标记为 `[ ]` 的 2 个 Agent 补充调研问题。

---

## 补充问题 1：`DaemonService`、`SessionRegistry`、`ContextHandler`、`ValidatedAppCache` 及周边模块中残留白名单与声明状态的完整清理清单

经全仓 `grep` 与逐文件核查，`apps/cli/src/app-capabilities.ts` 中全部导出符号（`capabilityResource`、`AppCapabilityDeclaration`、`buildCapabilityDeclaration`、`readCapabilityDeclaration`、`snapshotEmbedPolicy`、`resolveEmbedGrant`）均仅服务于 `session.embed` 声明与 `IPAB_SESSION_EMBED_ALLOWLIST` 白名单，无其他消费方，可整文件删除。

### 逐文件清理计划（`apps/cli/src/`）

| 文件 | 变更类型 | 具体清理与调整内容 |
| --- | --- | --- |
| `apps/cli/src/app-capabilities.ts` | **删除** | 整文件移除（声明生成/读取、`IPAB_SESSION_EMBED_ALLOWLIST` 解析/快照/告警/核准）。 |
| `apps/cli/src/app-authoring.ts` | **修改** | 1. 移除 `./app-capabilities.js` 导入；<br>2. 从 `config` 顶层允许键白名单移除 `"capabilities"`，同步更新 `HostError` 提示文案；<br>3. 移除 `capabilityDeclaration` 生成、`config.resources` 与 `capabilityResource` 冲突检查以及写出 `resources/ipab-capabilities.v1.json` 的分支。 |
| `apps/cli/src/space.ts` | **修改** | 1. 移除 `./app-capabilities.js` 导入；<br>2. `LoadedApp` 移除 `capabilityDeclaration` 字段，`loadApp` 不再调用 `readCapabilityDeclaration`；<br>3. `CachedValidatedApp` 移除 `capabilityStatus`、`capabilityRequested`，`ValidatedAppCache.cloneResult` / `put` / `load` 同步清理。 |
| `apps/cli/src/swarm-directory.ts` | **修改** | 1. 移除 `./app-capabilities.js` 导入；<br>2. `AppInspectResult["app"]`、`CachedAppStaticInfo` 移除 `embedCapability` 字段；<br>3. `decodeAppStatic` 移除 `readCapabilityDeclaration` 调用与 `embedCapability` 赋值，`inspectApp` 构造返回对象时移除 `embedCapability`。 |
| `apps/cli/src/daemon-api.ts` | **修改** | 1. 移除 `./app-capabilities.js` 导入；<br>2. `DaemonService` 移除 `private readonly embedPolicy: NodeJS.ProcessEnv` 字段与构造函数中的 `snapshotEmbedPolicy(env)`；<br>3. `prepareRun` 移除 `resolveEmbedGrant(...)` 与 `[session.embed]` 策略决策审计日志，将 `ContextHandler` 的 `grantedCapabilities` 改为 `new Set(consoleGrant ? [] : [IPAB_EMBED_CAPABILITY])`；<br>4. 保留 `isRunEmbedCapable`、`resolveScopedTarget`、`handleChannelOpen` 中的活跃 run 与 `grantedCapabilities.has(IPAB_EMBED_CAPABILITY)` 校验以及 `consoleGrant` / `consoleHandlers` 全部逻辑。 |
| `apps/cli/src/daemon-session-registry.ts` | **修改** | 1. 子进程 `spawnFn` 启动参数（约 L2039）移除 `IPAB_SESSION_EMBED_ALLOWLIST: undefined` 剥离（直接传 `process.env` 或保留既有环境配置）；<br>2. 保留 `isSessionEmbedCapable`、`isRunEmbedCapableFn`、`resolveViewFramePath`、`resolveViewGrant`、`registerInlineAssetHtml`、`createEmbedChannel`、`endEmbedScope` 等运行时机制不变。 |
| `apps/cli/src/cli-daemon.ts` | **修改** | CLI 桥接启动子进程（约 L1144）移除 `IPAB_SESSION_EMBED_ALLOWLIST: undefined` 剥离。 |
| `apps/cli/src/ipc.ts` | **保持不变** | `ContextHandler` / `ContextServer` 的 `grantedCapabilities`、`KernelChannelHandler.requiredCapability` 与 `consoleEmbed*` 特权守卫均保持通用原样。 |
| `apps/cli/src/system-console.ts` | **保持不变** | `ConsoleGrant`、`consolePermissions`（含 `"session.embed"`）与 `assertEmbedAuthorized` 保持原样。 |
| `apps/cli/src/daemon-embed-session.ts` | **保持不变** | `IPAB_EMBED_CAPABILITY`、`scoped-app` / `privileged-console` 双路径与全部运行时安全边界保持原样。 |
| `apps/cli/src/daemon-static-assets.ts` | **保持不变** | `allowEmbedFrames`、`/ui/r/` 回环 `frame-src`、裸路径 `immutable` + `frame-src 'none'`、非法 `?viewGrant=` 返回 `404` + `no-store` 逻辑保持原样。 |

---

## 补充问题 2：既有测试与文档的同步调整方案

### 1. 测试调整清单（`apps/cli/test/`）

| 测试文件 | 变更类型 | 调整内容 |
| --- | --- | --- |
| `apps/cli/test/app-capabilities.test.ts` | **删除** | 整文件移除（专门测试已删除的 `app-capabilities.ts`）。 |
| `apps/cli/test/app-authoring-prebuild.test.ts` | **修改** | 移除 `capabilities: ["session.embed"]` 生成 `resources/ipab-capabilities.v1.json` 及资源名冲突测试；改为断言 `ipab.yaml` 顶层包含 `capabilities` 时按未知字段被拒绝（同时确认 `discovery.capabilities` 仍正常通过）。 |
| `apps/cli/test/swarm-directory.test.ts` | **修改** | 移除测试 fixture 中的 `embedCapability` 选项与 `resources/ipab-capabilities.v1.json` 写入，移除 `expect(appInspect.app.embedCapability).toBe("declared")` 断言（可断言 `embedCapability` 不存在）。 |
| `apps/cli/test/daemon-api.test.ts` | **修改** | 1. 移除测试 Bundle 中的 `resources/ipab-capabilities.v1.json` 与 `IPAB_SESSION_EMBED_ALLOWLIST` 环境变量设置；<br>2. 验证普通 App 在零声明、零白名单下直接 `channelOpen("ipab.embed/v1")` 并完成 `open` → `rpc` → `events` → `detach` 全流程，run 结束后 `isSessionEmbedCapable(run)` 变为 `false`；<br>3. 验证普通 App 升级产生新 CID 后无需重启 Daemon 仍可直接嵌入；<br>4. 验证普通 App 仍无法调用 `console.*` 或 `kind: "session"`。 |
| `apps/cli/test/qa-track3-boundaries.test.ts` | **修改** | 1. 移除 `app-capabilities.js` 导入以及白名单撤销/CID 升级失效用例；<br>2. 保留并强化核心安全边界用例：普通 App（默认拥有 `IPAB_EMBED_CAPABILITY`）仍无法提权到 `console.*` / `kind: "session"`，防自嵌入、防环、越权 Swarm、超配额、显式传入空 `grantedCapabilities` 时 `ContextServer` 仍按 `CHANNEL_FORBIDDEN` 拒绝。 |
| `apps/cli/test/bundle-startup-perf.test.ts` | **修改** | 1. `ValidatedAppCache` 单元测试移除 `capabilityDeclaration` 字段及防篡改断言（保留 `supportedSchemas` 与 `source` 隔离断言）；<br>2. `TC-13` 端到端回归测试移除 `resources/ipab-capabilities.v1.json` 与 `IPAB_SESSION_EMBED_ALLOWLIST`，验证普通第三方容器 App 默认冷启动完成 `embed_open` → `embed_rpc` → `save` → `retainedBundleCid` 回读及超时 vs 吊销区分。 |
| `apps/cli/test/cli-daemon-branches.test.ts` | **修改** | 移除 `TC-06` 中 `vi.stubEnv("IPAB_SESSION_EMBED_ALLOWLIST", ...)` 与子进程内 `assert.equal(process.env.IPAB_SESSION_EMBED_ALLOWLIST, undefined)` 断言。 |
| `apps/cli/test/daemon-static-content.test.ts` | **补充** | 既有 `setupHarness()` 未传入 `isRunEmbedCapable`，非嵌入路径单元测试继续通过；补充 1 条联动用例，验证在 `isRunEmbedCapable: () => true`（普通 App 默认态）下打开/关闭 `ipab.static`（`document` 模式）时，`viewGrant` 正确组合 `allowEmbedFrames: true` 与 `/ui/s/<token>/d/`，关闭 `ipab.static` 后吊销旧票据并仅保留 `/ui/r/` 放行（不含 `/ui/s/`）。 |
| `apps/cli/test/daemon-embed-session.test.ts` / `daemon-embed-http.test.ts` / `daemon-static-assets.test.ts` / `system-console.test.ts` / `session-notes.test.ts` | **复核保持** | 这些测试直接验证 `ContextServer` 的 `requiredCapability` 机制、`/ui/r/` CSP 策略、裸路径 `immutable` + `frame-src 'none'`、非法 `?viewGrant=` 返回 `404` 及 `builtin://console` 的 `session.embed` 特权隔离，预期全部保持通过。 |

### 2. 文档更新清单

| 文档 | 更新内容 |
| --- | --- |
| `docs/open-app.md` | 更新 `## Embedding child Sessions` 章节：说明普通 App 默认具备受限 `scoped-app` 子会话嵌入能力，无需在 `ipab.yaml` 中声明 `capabilities: [session.embed]` 或配置 `IPAB_SESSION_EMBED_ALLOWLIST`、升级新 CID 无需重启 Daemon；保留运行时安全边界说明与 `builtin://console` 内部权限表（强调 Console 的 `session.embed` 独立特权）。 |
| `docs/reference.md` | 移除 `ipab.yaml` 示例中的 `# capabilities: [session.embed]` 注释与整段 `capabilities` / `resources/ipab-capabilities.v1.json` / `IPAB_SESSION_EMBED_ALLOWLIST` 构建说明；明确 `ipab.yaml` 顶层不再接受 `capabilities` 字段，普通 App 默认可用 `ipab.embed/v1`。 |
| `README.md` | 将普通 Open App 嵌入子会话条目更新为默认开放受限 `scoped-app` 嵌入（无需白名单或重启 Daemon），强调运行时安全边界及不授予系统控制台权限。 |
| `SECURITY.md` | 更新安全边界说明：移除 `capabilities: [session.embed]` 与 `IPAB_SESSION_EMBED_ALLOWLIST` 门禁描述，改为准确阐述 `scoped-app` 的运行时约束与 `builtin://console` 特权隔离边界。 |
| `docs/static-content-proxy.md` | 更新 3.3 节中关于 `/ui/r/` `viewGrant` 联动的措辞：说明裸 `/ui/r/<cid>/...` 仍保持 `immutable` 与 `frame-src 'none'`，普通活跃会话因默认具备 `allowEmbedFrames` 会携带 `?viewGrant=`（`private, no-cache`），启用 `ipab.static` 时升级为 `private, no-store` 并按需追加 `/ui/s/<token>/[ad]/`；二者仍彼此独立、互不提权。 |
| `skills/ipab/references/USAGE.md` | 核查确认：仅包含 `discovery.capabilities` 说明，无 `session.embed` / `IPAB_SESSION_EMBED_ALLOWLIST` 残留，无需修改（若后续发现相关提及则同步清理）。 |

### 3. 验收验证命令

实施完成后按以下顺序验证：
1. 针对性 Vitest 套件（`app-authoring-prebuild`、`swarm-directory`、`daemon-api`、`daemon-embed-session`、`daemon-embed-http`、`daemon-static-assets`、`daemon-static-content`、`qa-track3-boundaries`、`cli-daemon-branches`、`system-console`、`bundle-startup-perf`）；
2. 仓库根级检查（`typecheck`、`lint`、`format-check`、`test`、`build` 等）。


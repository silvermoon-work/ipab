# 实现记录（Ledger）：System Console 回归普通 App（移除 `builtin://console` 与 `builtin://<app>`，支持裸 `<name>` 解析）

> Idea：`202612171222c1f3`（`console-as-normal-app`）；阶段：`implementation`。

## 实现内容（做了哪些东西）

实现 commit：`f6a37cfe5ede58614b355365ac874817248bb3e1`（`feat(cli): return System Console to ipab/apps, remove builtin://<app>, and add bare App short-name resolution`，共 64 个文件变更，+4,072
/ -1,643 行）。

1. **`builtin://` 命名空间收敛与废弃基础设施清理**：
   - 删除 `apps/cli/src/builtin-apps.ts`。
   - `apps/cli/src/builtin-uri.ts`：将 `BuiltinUri` 收敛为仅支持
     `kind: "schema"`，移除 `formatBuiltinAppUri`，保留
     `builtin://schema/node-app.v1` 与
     `builtin://schema/project-template.v1`；所有 `builtin://<app>`（含
     `builtin://console`）及非法 `builtin:` URI 统一抛出 `INVALID_BUILTIN_URI`
     并给出裸 App 名引导。
   - `apps/cli/src/builtins.ts`：精简
     `BuiltinContentSnapshot`，仅暴露内核 Schema 块（`blocks`）。
   - `apps/cli/src/app-definition.ts`、`apps/cli/src/state.ts`、`apps/cli/src/swarm.ts`、`apps/cli/src/hub-cli.ts`：移除
     `State` 构造函数的 `builtins` 参数及 `builtinApps()`／`builtinApp()`
     方法，`State.resolve()` 仅保留内置 Schema URI 解析并更新调用点。
   - `apps/cli/src/swarm-directory.ts`、`apps/cli/src/daemon-client.ts`：移除绑定检视与解析返回模型中的
     `builtinDefault` 字段及选项。

2. **统一 App 引用分类与全入口裸 `<name>` 解析**：
   - 新增 `apps/cli/src/app-reference.ts`：提供 7 级词法分类器
     `classifyAppReference`（`builtin` → `ipab-uri` → `ipfs-cid` → `cid` →
     `explicit-local-path` → `bare-app-name` →
     `invalid`）、`isExplicitLocalAppPath`、`rejectBuiltinAppReference` 与
     `invalidAppReferenceError`，并将纯函数 `validateAppName` 从
     `apps/cli/src/swarm.ts` 迁入（`swarm.ts`
     改为 re-export），避免轻量 CLI 命令加载重依赖。
   - `apps/cli/src/cli-daemon.ts`：新增
     `prepareCliAppReference`，保留裸 App 短名语义，仅在 CLI
     cwd 存在同名普通非符号链接目录时附带
     `appLocalFallbackPath`，防止同名本地目录劫持已安装的 `ipab/apps/<name>`。
   - `apps/cli/src/cli.ts`、`apps/cli/src/daemon-protocol.ts`、`apps/cli/src/daemon-client.ts`、`apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/daemon-api.ts`：在协议与客户端透传
     `appLocalFallbackPath`，并在 `DaemonService` 实现 `resolveAppReference` 与
     `lookupBareAppInSwarm`，统一覆盖 CLI／HTTP／MCP 的启动（`exec`／`open`）、目录（`app inspect`／`app set`）与绑定（`binding set`）入口；支持自定义
     `meta.appPath`；MCP 与 `app_set` 严格隔离 Daemon cwd。

3. **Swarm 作用域、目标 URI 优先与 `local` 启动回退**：
   - 在
     `apps/cli/src/daemon-api.ts`、`apps/cli/src/daemon-mcp.ts`、`apps/cli/src/daemon-client.ts`、`apps/cli/src/daemon-session-registry.ts`
     与 `apps/cli/src/cli.ts` 引入 `swarmExplicit` 标记与
     `resolveDefaultLaunchSwarmRef()`。
   - 目录与绑定类命令严格限定于目标 Swarm，绝不跨 Swarm 回退；启动类命令在未显式指定
     `--swarm`／`swarm` 时优先查询目标 Swarm（含
     `open ipab://<hub>/... --app <name>`
     时目标 URI 嵌入 Swarm 优先），未命中时回退至 `local`
     Swarm 并兼容单例会话复用；显式指定 `--swarm`／`swarm`（或直接 HTTP 请求带
     `swarm` 且省略 `swarmExplicit`）严格拒绝回退。
   - 缩小 `lookupBareAppInSwarm` 中的 `NOT_FOUND` 捕获范围至路径解析阶段，确保
     `bridgeCidToStore` 缺块 `NOT_FOUND`
     及 Hub 认证／网络故障如实传播而非静默回退 `local`。
   - 保持 `resolveMcpSwarmRef()` 对省略 `swarm`
     参数的 MCP 目录／绑定工具维持确定性 `local` 一致性。

4. **System Console 特权信任锚与去哨兵嵌入图防护**：
   - `apps/cli/src/system-console.ts`、`apps/cli/src/system-console-sessions.ts`：以
     `currentConfiguredConsoleCid`（基于 `console.cid`／`IPAB_CONSOLE_CID`
     的精确 CID 匹配）作为唯一特权信任锚，移除 `builtinApps` 端口与
     `LocalBundleMetaResolver` 内建分支。
   - `apps/cli/src/daemon-embed-session.ts`：删除 `BUILTIN_CONSOLE_URI`
     导出与字符串哨兵，改用 `getConfiguredConsoleCid()` 与模块私有
     `CONFIGURED_CONSOLE_IDENTITY` Symbol（通过
     `embedAppIdentity`）阻止普通 App 嵌入已配置 Console
     CID 及 Console 直接／间接成环嵌入。
   - `apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/daemon-api.ts`：接入
     `getConfiguredConsoleCid`／`currentConfiguredConsoleCid`，保证未配置
     `console.cid` 时 `console` 按无特权普通 App 启动，且篡改
     `ipab/apps/console` 绝不提权。

5. **`ipab doctor` 8 态检查矩阵、CLI Help、MCP 工具定义与桥接**：
   - `apps/cli/src/doctor.ts`：新增
     `inspectLocalSwarmConsoleApp`（读取本地 Swarm `meta.appPath` 与
     `ipab/apps/console`），完整实现 `system-console`
     8 态检查矩阵（未配置未安装、未配置已安装、已配置缺块、已配置且一致、已配置且有块未注册短名、已配置与已安装不一致、检查异常降级、本地状态不可用
     `not-checked`）与引导文案。
   - `apps/cli/src/cli-spec.ts`：清理根帮助与各子命令帮助中的 `builtin://<app>`
     残留，保留 `builtin://schema/*` 并更新示例为裸短名 `console`。
   - `apps/cli/src/daemon-mcp.ts`：更新
     `bundle_inspect`、`session_open`、`session_exec`、`daemon_status`、`app_inspect`、`app_set`、`binding_set`
     描述并透传 `swarmExplicit`。
   - `apps/cli/src/mcp-bridge.ts`：移除过时的 `app_associate`，补齐
     `app_inspect`、`binding_list`、`binding_inspect`、`binding_resolve`（只读）及
     `app_set`、`app_rm`、`binding_set`、`binding_rm`（写操作）分类。

6. **文档与 Agent Skill 更新**：
   - 同步更新
     `README.md`、`apps/cli/README.md`、`docs/agent-project.md`、`docs/open-app.md`、`docs/reference.md`、`skills/ipab/references/USAGE.md`。

## 测试用例变更记录

提交 commit：`f6a37cfe5ede58614b355365ac874817248bb3e1`（共变更 36 个测试文件，+2,336
/ -579 行）。

- **新增**：
  - `apps/cli/test/app-reference.test.ts`：覆盖 7 级词法分类（`AR-01`、`AR-02`）、`prepareCliAppReference`
    防劫持契约（`AR-07`、`AR-09`）、CLI／MCP 全入口裸短名解析、自定义
    `meta.appPath`、cwd 隔离与
    `NOT_FOUND`（`AR-03`、`AR-04`、`AR-05`、`AR-07`–`AR-10`），以及评审补充的 MCP
    `app_set` cwd 隔离与 CLI／MCP `app set ipfs://<CID>` 回归测试。
- **重构与核心扩充**：
  - `apps/cli/test/builtin-apps.test.ts`：重构移除旧内建 App 打包校验，改为完整覆盖
    `BU-01`–`BU-06`（内置 Schema 保留、`builtin://console` 与 `builtin://<app>`
    拒绝、`builtin-apps.ts` 移除及 CLI／MCP／非 App 入口拒绝）。
  - `apps/cli/test/daemon-hub.test.ts`：新增 `SW-01`–`SW-05`
    集成用例，覆盖 Swarm 作用域、默认 Swarm 非 `local` 时的 `local`
    回退与单例复用、显式 Swarm 拒绝回退、Hub 故障隔离，以及评审补充的 Hub
    `bridgeCidToStore` 缺块 `NOT_FOUND` 传播与
    `open ipab://<hub>/... --app <name>` 目标 URI
    Swarm 优先回归测试；同时断言绑定解析不含 `builtinDefault`（`BU-07`）。
  - `apps/cli/test/system-console.test.ts`：重构覆盖
    `CS-01`–`CS-03`（`console.cid` 精确 CID 信任锚、未配置时无特权启动、篡改
    `ipab/apps/console` 零提权）及 `builtin://console` 拒绝。
  - `apps/cli/test/daemon-embed-session.test.ts`、`apps/cli/test/daemon-embed-session-boundaries.test.ts`：新增
    `CS-04`、`CS-05`（移除 `BUILTIN_CONSOLE_URI`
    哨兵、普通 App 禁止通过 CID／`ipab://`／裸名 `console` 嵌入已配置 Console
    CID、`Console → AppA → Console` 间接成环阻断）。
  - `apps/cli/test/doctor.test.ts`：新增 `DR-01`–`DR-06` 覆盖 `system-console`
    全部 8 个诊断矩阵状态。
  - `apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/mcp-bridge.test.ts`：新增
    `DR-07`（CLI 帮助与 MCP 工具描述无 `builtin://<app>` 残留、保留
    `builtin://schema/*`、`mcp-bridge` 移除 `app_associate`
    并准确区分 App／Binding 读写工具）。
  - `apps/cli/test/console-singleton-session.test.ts`、`apps/cli/test/swarm-directory.test.ts`、`apps/cli/test/cli-daemon-branches.test.ts`、`apps/cli/test/qa-round2-contracts.test.ts`：分别适配并验证
    `AR-06`（裸短名与 CID／URI 单例会话复用）、`BU-07`（移除
    `builtinDefault`）、`BU-05`／`BU-06`（拒绝 `builtin://console`）。
- **其他适配测试文件**（共 22 个，适配 `State` 构造签名移除 `builtins`
  参数、`getConfiguredConsoleCid`／`currentConfiguredConsoleCid` 命名及
  `builtin://console` → 裸名 `console`／`ipab://`）：
  - `apps/cli/test/app-sdk-abi.test.ts`、`apps/cli/test/app-sdk-channel-e2e.test.ts`、`apps/cli/test/cli-guards-unit.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`、`apps/cli/test/context.test.ts`、`apps/cli/test/daemon-api.test.ts`、`apps/cli/test/daemon-embed-http.test.ts`、`apps/cli/test/daemon-process.test.ts`、`apps/cli/test/daemon-session-registry-branches.test.ts`、`apps/cli/test/daemon-session-registry.test.ts`、`apps/cli/test/daemon-static-assets.test.ts`、`apps/cli/test/doctor-storage.test.ts`、`apps/cli/test/hub-cli-branches.test.ts`、`apps/cli/test/local-swarm.test.ts`、`apps/cli/test/management.test.ts`、`apps/cli/test/open.test.ts`、`apps/cli/test/qa-track3-boundaries.test.ts`、`apps/cli/test/runtime.test.ts`、`apps/cli/test/session-notes.test.ts`、`apps/cli/test/swarm-discovery-cli.test.ts`、`apps/cli/test/swarm-workflow-harness.ts`、`apps/cli/test/template-bundles.test.ts`。
- **删除**：无独立删除的测试文件（原 `apps/cli/test/builtin-apps.test.ts` 与
  `apps/cli/test/system-console.test.ts` 中的旧内建 App 用例已就地重构替换）。

### `test-spec` 自动化用例覆盖映射（34/34 + 4 项评审回归）

| 用例编号                         | 覆盖测试文件                                                                                                                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BU-01`–`BU-04`                  | `apps/cli/test/builtin-apps.test.ts`、`apps/cli/test/template-bundles.test.ts`                                                                                                                                           |
| `BU-05`、`BU-06`                 | `apps/cli/test/builtin-apps.test.ts`、`apps/cli/test/cli-daemon-branches.test.ts`、`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/qa-round2-contracts.test.ts`                                                     |
| `BU-07`                          | `apps/cli/test/app-reference.test.ts`、`apps/cli/test/swarm-directory.test.ts`、`apps/cli/test/daemon-hub.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`                                                        |
| `AR-01`、`AR-02`                 | `apps/cli/test/app-reference.test.ts`                                                                                                                                                                                    |
| `AR-03`–`AR-05`、`AR-07`–`AR-10` | `apps/cli/test/app-reference.test.ts`                                                                                                                                                                                    |
| `AR-06`                          | `apps/cli/test/console-singleton-session.test.ts`、`apps/cli/test/daemon-hub.test.ts`                                                                                                                                    |
| `SW-01`–`SW-05`                  | `apps/cli/test/daemon-hub.test.ts`                                                                                                                                                                                       |
| `CS-01`–`CS-03`                  | `apps/cli/test/system-console.test.ts`                                                                                                                                                                                   |
| `CS-04`、`CS-05`                 | `apps/cli/test/daemon-embed-session.test.ts`、`apps/cli/test/daemon-embed-session-boundaries.test.ts`                                                                                                                    |
| `DR-01`–`DR-06`                  | `apps/cli/test/doctor.test.ts`                                                                                                                                                                                           |
| `DR-07`                          | `apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/mcp-bridge.test.ts`                                                                                                       |
| 评审回归（4 项）                 | `apps/cli/test/app-reference.test.ts`（MCP `app_set` cwd 隔离、`app set ipfs://<CID>`）、`apps/cli/test/daemon-hub.test.ts`（Hub `bridgeCidToStore` 缺块传播、`open ipab://<hub>/... --app <name>` 目标 URI Swarm 优先） |

## 验证记录（验了哪些东西）

1. **代码评审（`code-review` sub-agent）与修复**：
   - 共发现 6 项问题并全部完成修复与回归验证，包括：MCP `app_set`
     cwd 隔离、`app set` 接受 `ipfs://<CID>`、缩小 `lookupBareAppInSwarm`
     catch 避免 `bridgeCidToStore`
     缺块误回退、`open ipab://<hub>/... --app <name>` 目标 URI
     Swarm 优先、轻量命令解耦 `validateAppName`，以及还原 4 个无关测试改动。
2. **定向 9 套件自动化测试**（`vitest run --config ../../vitest.config.ts`）：
   - 结果：**9/9 文件通过，234/234 用例通过**（退出码 `0`）。
3. **仓库根级全量 `pnpm check`**：
   - 完整执行
     `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`，覆盖全部
     **7 个 workspace 包、14/14 Turbo 任务**；
   - `@ipab/cli:test-ci`：**95 passed / 14 skipped**，**1,039 passed / 499
     skipped**；
   - 结果：全部通过（退出码 `0`）。

# 补充设计：诊断检查、入口文案与文档／测试影响矩阵

> Idea：`202612171222c1f3`；alias：`console-as-normal-app`。
> 基线提交：`4d859b14`。本文档与核心设计 [Spec.md](./Spec.md) 配套，逐条回答
> [research-scope/Spec.md](../research-scope/Spec.md) 中标记为 `[ ]` 的 Q5–Q6。

## 其他补充问题（调研结果）

### Q5：`ipab doctor` 的 `system-console` 检查语义与引导文案

#### 现状定位（`apps/cli/src/doctor.ts:868-922`）

当前 `doctor.ts` 仅检查 `console.cid` 配置项与
`join(storeConfig.dataDir, "blocks", canonicalCid)` 文件是否存在，引导文案仍建议
`ipab bundle import ./app.console.car` +
`ipab config set console.cid <CID>`，未反映 `local` Swarm 的 `ipab/apps/console`
安装状态，也无法发现「`ipab/apps/console` 已安装但与 `console.cid`
不一致」的配置漂移。

#### 新检查逻辑与状态矩阵

沿用 `doctor.ts` 的只读非侵入原则（直接复用已读取的 `stateSnapshot` 中的
`localSwarm.headCid` 与 `storeConfig.dataDir`，不启动 Daemon、不写入状态）：

1. 新增只读辅助函数 `inspectLocalSwarmConsoleApp(blocksDir, headCid, signal)`：
   - 从 `localSwarm.headCid` 的本地块目录中只读解析 `meta.appPath`（默认
     `ipab/apps`）下的 `console` 条目，返回
     `{ installedCid: string | null }`（若 `localSwarm` 缺失或块损坏则优雅返回
     `{ installedCid: null }`，交由已有的 `local-swarm` 检查项报告）。
2. `system-console` 检查项的精确判定矩阵：

| 条件                                                                                                                                         | `status`      | `message` 要点                                                                                                                                                  | `guidance` 引导文案                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地 `state` 检查既非 `ok` 也非 `missing`                                                                                                    | `not-checked` | 本地 state 不可用，暂无法检查 System Console                                                                                                                    | `Resolve local state issues first.`                                                                                                                                                                                                         |
| `console.cid` **未配置**，且 `local` Swarm **未安装** `ipab/apps/console`                                                                    | `warning`     | System Console 未配置（可选；与 `@ipab/cli` 独立分发）                                                                                                          | `Download app.console.car from https://github.com/silvermoon-work/ipab-apps/releases, install it with \`ipab app set console ./app.console.car --swarm local\`, then authorize host privileges with \`ipab config set console.cid <CID>\`.` |
| `console.cid` **未配置**，但 `local` Swarm **已安装** `ipab/apps/console`（`<installedCid>`）                                                | `warning`     | `ipab/apps/console`（`<installedCid>`）已安装于 `local` Swarm，但尚未配置 `console.cid` 授予宿主控制面特权                                                      | `Run \`ipab config set console.cid <installedCid>\` to authorize host privileges for the installed System Console, then launch it with \`ipab exec console\`.`                                                                              |
| `console.cid` **已配置**（`<consoleCid>`），但本地 Store 缺少根块                                                                            | `warning`     | `console.cid`（`<consoleCid>`）已配置，但根块不在本地 Store                                                                                                     | `Re-install app.console.car from https://github.com/silvermoon-work/ipab-apps/releases with \`ipab app set console ./app.console.car --swarm local --replace\`, or update \`console.cid\` via \`ipab config set console.cid <CID>\`.`       |
| `console.cid` **已配置**且本地 Store 存在根块，同时 `local` Swarm `ipab/apps/console` === `<consoleCid>`                                     | `ok`          | System Console（`<consoleCid>`）已安装于 `local` Swarm（`ipab/apps/console`）、已配置宿主特权且本地 Store 根块完整                                              | `""`                                                                                                                                                                                                                                        |
| `console.cid` **已配置**且本地 Store 存在根块，但 `local` Swarm **未注册** `ipab/apps/console`                                               | `ok`          | System Console（`<consoleCid>`）已配置且本地 Store 存在根块；未在 `local` Swarm 的 `ipab/apps/console` 注册短名                                                 | `To launch by short name (\`ipab exec console\`), register it with \`ipab app set console <consoleCid> --swarm local\`.`                                                                                                                    |
| `console.cid` **已配置**且本地 Store 存在根块，但 `local` Swarm 的 `ipab/apps/console` 指向**不同 CID**（`<installedCid> !== <consoleCid>`） | `warning`     | 宿主特权锚点 `console.cid`（`<consoleCid>`）与 `local` Swarm 的 `ipab/apps/console`（`<installedCid>`）不一致；运行 `ipab exec console` 将以无特权普通 App 启动 | `Align both references: either authorize the installed version with \`ipab config set console.cid <installedCid>\` or update the alias with \`ipab app set console <consoleCid> --swarm local --replace\`.`                                 |
| 检查过程抛出非中止异常                                                                                                                       | `warning`     | 无法校验 System Console 配置：`<reason>`                                                                                                                        | `Inspect console.cid and local store settings, or re-install app.console.car with \`ipab app set console ./app.console.car --swarm local\`.`                                                                                                |

> 说明：`system-console` 的 `required` 保持 `false`、`repairable` 保持
> `false`（不自动修改 `console.cid` 或自动安装远程包，维持显式信任原则）。

---

### Q6：全量入口、文案、文档、Skill 与测试受影响清单

#### 1. CLI 帮助规格（`apps/cli/src/cli-spec.ts`）

| 命令／位置                                | 现状（`4d859b14`）                                                                                                            | 更新目标                                                                                                                                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `fs get` 参数 & 示例                      | `TARGET ... or builtin://<app>` / `ipab fs get builtin://console -o ./console-bundle`                                         | 改为 `Swarm path, ipab://<swarm>/<path>, ipfs://<cid>[/<subpath>], CID, or builtin://schema/<name>`；示例改为 `ipab fs get ipab://local/ipab/apps/console -o ./console-bundle` |
| `open` `--app`                            | `Override the bound App (CID, path, or builtin://<app>)`                                                                      | `Override the bound App (App name in ipab/apps/<name>, CID, ipab:// URI, or local path)`                                                                                       |
| `exec` 参数 & 示例                        | `APP  App reference: builtin://<app>, CID, ipab:// URI, or local path`；示例用 `builtin://console`                            | `APP  App name (ipab/apps/<name>), CID, ipab:// URI, ipfs:// CID URI, or local path`；示例改为 `ipab exec console` 与 `ipab exec --no-browser --wait console --help`           |
| `session list --app` / `session rm --app` | `Filter by App CID or builtin://<app>` / `Match records for App CID or builtin://<app>`                                       | 改为 `Filter by App CID` / `Match records for App CID`                                                                                                                         |
| `app inspect` 参数                        | 核对参数说明                                                                                                                  | 明确支持 `App name (ipab/apps/<name>), CID, ipab:// URI, or local path`                                                                                                        |
| `app set` 参数                            | `SOURCE_OR_CID  App Bundle CID, ipab:// URI, builtin://<app>, or local path`                                                  | 移除 `builtin://<app>`：`App Bundle CID, ipab:// URI, or local path (.car or Bundle directory)`                                                                                |
| `binding set` 参数 & 示例                 | `APP ... or builtin://<app>`；示例 `ipab binding set builtin://schema/node-app.v1 builtin://console --replace`                | 移除 `builtin://<app>`；示例改为 `ipab binding set builtin://schema/node-app.v1 console --replace`                                                                             |
| 根帮助 footer                             | `Built-in URIs: builtin://console (requires console.cid), builtin://schema/node-app.v1, builtin://schema/project-template.v1` | `Built-in Schema URIs: builtin://schema/node-app.v1, builtin://schema/project-template.v1`                                                                                     |

> 保留项：`fs search --schema`、`binding inspect/resolve/set/rm`、`skill resolve/set/rm`
> 中的 `builtin://schema/<name>` 描述与示例全部保留。

#### 2. MCP 工具定义与桥接（`apps/cli/src/daemon-mcp.ts`、`apps/cli/src/mcp-bridge.ts`）

| 位置                                       | 变更内容                                                                                                                                                                                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundle_inspect`（description & `target`） | 移除 `builtin:// URI` / `builtin://<name>` 描述，改为 `Bundle CID, ipab://<swarm>/<path>, or ipfs://<CID>`                                                                                                                                                      |
| `session_open`（`app` 属性）               | 更新为 `Optional explicit App reference: App name in ipab/apps/<name>, App CID, ipab:// URI, ipfs:// CID URI, or explicit local path.`                                                                                                                          |
| `session_exec`（description & `app` 属性） | 将 `"builtin://console"` 改为 `"console"`（说明从 `silvermoon-work/ipab-apps` 安装至 `ipab/apps/console` 并配置 `console.cid`）；`app` 描述改为 `App name in ipab/apps/<name> (e.g. "console"), App CID, ipab:// URI, ipfs:// CID URI, or explicit local path.` |
| `daemon_status`（description）             | 将 `session_exec with app "builtin://console"` 改为 `session_exec with app "console"`                                                                                                                                                                           |
| `app_inspect`（`app` 属性）                | 保持并明确支持 `App name in ipab/apps/<name>, ipab:// URI, exact App Bundle CID, or explicit local path`                                                                                                                                                        |
| `app_set`（`appRef` 属性）                 | 移除 `builtin:// reference`，改为 `App Bundle CID, ipab:// URI, local .car file path, or local Bundle directory path.`                                                                                                                                          |
| `binding_set`（`appRef` 属性）             | 移除 `builtin:// reference`，改为 `App name in ipab/apps/<name>, App CID, ipab:// URI, or explicit local path.`                                                                                                                                                 |
| `mcp-bridge.ts:58`                         | 将历史残留工具名 `"app_associate"` 更新并对齐当前 `daemon-mcp.ts` 的非幂等写工具集合（`app_set`、`app_rm`、`binding_set`、`binding_rm`）与只读工具集合（`app_inspect`、`binding_list`、`binding_inspect`、`binding_resolve`）                                   |

#### 3. 其他受影响 Daemon 端点与过滤参数

- **`handleStoreExport`（`fs get` / `bundle export`）**：删除
  `parsed.kind === "app"` 分支；`isBuiltinReference(target)` 经
  `parseBuiltinUri(target)` 仅放行 `builtin://schema/<name>`，传入
  `builtin://console` 或任何 `builtin://<app>` 返回 `INVALID_BUILTIN_URI`。
- **`handleStoreInspect`（`bundle inspect`）与
  `handleStoreImport(mode="build")`**：移除 `this.state.builtinApp(...)`，传入
  `builtin://<app>` 统一由 `parseBuiltinUri` / `resolveLocalBundleInput`
  拒绝并返回 `INVALID_BUILTIN_URI`。
- **`listUnifiedSessions`（`session list/rm --app`）与
  `history.ts:filters`（`run list/rm --app`）**：经 `state.resolve(app)`
  仅接受精确 CID；传入 `builtin://<app>` 抛出 `INVALID_BUILTIN_URI`。

#### 4. 文档与 Agent Skill 更新清单

| 文件                              | 更新要点                                                                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`                       | 更新 System Console 安装与启动说明为 `ipab app set console ./app.console.car --swarm local` + `ipab config set console.cid <CID>` + `ipab exec console`，移除 `builtin://console` |
| `apps/cli/README.md`              | 同上，并补充各入口支持裸 `<name>`（优先 `ipab/apps/<name>`）与 `builtin://` 仅保留内核 Schema 的说明                                                                              |
| `docs/agent-project.md`           | 更新 System Console 安装／配置／启动与架构约束描述，删除 `builtin://console` / `CONSOLE_NOT_CONFIGURED` 过时引用                                                                  |
| `docs/reference.md`               | 更新 CLI 命令参考、错误码表（移除 `CONSOLE_NOT_CONFIGURED`）、`binding inspect/resolve` 输出（移除 `builtinDefault`）、`builtin://` URI 规范（仅 `builtin://schema/*`）           |
| `docs/open-app.md`                | 更新 App 引用解析优先级、裸短名支持与 Console 启动示例，移除 `builtin://<app>`                                                                                                    |
| `skills/ipab/references/USAGE.md` | 更新 Agent 使用指引：推荐 `session_exec({ app: "console" })` 与 `ipab exec console`，移除 `builtin://console`                                                                     |

#### 5. 自动化测试影响清单（基于 `4d859b14` 扫描结果）

- **重构／替换**：
  - `apps/cli/test/builtin-apps.test.ts`：原测空 `builtinApps` 与
    `loadBuiltinApps` / `resolveReservedBuiltinApp` /
    `CONSOLE_NOT_CONFIGURED`；重构为验证 `builtin-uri.ts` 仅允许
    `builtin://schema/*` 且拒绝 `builtin://console` 与
    `builtin://<app>`（`INVALID_BUILTIN_URI`），以及 `builtins.ts`
    仅暴露内核 Schema 块。
- **适配既有断言（共 16 个测试文件）**：
  - `cli-guards-unit.test.ts`、`cli-daemon-branches.test.ts`、`cli-redesign.test.ts`、`cli-redesign-coverage.test.ts`、`console-singleton-session.test.ts`、`daemon-api-branches.test.ts`、`daemon-embed-session.test.ts`、`daemon-embed-session-boundaries.test.ts`、`daemon-hub.test.ts`、`daemon-mcp-tools.test.ts`、`daemon-session-registry-branches.test.ts`、`open.test.ts`、`qa-round2-contracts.test.ts`、`session-notes.test.ts`、`swarm-directory.test.ts`、`system-console.test.ts`（将测试中通过
    `builtin://console` 启动 Console 的夹具改为安装至 `ipab/apps/console`
    或按 CID 启动；移除对
    `BUILTIN_CONSOLE_URI`、`CONSOLE_NOT_CONFIGURED`、`builtinDefault`、`new State(dir, builtins.apps)`、`getBuiltinConsoleCid`
    的旧引用）。
- **新增专项回归测试**：见 [test-scope/Spec.md](../test-scope/Spec.md)。

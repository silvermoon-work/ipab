# 补充设计：共享契约对齐、`session kill`、Swarm/Profile 细节、文档测试迁移与实施计划

> Idea ID：`2026121109584d8f`（`cli-command-redesign`）  
> 调研代码基线：`origin/main`（`72dfb8ce`）  
> 核心设计文档：[Spec.md](./Spec.md)（Q01/Q02/Q04/Q06/Q07/Q09/Q11/Q12/Q13/Q14/Q15/Q17/Q18）

---

## 其他补充问题（调研结果与可执行方案）

### Q03：安全覆写四元组、刷新/浏览器开关、`fs cat --bytes` 与退出码/流契约逐项对齐

#### 1. 安全与覆写四元组（`--expect` / `--replace` / `--yes` / `--dry-run`）

逐项审计现有全部写/破坏性命令的现状差异与目标对齐：

| 命令                                                             | 现状参数                                         | 目标规范                              | 对齐动作                                                                             |
| :--------------------------------------------------------------- | :----------------------------------------------- | :------------------------------------ | :----------------------------------------------------------------------------------- |
| `fs set`                                                         | `--expect OLD_CID \| --replace`                  | 保持（互斥）                          | 校验逻辑不变                                                                         |
| `fs rm` / `fs publish` / `template set` / `template rm`          | `--expect OLD_CID`                               | 保持（`template rm` 必填 `--expect`） | 同步错误文案                                                                         |
| `binding set` / `skill set` / `bundle build` / `bundle assemble` | `--replace`                                      | 保持                                  | 同步帮助文案                                                                         |
| `skill sync`                                                     | `--override-existing` / `--dry-run` / `--yes`    | `--replace` / `--dry-run` / `--yes`   | **将 `--override-existing` 改为 `--replace`**；严格确保 `--yes` 绝不隐含 `--replace` |
| `session rm`                                                     | 原 `history remove`：`--delete-output` / `--yes` | `--delete-output` / `--yes`           | 沿用非 TTY 下批量/删输出需显式 `--yes` 保护                                          |
| `doctor`                                                         | `--fix [--yes]`                                  | 保持（`--yes` 需配 `--fix`）          | 校验逻辑不变                                                                         |

#### 2. 刷新开关与浏览器开关对齐

- **刷新开关**：全线仅支持 `--refresh` / `--no-refresh`，在
  `validateRefreshOptions()` 中保留互斥检查（同时传报退出码 `2`），**彻底删除
  `--force` /
  `--no-force`**。涉及命令：`fs ls/stat/cat/get/search`、`open`、`exec`、`swarm status`、`swarm member list`、`binding resolve`、`template list/show/render`、`skill list/show/sync`。
- **浏览器开关**：`open`、`exec`、`session view` 均成对支持 `--open` /
  `--no-open`（同时传报退出码 `2`）。三者默认值统一为**打开浏览器（`--open`
  默认生效）**，帮助文案显式标注
  `(default: --open; pass --no-open to suppress browser launch)`。

#### 3. `fs cat --bytes` 字节上限校验修复

- **现状 Bug**：`apps/cli/src/cli.ts` L2064 存在全局校验
  `if (typeof result.options.limit === "string") parseValue("history.limit", result.options.limit, true);`，导致原
  `fs cat --limit 65536` 被 `history.limit` 的上限（1..1000）误杀。
- **修复方案**：
  - 将 `fs cat` 的长度选项改名为 `--bytes <N>`（对齐 MCP `fs_cat.maxBytes`）；
  - 独立校验 `--bytes`：正安全整数 `1 <= N <= 64 * 1024 * 1024`（或与
    `swarm-fs-core` 单次读取上限保持一致），不再与分页
    `--limit`（`fs search`、`session list`）共用 `history.limit` 校验分支。
  - 同时在 `hub-cli.ts` L809 中将 `parsed.options.limit` 切换为
    `parsed.options.bytes` 传入 `client.catTarget(..., { limit: bytes })`。

#### 4. stdout/stderr 与退出码契约

核查 `runCli()` 与 `HostError`：

- `stdout` 仅输出命令主结果（人类可读主内容或 `--json` 单对象/数组）；`stderr`
  输出进度、诊断、警告与错误。
- 退出码统一映射：
  - `0`：成功（含 `--help`、`--version`、无副作用只读查询、`daemon start`
    幂等已运行）；
  - `1`：运行时失败（网络/Hub 错误、目标不存在、`daemon status`/`daemon stop`
    目标未运行、`session call` 返回 `isError: true`）；
  - `2`：参数/语法/用法错误（`syntax()` 抛出
    `HostError(..., 2)`、未知命令、重复单域 `--swarm`、URI authority 与
    `--swarm` 冲突、`--args` 非合法 JSON Object）；
  - `3`：CAS / 命名冲突（`PATH_CONFLICT`、`--expect` 不匹配）；
  - `130` / `143`：`SIGINT` / `SIGTERM` 中断（含 `open --wait` / `exec --wait`
    Ctrl-C 分离）。

---

### Q05：`ipab fs search` 与 `ipab fs publish` 收编后的共享上下文收敛

#### 1. `ipab search` → `ipab fs search`

- **参数校验收敛**：
  - 保留 `--all` 与 `--current`、`--swarm` 互斥校验（退出码 `2`）；
  - `--kind` 校验枚举 `all | bundle | dir | file`；`--schema` 支持
    `builtin://schema/<name>` 与规范 CID；
  - `--limit`（正整数，范围 `1..100`）、`--offset`（非负整数）；
  - 与 `fs ls/stat/cat` 共享 `explicitRefresh` 解析与 `selectedSwarm`
    作用域解析。
- **Hub Swarm 路径**：若目标为已登记 Hub Swarm，检查 `hub-cli.ts`
  路由——若当前走 Daemon
  `/v1/swarms/search`（已支持 Hub 缓存索引或同步检索），保持走统一 Daemon 端点，不在
  `hub-cli.ts` 重复实现搜索逻辑。

#### 2. `ipab publish` → `ipab fs publish`

- **语义与校验**：
  - 保留 `formalName(positional[0])` 校验（拒绝 URI 与 `builtin:` 前缀）与可选
    `--expect OLD_TARGET_CID`（`exactCid()`）；
  - 移除 `--snapshot` 历史报错分支；
  - 与 `fs set` 共用
    `client.swarms.set({ kind: "publish", swarm, name, source, expect })`（Daemon 侧
    `POST /v1/swarms/fs/set`）及 `hub-cli.ts` 中对应的 Hub Swarm 发布路径（确保
    `fs publish` 与 `fs set` 在 `cli.ts` 的 `fs`
    分发块内共享同一套目标解析、冲突退出码 `3` 处理与 JSON/人类输出格式）。

---

### Q08：`ipab session kill SESSION_ID` 跨平台强杀、`SessionStatus v2` 归因与资源清理

#### 1. 现状缺口

`daemon-session-registry.ts` 目前仅在 `terminateChild()` 中使用
`child.kill("SIGTERM")` + 2s 后 `child.kill("SIGKILL")`，存在两个不足：

1. **无直接强杀接口**：`closeSession()`
   始终走优雅关闭（`SIGTERM` + 等待 App 响应 + 拒绝 `disconnected` 状态）；
2. **Windows 进程树残留风险**：在 Windows 上 `child.kill("SIGKILL")` 仅调用
   `TerminateProcess`
   杀死直接子进程，不会终止 App 衍生的孙进程（如嵌入式子工具或本地 server）。

#### 2. 跨平台进程树强杀实现（`killProcessTree(pid)`）

在 `apps/cli/src/daemon-session-registry.ts`（或独立工具
`apps/cli/src/process-kill.ts`）实现跨平台强杀：

- **POSIX（Linux / macOS）**：
  - 若子进程以独立进程组启动（`detached: true`），优先执行
    `process.kill(-pid, "SIGKILL")` 终止整个进程组；若 `EPERM`/`ESRCH` 则回退
    `process.kill(pid, "SIGKILL")`；
  - 同步调用 `child?.kill("SIGKILL")` 确保 Node `ChildProcess` 句柄感知终止。
- **Windows（`process.platform === "win32"`）**：
  - 先调用
    `spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 3000 })`
    强制终止整棵进程树；
  - 若 `taskkill` 失败或进程仍存活，回退 `process.kill(pid, "SIGKILL")`；
  - 对 `ESRCH` / 进程已退出视作幂等成功。

#### 3. `killSession(sessionId)` 状态机、终态归因与资源清理

1. **前置检查**：
   - 通过 `requireSession(sessionId)` 查找；
   - 若会话已为终态（`finished | interrupted | crashed`）且进程已不存在：幂等返回
     `{ sessionId, status: session.status, pid: session.pid, killed: false, reason: session.reason }`；
   - 若会话为 `starting | active | detached | disconnected | closing`（含
     `origin === "cli"` 且记录了 `pid` 的孤儿进程）：允许强杀。
2. **立即执行清理（不保存、不等待优雅退出）**：
   - 中止所有挂起的 `ipcRequests`（`AbortController.abort()`）；
   - 关闭下游 MCP
     Client（`session.downstreamClient?.close().catch(() => {})`）并断开
     `channelEndpoint`；
   - 清除 `graceTimer`、清空 `attachedViewports`；
   - 执行 `killProcessTree(pid)`（若 `pid !== null && isProcessAlive(pid)`）；
   - 立即释放与该会话关联的运行态 `Ownership` 锁（不写入
     `outputCid`，`saved = false`）。
3. **`SessionStatus v2` 精确归因**：
   - 将会话状态置为 `status = "interrupted"`（不误归为 `crashed`——`crashed`
     专指 App 异常崩溃，用户主动强杀属于显式中断）；
   - 写入结构化 `reason`：
     ```ts
     {
       code: "user_cancelled", // 或扩展枚举 "user_killed"；复用既有 "user_cancelled" 可免破坏外部 schema 校验
       source: "daemon",
       observedAt: now,
       signal: "SIGKILL",
       exitCode: null,
     }
     ```
   - 持久化 `sessions.json`，若已创建 `RunRecord` 则更新其终态为
     `cancelled`（`error: "Killed by user."`），触发 `emitSessionState(session)`
     并唤醒所有 `waitForSessionExit()` 等待者（退出码 `137` 或 `143`，CLI
     `session kill` 本身返回 `0`）。

---

### Q10：Hub 目标定位统一（`--url`/`--owner`/`--swarm`）、`swarm status` Meta 摘要与 `swarm sync`

#### 1. Hub 目标定位统一（`resolveAdminTarget`）

- 彻底废除 `--hub-url` 与 `--hub-dir`；
- 所有 Hub 管理子命令（`swarm member list/set/rm`、`swarm request list/approve/reject`、`swarm authority update`）统一遵循两级定位：
  1. **直连模式**：同时传 `--url <HUB_URL> --owner <PUBKEY>`（只传其一报退出码
     `2`；若同时传了 `--swarm` 且与 `--url`/`--owner` 同时出现则报互斥退出码
     `2`）；
  2. **已登记 Swarm 模式**：未传 `--url`/`--owner` 时，使用
     `--swarm <ALIAS_OR_URL>` 或默认 Swarm（`swarm.default`），解析
     `hub-swarms.json` 中的 `{ url, owner, swarmId, knownAuthorityEpoch }`。

#### 2. `ipab swarm status` 补齐 Meta 摘要

- **Local / Daemon 托管 Swarm**：在
  `POST /v1/swarms/status`（`daemon-api.ts`）中调用
  `swarmMeta(ctx, header)`（捕获缺失 Meta 而不失败），在返回 JSON 中附带
  `meta: { templatePath, registryPath, skillPath } | null`，人类可读输出增加
  `Meta` 小节（展示 `Template Path`、`Binding/Registry Path`、`Skill Path`）。
- **Hub Swarm**（`hub-cli.ts` `case "swarm status"`）：通过
  `client.fetchVerifiedInfo()` 获取 `fsRootCid` 后，可选读取
  `.ipab/meta`（或复用 `swarmMeta` 逻辑）补齐 `meta` 字段（读取不到时为 `null`
  不阻塞状态展示）。

#### 3. 新增 `ipab swarm sync`

- **Hub Swarm**：调用
  `client.fetchVerifiedInfo()`（强制远端拉取校验最新 Authority 与 Signed
  Head），对比 `previousHeadCid = entry.lastHeadCid` 与新 `headCid`，更新
  `hub-swarms.json`（由 `onVerifiedHead` 自动持久化），返回
  `{ mode: "hub", swarm: entry.url, alias: entry.alias, previousHeadCid, headCid, seq, updated: previousHeadCid !== headCid }`。
- **Daemon 托管 / `local` Swarm**：新增 `POST /v1/swarms/sync`（直接复用
  `DaemonService.createMcpBackend().swarmSync` 逻辑，支持
  `{ swarm?: string }`），在 `DaemonClient.swarms` 新增 `sync(swarm?)`；对
  `local` Swarm 返回
  `{ swarm: "local", previousHeadCid, headCid, updated: false }`（幂等成功）。

---

### Q16：`swarm profile` 并入 `ipab [--swarm S] profile` 路由与契约统一

#### 1. 路由判定规则

- **不传 `--swarm`**：操作**账号级默认资料**（原
  `ipab profile [--name NAME] [--description TEXT]`）：
  - 无选项：只读查询账号资料（`GET /v1/swarms/identity`），输出账户公钥、`name`、`description`；
  - 传 `--name` 和/或
    `--description`：更新账号默认资料（`POST /v1/swarms/profile`）。
- **传入 `--swarm <S>`**：操作**指定 Swarm 的成员资料**（原
  `ipab --swarm <S> swarm profile`）：
  - 若 `<S>` 解析为内置 `local` Swarm：报
    `HostError('Local swarm uses the account profile directly. Omit --swarm to view or update your account profile.', 2, 'INVALID_ARGUMENT')`；
  - 若 `<S>` 解析为已登记 Hub Swarm：
    - 无 `--name` 且无 `--description`：只读查询该 Hub 成员列表中本机公钥对应的
      `profile`（调用 `client.listMembers()` 匹配
      `identity.publicKey`），统一支持“不带选项即查看”的对称体验！
    - 传 `--name`（或 `--description`）：调用
      `client.updateProfile({ name, description })`（若仅传 `--description` 未传
      `--name`，先从现有成员资料或账号资料补齐
      `name`，避免无意义的强制报错；若均无 `name` 则提示需传 `--name`）。
- **JSON 输出统一**：
  - 账号级：`{ scope: "account", publicKey, name, description }`；
  - 单域 Hub 级：`{ scope: "swarm", swarm: entry.url, alias: entry.alias, publicKey, name, description, seq?, headCid? }`。

---

### Q19：帮助文案、文档、`skills/ipab/` 与跨 Workspace 触点全量盘点

经全仓库 grep 与目录盘点，以下触点需同步迁移至新 15 入口规范与 `builtin://`
URI：

1. **CLI 内置帮助与错误提示**：
   - `apps/cli/src/cli.ts`（根帮助、命令组帮助、叶子
     `--help`、全部错误引导文案）
   - `apps/cli/src/cli-daemon.ts`（L271 旧 `ipab swarm set` 提示改为
     `ipab swarm connect`）
   - `apps/cli/src/hub-cli.ts`（所有 `ipab swarm remove` →
     `ipab swarm rm`、`ipab hub ...` → `ipab swarm ...`）
   - `apps/cli/src/daemon.ts`（L777 `ensureDaemon` spawn 参数 `"daemon"` →
     `"daemon", "run"`）
2. **核心文档（`README.md` 与 `docs/`）**：
   - `README.md`、`apps/cli/README.md`
   - `docs/reference.md`（完整 CLI 参考手册，重写为 15 入口体系）
   - `docs/onboarding.md`、`docs/self-hosted-hub.md`（将 `ipab hub *` 改为
     `ipab swarm *`，移除 `ipab hub ui`，保留 `ipab-hub init/serve`）
   - `docs/open-app.md`（`builtin://`、`open`/`exec`/`session` 工作流）
   - `docs/local-swarm.md`、`docs/design-overview.md`、`docs/swarm-explorer.md`、`docs/swarm-meta.md`、`docs/mvp-user-journey.md`、`docs/mvp-implementation.md`、`docs/agent-project.md`
3. **内置 Skill（`skills/ipab/`）**：
   - `skills/ipab/SKILL.md`
   - `skills/ipab/references/USAGE.md`
   - 同步重新构建 `dist/builtins/skill.ipab.car` 并更新
     `apps/cli/src/skill-source.ts` 中的预期 seed
     CID（`apps/cli/scripts/build.mjs` 会校验
     `seedSkillSource().cid === skill.cid`！）；`bundled-skills.ts` 的
     `installBundledSkills()` 自动随之生效。
4. **其他 Workspace 与脚本**：
   - `bundles/swarm-explorer/README.md`、`bundles/system-console/README.md`（更新
     `builtin:app.*` → `builtin://...`）
   - `bundles/template-viewer/src/shared/cli-command.ts`（检查是否拼装
     `ipab templates render` → 改为 `ipab template render`）
   - `scripts/package-smoke.mjs`（检查是否引用 `builtin:` 或旧命令）
   - `packages/bundle/test/bundle.test.ts`（检查 `builtin:` 引用）
   - `apps/hub/`：核实其文档/提示是否引用 `ipab hub` 客户端命令，同步更新为
     `ipab swarm`。

---

### Q20：现有测试覆盖分布、迁移清单与新增端到端验证矩阵

#### 1. 现有测试分层与迁移清单（`apps/cli/test/` 共 82 文件 + `test/shell-smoke/`）

- **删除的测试文件**：
  - `apps/cli/test/pins.test.ts`（随 `pin`/`unpin` 彻底移除）
  - `apps/cli/test/hub-ui.test.ts`（随 `hub ui` 彻底移除）
  - `apps/cli/test/daemon-ui.test.ts`（随 `daemon ui` HTML 移除；保留或并入
    `daemon.test.ts` 测试 `daemon status`/`stop`/`start`/`restart`）
- **高密度命令名迁移的现有测试**（将旧命令/旧参数/`builtin:app.*`
  切换至新规范）：
  - CLI 解析与守卫：`cli-guards-unit.test.ts`、`mvp-contract.test.ts`、`management.test.ts`、`entry.test.ts`
  - FS 与导出：`fs-cli.test.ts`、`get.test.ts`、`commands-on-unixfs.test.ts`、`swarm-fs-cat-stream.test.ts`
  - Swarm 与 Hub：`hub-mvp.test.ts`、`swarm.test.ts`、`swarm-list.test.ts`、`swarm-meta.test.ts`、`swarm-workflow*.test.ts`、`local-swarm.test.ts`
  - Session 与 History：`history.test.ts`（迁至 `session list --all` /
    `session show` /
    `session rm`）、`daemon-session-integration.test.ts`、`daemon-session-lifecycle.test.ts`、`open.test.ts`、`open-target-save-and-cli.test.ts`、`open-session-reuse-and-sync.test.ts`、`exec-output-access.test.ts`
  - Binding / Template / Skill /
    Bundle：`templates.test.ts`、`template-bundles.test.ts`、`skills-cli.test.ts`、`skills.test.ts`、`assembly.test.ts`、`authoring.test.ts`、`app-authoring.test.ts`
  - Builtins / Console / MCP /
    Daemon：`builtin-apps.test.ts`、`system-console.test.ts`、`explorer-session.test.ts`、`daemon-api.test.ts`、`daemon-mcp-tools.test.ts`、`daemon-mcp-apps-phase2.test.ts`、`daemon-autostart.test.ts`、`daemon-process.test.ts`、`bundled-skills.test.ts`
  - 根烟雾测试：`test/shell-smoke/test/case.test.ts`

#### 2. 新增聚焦端到端验证矩阵（CLI → Daemon → Store/Process）

1. **全局选项与解析器矩阵**：前置/后置/混合
   `--swarm`、`--json`、`--state-dir`；`exec` 在 `APP` 后透传
   `--json`/`--swarm`/`--help`；`binding set/rm` 重复 `--swarm`
   成功 vs 单域命令重复 `--swarm` 报退出码 `2`；`ipab://` authority 与 `--swarm`
   冲突报退出码 `2`；`open`/`exec` 前导 `/` 本地存在 vs 本地不存在无 `--swarm`
   报错 vs 本地不存在有 `--swarm` 回退。
2. **`fs get` 通用导出**：导出普通 UnixFS 单文件、普通 UnixFS 目录（含
   `runs/.../output`）、Artifact 默认解包 vs `--raw`、`-o`
   指向已存在目录/新路径/非空冲突（报错）、`--json` 字段契约。
3. **`session` 全生命周期闭环**：`open`/`exec` 启动 → `session list`（默认不含
   `finished`）→ `session list --all`（合并归档 `runs`）→
   `session show`（活跃态 & 终态）→ `session view --no-open` →
   `session call --args / --args-file` →
   `session close --save / --discard / --publish` →
   `session kill`（强杀卡死子进程并验证 `status === "interrupted"`
   与进程已退出）→ `session rm --delete-output --yes`。
4. **`swarm` 合并与 `profile`
   归一**：`swarm member list/set/rm`、`swarm request list/approve/reject`、`swarm authority update`、`swarm status`（含 Meta）、`swarm sync`、`--url --owner`
   直连；`profile`（账号级）vs `--swarm <hub> profile`（单域读写）。
5. **`builtin://` 与无 `pin` GC
   Roots**：`exec builtin://console`、`binding set builtin://schema/node-app.v1 ...`、旧
   `builtin:app.*` 明确报错；写入 `local` Swarm + 运行产出
   `runs/.../output` + 模拟历史 `content_pins` 表后执行
   `store gc`，验证有效内容零误删且旧 pin hold 被安全清理。
6. **`daemon` 生命周期控制**：`daemon status`（未运行退出码 `1`）→
   `daemon start`（退出码 `0`）→ `daemon start` 幂等（退出码 `0`）→
   `daemon status`（运行中退出码 `0`）→ `daemon restart`（PID 变更，退出码
   `0`）→ `daemon stop`（优雅退出，退出码 `0`）→
   `daemon stop`（再次停止返回退出码 `1`）→ 裸 `ipab daemon` 仅输出帮助。

---

## 全仓库文件触点清单

| 分层                               | 文件路径                                                                                                                                                                                                                                                                                                     | 变更类型           |
| :--------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------- |
| **CLI 解析与分发**                 | `apps/cli/src/cli.ts`、`apps/cli/src/cli-spec.ts`（新增）、`apps/cli/src/cli-daemon.ts`、`apps/cli/src/hub-cli.ts`                                                                                                                                                                                           | 重构 / 精简        |
| **FS 通用导出**                    | `apps/cli/src/fs-export.ts`（新增，取代 `apps/cli/src/get.ts`）、`apps/cli/src/hub-client.ts`                                                                                                                                                                                                                | 新增 / 扩展        |
| **Session & Run 合并**             | `apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/process-kill.ts`（新增）、`apps/cli/src/history.ts`                                                                                                                                                                                                 | 扩展               |
| **Daemon API / Client / 生命周期** | `apps/cli/src/daemon.ts`、`apps/cli/src/daemon-api.ts`、`apps/cli/src/daemon-client.ts`、`apps/cli/src/daemon-ui.ts`                                                                                                                                                                                         | 扩展 / 精简        |
| **Builtin URI & UI 清理**          | `apps/cli/src/builtin-uri.ts`（新增）、`apps/cli/src/builtins.ts`、`apps/cli/src/builtin-apps.ts`、`apps/cli/src/app-definition.ts`、`apps/cli/src/template-definition.ts`、`apps/cli/src/name-reference.ts`、`apps/cli/src/authoring.ts`、`apps/cli/src/explorer-host.ts`、`apps/cli/src/system-console.ts` | 修改               |
| **删除文件（UI & Pin）**           | `apps/cli/src/pins.ts`、`apps/cli/src/hub-ui.ts`、`apps/cli/src/hub-ui-html.ts`、`apps/cli/src/hub-ui-app/**`                                                                                                                                                                                                | **删除**           |
| **存储与状态**                     | `apps/cli/src/state.ts`、`apps/cli/src/swarm.ts`、`apps/cli/src/doctor.ts`                                                                                                                                                                                                                                   | 修改               |
| **Daemon MCP**                     | `apps/cli/src/daemon-mcp.ts`                                                                                                                                                                                                                                                                                 | 修改               |
| **构建与配置**                     | `apps/cli/scripts/build.mjs`、`apps/cli/package.json`、`apps/cli/src/skill-source.ts`                                                                                                                                                                                                                        | 修改               |
| **文档与 Skill**                   | `README.md`、`apps/cli/README.md`、`docs/*.md`、`skills/ipab/SKILL.md`、`skills/ipab/references/USAGE.md`、`bundles/*/README.md`、`bundles/template-viewer/src/shared/cli-command.ts`                                                                                                                        | 修改               |
| **测试**                           | `apps/cli/test/*.test.ts`、`test/shell-smoke/test/case.test.ts`、`scripts/package-smoke.mjs`、`packages/bundle/test/bundle.test.ts`                                                                                                                                                                          | 迁移 / 新增 / 删除 |

---

## 分批实施计划（按依赖顺序）

1. **Batch 1 — 基础设施与去耦（Builtin URI、移除 Pin、清理 Hub UI）**：
   - 新增 `builtin-uri.ts`，切换 `builtin://` 与 `builtin://schema/`，更新
     `builtin-apps.ts`（`console`）与 `builtins.ts`（引入 `BuiltinAppEntry`
     解除对 `NamedPin` 依赖）；
   - 移除 `pins.ts`、`state.ts` 中新 pin 写入逻辑，改造 `history.ts`
     `recoverInactive()` 兼容清理旧 pin hold；
   - 移除 `hub-ui.ts`、`hub-ui-html.ts`、`hub-ui-app/` 与 `build.mjs`
     中的 Vite 构建。
2. **Batch 2 —
   Daemon 后端能力补齐（Session/Run 合并、`session kill`、`fs get`、`swarm sync/status`、`binding resolve`、`daemon start/stop/status`）**：
   - 实现 `process-kill.ts` 与 `sessionRegistry.killSession()`；
   - 在 `daemon-api.ts` 实现统一
     `GET /v1/sessions`（含归档合并）、`GET /v1/sessions/:id`、`POST /v1/sessions/:id/view|call|kill`、`POST /v1/sessions/rm`、`POST /v1/swarms/sync`、`POST /v1/swarms/bindings/resolve`、`GET /v1/daemon/status`；
   - 实现 `fs-export.ts` 升级 `POST /v1/store/export` 并为 `HubClient`
     补齐导出；
   - 更新 `daemon.ts`（`ensureDaemon` 改为 `daemon run`，新增
     `startDaemon`/`stopDaemon`/`daemonStatus`）与 `daemon-client.ts`。
3. **Batch 3 — CLI 解析器重整与 15 顶层入口全面切换**：
   - 引入表驱动 `cli-spec.ts` 与四阶段 `parse()`（全局选项前后置、`exec`
     透传、`binding` 多 `--swarm`、`open`/`exec` 前导 `/` 消歧）；
   - 重整 `cli.ts` 与 `hub-cli.ts`
     路由为 15 入口（`fs`、`open`、`exec`、`session`、`mcp`、`swarm`、`binding`、`template`、`skill`、`bundle`、`store`、`profile`、`config`、`doctor`、`daemon`），清理全部历史死代码。
4. **Batch 4 — Daemon MCP 对齐**：
   - 更新 `daemon-mcp.ts`（移除 `fs_pin`、新增 `session_kill`、扩展
     `session_list`/`session_inspect` 支持归档、对齐 `builtin://` 与
     `fs_get`）。
5. **Batch 5 — 文档、内置 Skill 与测试迁移验证**：
   - 同步更新 `README.md`、`docs/`、`skills/ipab/`（重建 `skill.ipab.car` 并更新
     `skill-source.ts` CID）、`bundles/` 文本引用；
   - 迁移全部受影响测试并补充 Q20 端到端测试矩阵；运行 `pnpm check`（typecheck /
     lint / format-check / test / build）全绿验收。

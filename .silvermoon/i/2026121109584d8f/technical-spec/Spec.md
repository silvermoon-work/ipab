# 核心设计：IPAB CLI 命令体系重整与 OS 心智模型统一规划

> Idea ID：`2026121109584d8f`（`cli-command-redesign`）  
> 调研代码基线：`origin/main`（`72dfb8ce`）  
> 配套文档：[Supplemental.md](./Supplemental.md)（补充问题 Q03/Q05/Q08/Q10/Q16/Q19/Q20、全仓库文件触点清单与分批实施计划）

---

## 用户关注的问题（调研结果与可执行方案）

### Q01：15 个顶层入口完整命令树、历史清理清单与帮助生成重整

#### 1. 现状诊断（`apps/cli/src/cli.ts`、`apps/cli/src/hub-cli.ts`）

- 当前 `cli.ts` 注册了 22 个顶层入口、58 个叶子路由，命令分发同时维护
  `commands`、`groups`、`commandHelp`、`parse()`
  内嵌多层三元表达式（`booleans`/`values`/`counts`）以及 `performCli()`
  逾 2300 行的 `if/switch`
  分支，导致帮助文本、选项白名单与执行逻辑频繁漂移（例如 `exec`/`open` 的
  `--wait`/`--no-open`/`--new` 未出现在 `commands` 概要中）。
- `hub-cli.ts` 独立承接 `hub *`（7 个叶子命令）与 `swarm join`/`swarm connect`
  及 Hub Swarm 的 `swarm status/members/profile/use/remove` 与 `fs *`
  转发，形成双路由入口。
- 残留大量历史死代码与过期特判：
  - `parse()` 顶部：`--store-rpc`、`init`、`publish --snapshot`、`setup` 提示；
  - `retiredSwarmCommands`（10 个旧 Scope/Pivot `swarm` 子命令）；
  - `swarm profile --pivot/--address` 过期报错、`swarm request --alias`
    过期报错、`templates render --template`
    过期报错、`swarm status/profile/members` 位置参数提示；
  - `swarm set ALIAS CONFIG_URL [--yes]` 及其 `/v1/swarms/set` 调用路径；
  - `--force` / `--no-force`（隐藏刷新别名）、`swarm status/members` 的
    `--local`、未使用的 `--with-source` /
    `--without-source`、`register set ... -- TEMPLATE...` 过期分支。

#### 2. 目标 15 顶层入口完整命令树（零兼容命令）

| 层级                             | 顶层入口   | 叶子命令与规范签名                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| :------------------------------- | :--------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L1 共享文件系统**              | `fs`       | `fs ls [TARGET] [--all] [--recursive] [--refresh \| --no-refresh]`<br>`fs stat TARGET [--refresh \| --no-refresh]`<br>`fs cat TARGET [--offset N] [--bytes N] [--raw] [--refresh \| --no-refresh]`<br>`fs get TARGET [-o DIRECTORY] [--raw] [--refresh \| --no-refresh]`<br>`fs search QUERY [--all \| --current] [--prefix PATH] [--kind all\|bundle\|dir\|file] [--schema CID] [--limit N] [--offset N] [--refresh \| --no-refresh]`<br>`fs set PATH (CID \| --source SOURCE) [--expect OLD_CID \| --replace]`<br>`fs publish NAME SOURCE [--expect OLD_TARGET_CID]`<br>`fs rm PATH [--expect OLD_CID]`                                                                                                                                                                                                                                  |
| **L2 进程与会话**                | `open`     | `open CONTENT [--app APP] [--new] [--wait] [--open \| --no-open] [--log] [--raw] [--refresh \| --no-refresh]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
|                                  | `exec`     | `exec [--wait] [--open \| --no-open] [--log] [--refresh \| --no-refresh] APP [APP_ARGS...]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                                  | `session`  | `session list [--all] [--status STATUS] [--app APP] [--since RFC3339] [--until RFC3339] [--limit N] [--before ID]`<br>`session show SESSION_ID`<br>`session view SESSION_ID [--view-uri URI] [--open \| --no-open]`<br>`session call SESSION_ID TOOL [--args JSON \| --args-file PATH]`<br>`session close SESSION_ID [--save \| --discard] [--publish TARGET]`<br>`session kill SESSION_ID`<br>`session rm (SESSION_ID... \| [--app APP] [--status STATUS] [--since RFC3339] [--until RFC3339]) [--delete-output] [--yes]`                                                                                                                                                                                                                                                                                                                 |
|                                  | `mcp`      | `mcp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **L3 共享域管理**                | `swarm`    | `swarm list`<br>`swarm use URL_OR_ALIAS`<br>`swarm join HUB_URL --owner PUBKEY [--swarm-id ID] [--name NAME] [--note TEXT] [--code CODE] [--alias ALIAS]`<br>`swarm connect HUB_URL --owner PUBKEY [--swarm-id ID] [--alias ALIAS]`<br>`swarm rm URL_OR_ALIAS`<br>`swarm status [--refresh \| --no-refresh]`<br>`swarm sync`<br>`swarm member list [--url URL --owner PUBKEY] [--refresh \| --no-refresh]`<br>`swarm member set PUBLIC_KEY [--permissions PERMS] [--url URL --owner PUBKEY]`<br>`swarm member rm PUBLIC_KEY [--url URL --owner PUBKEY]`<br>`swarm request list [--url URL --owner PUBKEY]`<br>`swarm request approve REQUEST_ID [--permissions PERMS] [--url URL --owner PUBKEY]`<br>`swarm request reject REQUEST_ID [--url URL --owner PUBKEY]`<br>`swarm authority update HUB_PUBLIC_KEY... [--url URL --owner PUBKEY]` |
| **L4 类型/模板/Skill/打包/宿主** | `binding`  | `binding list`<br>`binding resolve TARGET_OR_SCHEMA [--refresh \| --no-refresh]`<br>`binding set SCHEMA APP [--swarm URL_OR_ALIAS]... [--replace]`<br>`binding rm SCHEMA [--swarm URL_OR_ALIAS]...`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
|                                  | `template` | `template list [--refresh \| --no-refresh]`<br>`template show NAME [--refresh \| --no-refresh]`<br>`template set NAME SOURCE [--expect OLD_TARGET_CID]`<br>`template rm NAME --expect OLD_TARGET_CID`<br>`template render TEMPLATE NAME [DIR] [--description TEXT] [--param KEY=VALUE]... [--refresh \| --no-refresh]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|                                  | `skill`    | `skill list [--refresh \| --no-refresh]`<br>`skill show SCHEMA_OR_CONTENT [--refresh \| --no-refresh]`<br>`skill set SKILL [--global] [--type SCHEMA]... [--replace]`<br>`skill rm [NAME] [--type SCHEMA]...`<br>`skill sync [NAMES...] [--agent AGENT]... [--replace] [--dry-run] [--yes] [--refresh \| --no-refresh]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
|                                  | `bundle`   | `bundle build SOURCE [-o FILE] [--schema-only] [--replace] [--no-import]`<br>`bundle assemble [SOURCE] [-o FILE] [--replace] [--no-import]`<br>`bundle inspect SOURCE`<br>`bundle import SOURCE`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                                  | `store`    | `store usage`<br>`store gc`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
|                                  | `profile`  | `profile [--name NAME] [--description TEXT]`（无 `--swarm` 账号级；传 `--swarm` 单域 Hub 成员级）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|                                  | `config`   | `config get [KEY]` / `config set KEY VALUE` / `config reset KEY`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
|                                  | `doctor`   | `doctor [--fix [--yes]]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
|                                  | `daemon`   | `daemon start` / `daemon stop` / `daemon restart` / `daemon run` / `daemon status`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

#### 3. 历史清理与 `hub init`/`hub serve` 评估结论

- **彻底删除**（零特判，直接落入标准
  `Unknown command "<x>". Run ipab --help.`，退出码 `2`）：
  - 旧顶层命令：`get`、`search`、`publish`、`build`、`pin`、`unpin`、`history`、`register`、`templates`、`skills`、`hub`（含
    `hub init`/`hub serve` 提示一并移除——`@ipab/hub` 已作为独立包在
    `docs/self-hosted-hub.md` 与 `README.md`
    明确文档化，CLI 保持零历史特判）、`init`、`setup`；
  - 旧 `swarm`
    子命令：`swarm set`、`swarm members`、`swarm profile`、`swarm remove` 以及
    `retiredSwarmCommands` 中的全部 10 个旧 Scope/Pivot 命令；
  - 旧 `daemon ui`、`hub ui`；
  - 旧参数与死代码：`--force`/`--no-force`、`--local`、`--with-source`/`--without-source`、`--snapshot`、`--store-rpc`、`--hub-url`、`--hub-dir`、`--hub-key`（统一由位置参数传入公钥）、`--override-existing`、`register set -- TEMPLATE`、`config reset store.rpc`
    保留/清理策略见 Q13。
- **单一数据源（SSOT）命令注册表**：在 `apps/cli/src/cli-spec.ts`（新建或内聚于
  `cli.ts` 顶部）用结构化 `CommandSpec` 表驱动定义每个叶子命令的
  `usage`、`summary`、`booleans`、`values`、`repeatableValues`、`positionalRange`、`acceptsSwarm`（`"single" | "multi" | "none"`）、`acceptsJson`、`examples`、`options`、`notes`，`parse()`
  与 `help()` 共用同一张表，彻底消除帮助文本与解析器漂移。

---

### Q02：全局选项前后置自由化、`exec` 透传边界、多域 `--swarm` 校验与本地前导 `/` 消歧

#### 1. `parse(argv)` 四阶段状态机设计

```text
Phase 0: 顶层短路检查（-h/--help, --version）
   └── 若在命令词之前遇到 -h/--help -> 根帮助；遇到 --version -> 若无后续 token 返回 version，否则 syntax(2)

Phase 1: 命令前全局选项扫描（Pre-Command Global Options）
   └── 循环消费 --json / --swarm <V> / --state-dir <V> / --store-gateway <V>
       - 记录 flags.json / flags.stateDir / flags.storeGateway 及 swarms: string[]
       - 支持 --flag=value 或 --flag value 两种形式（避免重复写特判）
       - 遇未知 -* 选项 -> syntax(`Unknown global option "${flag}".`)

Phase 2: 命令路径解析（1 级 / 2 级 / 3 级）
   ├── 无 token -> 返回根帮助 (help: true)
   ├── 1 级叶子: open | exec | mcp | profile | doctor
   ├── 2 级命令组: fs | session | swarm | binding | template | skill | bundle | store | config | daemon
   │   ├── 无子命令或子命令为 -h/--help -> 返回该命令组帮助 (help: true)
   │   └── 3 级子组: swarm member | swarm request | swarm authority
   │       └── 无动作或动作为 -h/--help -> 返回该二级组帮助 (help: true)
   └── 查 COMMAND_SPECS[path]；不存在 -> syntax(`Unknown command "${path}". Run ipab --help.`)

Phase 3: exec 专用透传截断状态机（唯一特例）
   └── 当 path === "exec":
       循环读取 tokens[0]：
       - 若为 -h / --help -> result.help = true，返回
       - 若为全局选项（--json / --swarm / --state-dir / --store-gateway）-> 消费并写入 flags / swarms（同样校验单域重复 --swarm）
       - 若为 exec 自身选项（--wait / --open / --no-open / --log / --refresh / --no-refresh）-> 写入 result.options（禁止重复）
       - 若为其他以 "-" 开头 -> syntax(`Unknown option "${token}".`)
       - 若遇到首个非 "-" token（即 APP）-> **立即停止选项解析**，将 APP 及其后所有 tokens 原样放入 result.positional（包括 APP 之后的 --json/--swarm/--help 等，全部透传给 App）
       - 若无 APP -> syntax(`Expected APP.\n${help("exec")}`)

Phase 4: 通用命令选项与位置参数扫描（除 exec 外的全部命令）
   └── 遍历剩余 tokens：
       - 遇 -h / --help -> result.help = true，返回（除非已处于 "--" 之后）
       - 遇 "--" -> 剩余全部 token 作为 positional
       - 遇公钥形态位置参数（`swarm member set|rm`、`swarm authority update` 中匹配 `/^--[A-Za-z0-9_-]{41}$/` 的 Base64URL 43 字符公钥）-> 作为 positional
       - 遇全局选项（--json / --swarm / --state-dir / --store-gateway）：
         * --json -> flags.json = true（重复传 --json 允许幂等或报错：统一按"重复非可重复选项报错"或幂等，建议与其余选项一致报错 `Duplicate option --json.`）
         * --state-dir -> 若已设置（无论前置还是后置）报 `Duplicate option --state-dir.`，否则写入 flags.stateDir
         * --store-gateway -> 同上，经 publicUrl() 校验写入 flags.storeGateway
         * --swarm -> 追加至 swarms 数组并更新 flags.swarm = value
       - 遇命令自有布尔/值/可重复选项（如 -o/--output、--type、--agent、--param）-> 按 COMMAND_SPECS[path] 校验并记录
       - 其余 -> push 到 result.positional
```

#### 2. 全局选项作用域与冲突校验（Phase 4 结束后统一执行）

1. **`--swarm` 数量规则**：
   - `acceptsSwarm === "none"`（`daemon *`、`config *`、`store *`、`doctor`、`mcp`、`bundle *`、`swarm list/use/join/connect/rm`）：若
     `swarms.length > 0`，`syntax("${path} does not accept --swarm.")`（退出码
     `2`）。
   - `acceptsSwarm === "multi"`（仅 `binding set`、`binding rm`）：允许
     `swarms.length >= 0`，全部存入 `result.bindingSwarms = swarms`；支持
     `--swarm a binding set ... --swarm b` 混合前后置。
   - `acceptsSwarm === "single"`（其余全部命令，含
     `binding list`、`binding resolve`、`profile`、`exec`、`open`、`fs *`、`swarm status/sync/member/request/authority`、`template *`、`skill *`）：若
     `swarms.length > 1`，`syntax("Single-domain operations accept at most one --swarm.")`（退出码
     `2`）。
2. **`--json` 禁用命令**：
   - `mcp`：`syntax("--json is not supported for mcp; stdout is reserved for MCP JSON-RPC.")`（退出码
     `2`）。
   - `daemon run`：`syntax("--json is not supported for daemon run; diagnostics are written to stderr.")`（退出码
     `2`）。
   - `fs cat`：保持现有行为
     `syntax("--json is not supported for fs cat; stdout is reserved for raw file content.")`（注意：现有
     `cli.ts` L1611 已禁止 `fs cat --json`，与 `hub-cli.ts`
     L820 存在分歧——本次统一在解析层禁止或明确放开；按既有契约保持禁止并清理
     `hub-cli.ts` 死分支）。
3. **URI authority 与 `--swarm` 冲突校验（退出码 `2`）**：
   - 抽取共享函数
     `assertSwarmTargetConsistent(uriSwarm: string | undefined, flagSwarm: string | undefined, resolveSwarmUrl: (ref: string) => string)`：
     - 当 `uriSwarm !== undefined && flagSwarm !== undefined`
       时，分别解析两者的规范 Swarm URL（含 `local` 与 Hub Swarm alias）；
     - 若规范 URL 不同，立即抛出 `syntax(\`Target URI selects Swarm
       "${uriSwarm}" which conflicts with --swarm
       "${flagSwarm}".\`)`（退出码 `2`）；
     - 应用于 `fs ls`、`fs stat`、`fs cat`、`fs get`、`open`、`binding resolve`
       以及 Hub Swarm 转发路径。

#### 3. `open` / `exec` 前导 `/` 本地路径与 Swarm 路径消歧规则（对齐 `3bae839d`）

- **现状问题**：`cli-daemon.ts` L248 `resolveLocalPathIfPresent(input)` 对
  `input.startsWith("/") && !input.startsWith("//")` 做了特殊排除（仅当
  `lstat(resolve(input))` 存在时才当作本地路径，否则原样返回），但 `cli.ts`
  L4248 在未传 `--swarm` 时仍会把不存在的前导 `/`
  路径交给 Daemon，导致在未显式传 `--swarm` 时可能被误按默认 Swarm 路径解析。
- **统一消歧规则**（同时落地在 `cli-daemon.ts` 的
  `resolveOpenOrExecTarget(input, explicitSwarm)` 与
  `daemon-session-registry.ts`）：
  1. 若匹配 `ipab://`、`ipfs://`、`builtin://` 或合法 CID（`CID.parse`
     成功）→ 直接按远程/内置引用处理，不探测本地文件系统。
  2. 若为明确相对路径（`./`、`../`、`.\`、`..\`、`.`、`..`）、`.car`
     结尾、或 Windows 盘符绝对路径（`C:\...`）→ 严格按本地路径解析，不存在则直接报
     `ENOENT` 错误。
  3. 若为 POSIX 风格前导 `/`
     裸路径（`input.startsWith("/") && !input.startsWith("//")`）：
     - 先 `lstat(resolve(input))`：若宿主机本地存在 → 严格按本地路径处理；
     - 若宿主机本地不存在且用户**未显式传 `--swarm`**
       → 直接报本地路径不存在错误（退出码 `1`，提示“若要指向 Swarm 路径，请使用
       `ipab://<swarm><path>` 或显式传入 `--swarm`”）；
     - 仅当宿主机本地不存在且用户**显式传了 `--swarm`**
       → 回退按该 Swarm 下的路径（去前导 `/`）解析。

---

### Q04：`ipab fs get TARGET [-o DIRECTORY] [--raw]` 通用导出设计

#### 1. 现状诊断

- `apps/cli/src/get.ts` 的 `getBundle(store, cid, output)` 首行即调用
  `await openBundle(CID.parse(cid), ...)`，因此**只支持合法 Bundle**，导出
  `runs/2026-12-11/<runId>/output` 等普通 UnixFS 目录或单文件时直接报
  `Not a Content Bundle`。
- `daemon-api.ts` 的 `handleStoreExport()` 仅支持
  `parseNameReference(ref)`（`ipab://`）或裸 CID，不支持
  `ipfs://<CID>[/<subpath>]` 或当前 Swarm 下的相对路径（如 `runs/.../output`）。
- `hub-cli.ts` 未实现 `fs get`，Hub Swarm 无法直接导出。

#### 2. 统一目标解析（与 `fs ls/stat/cat` 共用）

- `TARGET` 支持与 `fs stat` 完全一致的语法（复用
  `parseFsReadTarget(target, { allowRoot: true, allowTrailingSlash: true })`，并额外兼容
  `builtin://<name>`）：
  - `ipab://<swarm>/<path>`
  - `ipfs://<CID>[/<subpath>]`
  - `<path>`（当前/指定 `--swarm` 下的相对或前导 `/` 路径，如
    `runs/2026-12-11/r1/output`）
  - 裸 `<CID>`（回退视为 `ipfs://<CID>`）
  - `builtin://<name>`（从内置 CAR blocks 直接导出）

#### 3. 节点类型判定与 Artifact 解包逻辑

新增通用导出引擎 `apps/cli/src/fs-export.ts`（取代旧 `get.ts` 的单一
`getBundle`）：

1. **解析目标 CID 与路径元信息**：
   - 通过 `resolveFsReadRequest` / `resolveUnixfsPath`（或 HubClient 的
     `stat` + 递归 block 拉取）解析得到 `targetCid` 与规范路径 `sourcePath`。
2. **Artifact 解包判定（默认解包，`--raw` 跳过）**：
   - 若 `!raw`：尝试以 `tryOpenArtifact(store, targetCid)` 检验是否为 IPAB
     Artifact 包装节点（检查 `.bundle.yaml` + Artifact Schema 并读取 `payload`
     CID）；
   - 若是 Artifact：将实际导出根节点切换为
     `exportCid = artifact.payloadCid`，记录
     `unwrapped: true`、`artifactCid: targetCid`；
   - 若不是 Artifact 或传了
     `--raw`：`exportCid = targetCid`，`unwrapped: false`。
3. **节点类型分类（基于 `store.read(exportCid)` / CID codec）**：
   - **`directory`（含 Bundle 目录与普通 UnixFS 目录）**：
     - 递归遍历 UnixFS 目录树（复用 `bundleLimits.depth` / `bundleLimits.files`
       / `bundleLimits.bytes` 或可配置安全上限，校验每条相对路径无 `..` 越界）；
     - 同时检查根目录是否含 `.bundle.yaml` 以标记
       `kind: "bundle" | "directory"`。
   - **`file`（普通 UnixFS 文件）** 或 **`raw` / `dag-cbor` 单块节点**：
     - 视为单文件导出，流式读取字节（受总字节上限保护），标记
       `kind: "file" | "raw" | "cbor"`。

#### 4. 单文件 vs 目录落盘行为与目标冲突处理

- **共用安全校验**：对目标落盘路径的每一级已存在祖先目录执行
  `lstat`，禁止穿越符号链接（延续 `get.ts` 安全不变量）。
- **场景 A：导出目标为目录（`directory` / `bundle`）**：
  - 未传 `-o`：在 `tmpdir()` 下创建 `ipab-get-<rand>`
    目录（`mkdtemp`），写入完整目录树。
  - 传入 `-o DIR`：
    - 若 `DIR` 不存在 → 递归创建并写入；
    - 若 `DIR` 已存在且为**空目录** → 写入；
    - 若 `DIR` 已存在且为**非空目录**或**普通文件** → 拒绝覆写，抛出
      `HostError("Destination already exists and is not an empty directory.", 1, "DESTINATION_EXISTS")`（遵循
      `scaffoldFiles` 既有安全边界）。
- **场景 B：导出目标为单文件（`file` / `raw` / `cbor`）**：
  - 推导默认文件名 `fileName`：`sourcePath` 的最后一段 basename；若目标为裸
    `ipfs://<CID>` 无 subpath，使用 `<cid>.bin`（`cbor` 用 `<cid>.cbor`）。
  - 未传 `-o`：创建临时目录 `ipab-get-<rand>`，落盘至 `<tmpDir>/<fileName>`。
  - 传入 `-o PATH`：
    - 若 `PATH` 已存在且为**目录**（或用户传的路径以 `/` 或 `\` 结尾）→ 落盘至
      `join(PATH, fileName)`（若该目标文件已存在则报 `DESTINATION_EXISTS`）；
    - 若 `PATH` 不存在 → 视为目标文件路径，确保父目录存在后以
      `wx`（防覆盖）写入该文件；
    - 若 `PATH` 已存在且为**文件** → 拒绝覆写，报 `DESTINATION_EXISTS`。

#### 5. Daemon 路由与 JSON 输出契约

- Daemon 端点：复用并升级 `POST /v1/store/export`（`mode: "get"`，兼容 `target`
  / `swarm` / `destination` / `raw` / `refresh`），并在 `HubClient` 新增
  `exportTarget()` 支持 Hub Swarm 的 `fs get`。
- JSON 返回形状（`stdout`）：
  ```json
  {
    "target": "runs/2026-12-11/r1/output",
    "swarm": "local",
    "targetCid": "bafy...",
    "cid": "bafy...",
    "kind": "directory | bundle | file | raw | cbor",
    "unwrapped": false,
    "raw": false,
    "destination": "/abs/path/to/exported",
    "filesWritten": 12,
    "bytesWritten": 40960
  }
  ```
- 人类可读输出：单行或多行摘要（导出类型、目标路径、文件数与字节数）。

---

### Q06：统一 `ipab session` 数据模型、`SessionStatus v2` 8 状态映射与 `session list` 契约

#### 1. 现状数据源与 ID 关系

当前运行实例分散在两处：

1. **活跃/近期会话（`DaemonSessionRegistry` +
   `<stateDir>/swarm-daemon/sessions.json`）**：
   - 主键 `sessionId`（格式 `s1`, `s2`, ...），关联字段
     `runId: string | null`（UUID，来自 `PreparedRun.runId`）。
   - 已完整实现 `SessionStatus v2`
     8 状态：`starting | active | detached | disconnected | closing | finished | interrupted | crashed`，附带结构化
     `reason?: SessionStatusReason`。
2. **终态执行历史（`state.sqlite` 的 `runs` 表，`history.ts`）**：
   - 主键 `id`（即 `runId` UUID）。
   - 状态字段为旧 3 值：`status: "succeeded" | "failed" | "cancelled"`，含
     `appCid`、`argv`、`startedAt`、`endedAt`、`appExitCode`、`outputCid`、`outputPath`、`error`、`retention`。

#### 2. 合并数据模型与去重 / ID 解析规则

在 `DaemonService` 层引入统一视图 **`UnifiedSessionRecord`**（对外仍统一以
`sessionId` 为主标识）：

- **去重关联规则**：
  - 若 `SessionRegistry` 中某条记录 `s` 具有 `s.runId`，且 `runs` 表中存在
    `id === s.runId`：两条记录合并为同一逻辑条目，以 `s.sessionId` 为主
    `sessionId`，保留 `runId: s.runId`，并从 `RunRecord` 补齐
    `outputPath`、`startedAt`、`endedAt`、`appExitCode`、`logPath`、`retention`。
  - 若 `runs` 表中某条历史记录 `r` 不存在于当前
    `SessionRegistry`（如历史归档或早期未经过 SessionRegistry 的运行）：以
    `sessionId: r.id`、`runId: r.id`、`archived: true` 呈现。
- **ID 查找解析规则（`resolveSessionOrRun(id)`）**：
  1. 精确匹配 `SessionRegistry.sessions.get(id)`（如 `s1`）；
  2. 若未命中，按 `SessionRegistry` 中 `s.runId === id` 查找；
  3. 若仍未命中，查 `state.runs` 表 `state.run(id)`；
  4. 均未命中抛出 `HostError(\`Session "${id}" not found.\`, 1,
     "SESSION_NOT_FOUND", "daemon")`。
- **`RunRecord["status"]` → `SessionStatus v2` 精确映射**：

| `RunRecord.status` | 映射后的 `SessionStatus v2` | 默认 `reason.code`                                             |
| :----------------- | :-------------------------- | :------------------------------------------------------------- |
| `"succeeded"`      | `"finished"`                | `"completed"`                                                  |
| `"cancelled"`      | `"interrupted"`             | `"user_cancelled"`                                             |
| `"failed"`         | `"crashed"`                 | `"app_exit_nonzero"`（若 `appExitCode !== 0`）或 `"app_error"` |

#### 3. `ipab session list` 过滤、归档与分页契约

- **默认行为（无 `--all` 且无 `--status`）**：
  - 返回 `SessionRegistry` 中除 `finished` 之外的全部会话（即
    `starting | active | detached | disconnected | closing | interrupted | crashed`），不扫描
    `runs` 历史归档表——与 `docker ps`
    心智一致，保证默认列表轻量且聚焦需关注的运行态/异常会话。
- **传入 `--all` 或 `--status finished`
  或时间/分页过滤（`--since`/`--until`/`--before`）**：
  - 合并 `SessionRegistry` 全部条目与 `runs` 表归档记录（按上述 `runId` 去重）；
  - 按 `updatedAt ?? endedAt ?? openedAt` 倒序排列，同时间戳按 `sessionId`
    倒序稳定排序。
- **过滤参数**：
  - `--status <STATUS>`：严格校验为 `SessionStatus v2`
    8 枚举之一（`starting|active|detached|disconnected|closing|finished|interrupted|crashed`），无效值报退出码
    `2`；
  - `--app <APP>`：解析为规范 `appCid`（支持 CID、`builtin://` 名称），过滤
    `appCid === resolved`；
  - `--since <RFC3339>` / `--until <RFC3339>`：复用 `history.ts` 的
    `timestamp()` 严格 RFC3339 校验，校验 `since < until`；
  - `--limit <N>`：正整数（上限沿用 `history.limit` 校验范围，默认
    `config["history.limit"]`）；
  - `--before <ID>`：基于合并排序游标取 `<ID>` 之后的下一页，JSON 返回
    `{ sessionStatusVersion: 2, sessions: [...], nextBefore: string | null }`。

---

### Q07：`session show/view/call/close/kill/rm` Daemon HTTP 路由与客户端契约

#### 1. Daemon HTTP 端点矩阵（`daemon-api.ts` + `daemon-client.ts`）

| CLI 命令                   | Daemon HTTP 端点              | 现状     | 请求体 / 查询参数                                                                         | 响应要点                                                                                                       |
| :------------------------- | :---------------------------- | :------- | :---------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------- |
| `session list`             | `GET /v1/sessions`            | **扩展** | `?all=true&status=...&app=...&since=...&until=...&limit=N&before=ID`                      | `{ sessionStatusVersion: 2, sessions: UnifiedSessionSummary[], nextBefore: string \| null }`                   |
| `session show <ID>`        | `GET /v1/sessions/:id`        | **扩展** | 无                                                                                        | 活跃态返回 `{ session, tools, views, run? }`；纯归档终态返回 `{ session, tools: [], views: [], run }`          |
| `session view <ID>`        | `POST /v1/sessions/:id/view`  | **新增** | `{ viewUri?: string }`                                                                    | `{ sessionId, mode, status, webUrl, browserHostPath, viewUri, views }`                                         |
| `session call <ID> <TOOL>` | `POST /v1/sessions/:id/call`  | **新增** | `{ tool: string, arguments?: Record<string, unknown> }`                                   | `{ sessionId, tool, isError, content, structuredContent? }`                                                    |
| `session close <ID>`       | `POST /v1/sessions/:id/close` | **复用** | `{ save?: boolean, publishTarget?: string }`                                              | `{ sessionId, status: "finished", saved, outputCid, published? }`                                              |
| `session kill <ID>`        | `POST /v1/sessions/:id/kill`  | **新增** | `{}`                                                                                      | `{ sessionId, status: "interrupted", pid, killed: boolean, reason }`                                           |
| `session rm ...`           | `POST /v1/sessions/rm`        | **新增** | `{ ids?: string[], filters?: { app?, status?, since?, until? }, deleteOutput?: boolean }` | `{ removedSessions: string[], removedRuns: string[], deletedOutputs: string[], failed: Array<{ id, error }> }` |

> 注：原 `POST /v1/runs/list`、`GET /v1/runs/:id`、`POST /v1/runs/remove`
> 可保留为内部底层接口或由 `/v1/sessions/*` 统一替代；`DaemonClient.sessions`
> 补齐 `view()`、`call()`、`kill()`、`rm()` 并扩展 `list()`/`inspect()`。

#### 2. 关键命令细节契约

- **`session show <ID>`**：
  - 活跃/分离态：展示
    `sessionId`、`mode`、`status`、`pid`、`appCid`、`target`、`webUrl`、`revision`、`checkpointsCount`、可用
    `views` 列表与 `tools` 名称及参数概要（`--json` 输出完整 `inputSchema`）。
  - 终态/归档态：展示
    `sessionId`/`runId`、`status`、`reason`、`appCid`、`argv`、`startedAt`/`endedAt`、耗时、`appExitCode`、`outputCid`、`outputPath`、`error`
    与日志路径（若启用）。
- **`session view <ID> [--view-uri URI] [--open | --no-open]`**：
  - 调用 `POST /v1/sessions/:id/view`（底层复用
    `sessionRegistry.viewSession(id, viewUri)`）；
  - 拼装最终
    `effectiveWebUrl`（`webUrl ?? http://127.0.0.1:${port}${browserHostPath}`）；
  - 默认打开浏览器（`--open` 默认 true，`--no-open` 仅输出 URL，与 `open`/`exec`
    极性完全一致）。
- **`session call <ID> <TOOL> [--args JSON | --args-file PATH]`**：
  - `--args` 与 `--args-file` 互斥（同时传报退出码 `2`）；均未传默认 `{}`；
  - 解析为 JSON Object（非 object 报退出码 `2`），调用
    `POST /v1/sessions/:id/call` → 底层复用
    `sessionRegistry.callTool({ sessionId, toolName, args })`；
  - 若下游工具返回 `isError: true`，以退出码 `1` 退出并将错误内容输出至
    `stderr`（`--json` 时仍输出完整 JSON 到 `stdout`）。
- **`session close <ID> [--save | --discard] [--publish TARGET]`**：
  - `--save` 与 `--discard` 互斥（同时传报退出码 `2`）；
  - `--publish TARGET` 与 `--discard` 互斥（同时传报退出码 `2`），仅传
    `--publish` 未传 `--save` 时隐式设置 `save = true`；
  - 映射至 `POST /v1/sessions/:id/close` 的
    `{ save: true | false | undefined, publishTarget }`。
- **`session rm (SESSION_ID... | FILTERS) [--delete-output] [--yes]`**：
  - 显式 ID 与过滤条件（`--app`/`--status`/`--since`/`--until`）二选一互斥；
  - 安全保护：
    - 拒绝删除仍处于活跃/关闭中态（`starting | active | detached | closing`）的会话（提示先
      `session close` 或 `session kill`）；
    - 对 `disconnected` 且进程仍存活的会话拒绝清理（提示先 `session kill`）；
    - 按过滤条件批量删除或传 `--delete-output` 时，非 `--yes`
      在 TTY 下要求交互确认，非 TTY 且无 `--yes` 直接报退出码 `2`；
    - 清理时同步从 `SessionRegistry`（`sessions.json`）移除对应终态条目，若关联
      `runs` 表记录则调用 `removeHistory()` 释放 `Ownership` / 删除日志，传
      `--delete-output` 时同时从 `local` Swarm 删除对应的
      `runs/<date>/<runId>/output` 绑定。

---

### Q09：`hub-cli.ts` 并入 `ipab swarm` 路由合并与 `@ipab/hub` 边界

#### 1. 命令合并与拆分映射

| 原命令                                                 | 新命令                                                                                   | 执行路径与合并逻辑                                                                                                                                                                                                                                                                                                                                                                         |
| :----------------------------------------------------- | :--------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab swarm members` + `ipab hub member list`          | `ipab swarm member list [--url URL --owner PUBKEY] [--refresh \| --no-refresh]`          | **统一入口**：① 若传 `--url`/`--owner` → 直连 `HubClient.listMembers()`；② 否则解析目标 Swarm：若为已登记 Hub Swarm → `HubClient.listMembers()`；若为内置 `local` Swarm → 返回单成员（本机账户公钥 + `["read","write"]` + 本机 Profile）或复用 `DaemonClient.swarms.members()`。输出列顺序与 JSON 字段统一对齐 `{ swarm, alias?, mode, members: [{ publicKey, permissions, profile }] }`。 |
| `ipab hub member add PUBKEY [--permissions]`           | `ipab swarm member set PUBLIC_KEY [--permissions PERMS] [--url URL --owner PUBKEY]`      | 调用 `HubClient.mutateMember({ op: "set", publicKey, permissions })`（默认 `["read","write"]`）。若目标为 `local` Swarm，报明确错误（本地 Swarm 不支持成员管理）。                                                                                                                                                                                                                         |
| `ipab hub member remove PUBKEY`                        | `ipab swarm member rm PUBLIC_KEY [--url URL --owner PUBKEY]`                             | 调用 `HubClient.mutateMember({ op: "remove", publicKey })`。                                                                                                                                                                                                                                                                                                                               |
| `ipab hub request list`                                | `ipab swarm request list [--url URL --owner PUBKEY]`                                     | 调用 `HubClient.listRequests()`。                                                                                                                                                                                                                                                                                                                                                          |
| `ipab hub request review ID --approve [--permissions]` | `ipab swarm request approve REQUEST_ID [--permissions PERMS] [--url URL --owner PUBKEY]` | 独立动作子命令，调用 `HubClient.reviewRequest(requestId, "approve", permissions)`。                                                                                                                                                                                                                                                                                                        |
| `ipab hub request review ID --reject`                  | `ipab swarm request reject REQUEST_ID [--url URL --owner PUBKEY]`                        | 独立动作子命令，不再接受 `--permissions`，调用 `HubClient.reviewRequest(requestId, "reject")`。                                                                                                                                                                                                                                                                                            |
| `ipab hub authority update KEYS...`                    | `ipab swarm authority update HUB_PUBLIC_KEY... [--url URL --owner PUBKEY]`               | 至少 1 个公钥位置参数（移除冗余 `--hub-key` 选项），调用 `HubClient.updateAuthority(keys)` 并更新本地 `hub-swarms.json` 中的 `knownAuthorityEpoch`/`lastSeq`/`lastHeadCid`。                                                                                                                                                                                                               |
| `ipab swarm remove`                                    | `ipab swarm rm URL_OR_ALIAS`                                                             | 仅更名，逻辑保持不变（先查 `hub-swarms.json`，再回退旧 `state.swarms()` 清理）。                                                                                                                                                                                                                                                                                                           |

#### 2. 模块组织与 `@ipab/hub` 边界

- `apps/cli/src/hub-cli.ts` 保留为纯内部模块（可重命名为 `swarm-hub-cli.ts`
  或保持文件名但仅导出 `runHubSwarmAdminCommand` 与
  `runHubSwarmOperation`），彻底删除 `case "hub ui"` 分支与 `hub-ui.ts` 导入。
- `@ipab/hub`（`apps/hub`、`ipab-hub`
  可执行文件）**完全不动**：服务端初始化（`ipab-hub init`）、无 Owner 私钥运行（`ipab-hub serve`）继续独立部署，客户端只持有 Owner/Member
  Ed25519 私钥并通过 `HubClient` 发起签名请求。

---

### Q11：`builtin://<name>` 与 `builtin://schema/<name>` 统一切换方案

#### 1. 规范映射表（零旧前缀兼容）

| 旧引用                        | 新规范 URI                             | 类别                                   |
| :---------------------------- | :------------------------------------- | :------------------------------------- |
| `builtin:app.system-console`  | `builtin://console`                    | 内置保留系统 App（`reserved: true`）   |
| `builtin:app.swarm-explorer`  | `builtin://swarm-explorer`             | 内置标准 App                           |
| （预留，见 Q12）              | `builtin://swarm-admin`                | 未来内置 Owner 管理 App 命名空间       |
| `builtin:node-app.v1`         | `builtin://schema/node-app.v1`         | 内置只读 Schema（`appSchemaCid`）      |
| `builtin:project-template.v1` | `builtin://schema/project-template.v1` | 内置只读 Schema（`templateSchemaCid`） |

#### 2. 解析器与全链路触点改造

新增统一解析模块 `apps/cli/src/builtin-uri.ts`（或并入 `builtins.ts`）：

- `parseBuiltinUri(input: string): { kind: "app"; name: string } | { kind: "schema"; name: string } | undefined`
  - 匹配 `/^builtin:\/\/schema\/([a-z0-9][a-z0-9.-]*)$/i` →
    `{ kind: "schema", name }`
  - 匹配 `/^builtin:\/\/([a-z][a-z0-9-]*)$/i` → `{ kind: "app", name }`
  - 任何其他 `builtin:` 开头字符串（含废弃的
    `builtin:app.*`、`builtin:node-app.v1`）抛出
    `HostError('Invalid builtin URI. Use builtin://<app> or builtin://schema/<name>.', 2, 'INVALID_BUILTIN_URI')`。
- **各文件精确改动**：
  1. `apps/cli/src/builtin-apps.ts`：
     - 将 `system-console` 条目的对外名称改为
       `name: "console"`（`directory: "bundles/system-console"`，`reserved: true`），CAR 构建产物为
       `dist/builtins/app.console.car`（同步更新
       `apps/cli/scripts/build.mjs`）。
     - `swarm-explorer` 保持 `name: "swarm-explorer"`，URI 为
       `builtin://swarm-explorer`。
  2. `apps/cli/src/builtins.ts`：
     - `pins`（重构为 `BuiltinAppEntry[]`，见 Q13 去 pin 化）使用
       `uri: "builtin://${name}"`；
     - `resolveReservedBuiltinApp(reference, builtins)` 仅识别
       `builtin://console`（以及可选裸名或严格要求 `builtin://`
       URI——推荐**严格匹配 `builtin://<name>`** 避免与本地文件名冲突，仅在
       `exec` 解析时先判 `parseBuiltinUri`）。
  3. `apps/cli/src/app-definition.ts` & `apps/cli/src/template-definition.ts`：
     - `appBuiltinAlias = "builtin://schema/node-app.v1"`；
     - `templateBuiltinAlias = "builtin://schema/project-template.v1"`；
     - `schemaAlias(source)` 改为检测 `source.startsWith("builtin://")`。
  4. `apps/cli/src/name-reference.ts`：
     - `formalName()` 拒绝 `builtin:` / `builtin://` 前缀（保持
       `name.startsWith("builtin:")` 拦截）。
  5. `apps/cli/src/cli-daemon.ts`、`apps/cli/src/cli.ts`、`apps/cli/src/daemon-api.ts`、`apps/cli/src/daemon-session-registry.ts`、`apps/cli/src/authoring.ts`、`apps/cli/src/state.ts`、`apps/cli/src/explorer-host.ts`、`apps/cli/src/system-console.ts`：
     - 所有 `startsWith("builtin:")` 判定收口到 `parseBuiltinUri()` /
       `isBuiltinUri()`；
     - `bundles/*/ipab.yaml`、`.bundle-type.yaml`、`templates/*`
       中检查是否使用了 `builtin:node-app.v1` /
       `builtin:project-template.v1`，若有则同步替换为
       `builtin://schema/...`（`packages/bundle/test/bundle.test.ts`
       若有引用一并更新）。
- **持久化记录影响**：`state.sqlite` 中 `runs`、`associations`、`swarm`
  UnixFS 树存储的都是规范 **CID**（而非 `builtin:` 别名），因此切为 `builtin://`
  **不影响任何已持久化 CID 或 Bundle 哈希**。

---

### Q12：取消 `daemon ui` 与 `hub ui` 后的承接与清理方案

#### 1. 现状核实（避免实现阶段黑洞）

1. **原 `ipab daemon ui`**：
   - `daemon.ts` 的 `serveDaemon()` 在 `/` 提供只读 HTML（由 `daemon-ui.ts` 的
     `renderDaemonUiHtml()` 渲染）并在 `/api/status` 返回
     `DaemonStatusSnapshot`。
   - 同时仓库已完整内置 `bundles/system-console`（即新 URI
     `builtin://console`），已具备基于 `system-console.ts`
     的实时连接状态、Session/Run 检查、日志读取、诊断事件与关闭会话能力，且完整支持浏览器宿主（`/ui/sessions/:id`）与 MCP
     Apps 原生嵌入。
2. **原 `ipab hub ui`**：
   - 现有 `hub-ui.ts` + `hub-ui-html.ts` + `apps/cli/src/hub-ui-app/`（由
     `apps/cli/scripts/build.mjs` 中 `viteBuild` 打包至
     `dist/hub-ui/`）是一个**独立回环 HTTP + React BFF 服务器**，并非 IPAB App
     Bundle。
   - 核实 `bundles/` 目录：**目前不存在 `bundles/swarm-admin` 包**；现有
     `bundles/swarm-explorer`
     仅包含只读 Hub 状态观测面板（`HubPanel.tsx`），不含 Owner 签名审批/成员写操作。

#### 2. 明确的承接与清理决策（零黑洞）

1. **`daemon ui` 清理与承接**：
   - **CLI**：彻底移除 `ipab daemon ui` 命令；所有系统控制台需求统一由
     `ipab exec builtin://console`（支持 `--open`/`--no-open` 与 MCP
     `session_exec`）承接，纯命令行状态查询由 `ipab daemon status` 承接。
   - **Daemon HTTP 侧**：保留 `/health`、`/v1/*`、`/mcp`、`/ui/sessions/*`；保留
     `daemon-ui.ts` 中的 `DaemonStatusSnapshot` 类型与
     `GET /api/status`（或收敛至 `GET /v1/daemon/status`，移除 `/` 的
     `renderDaemonUiHtml()` 静态 HTML 渲染，消除双套 Console UI 维护负担）。
2. **`hub ui` 清理与 `builtin://swarm-admin` 边界**：
   - **本次实施直接清理**：移除 `ipab hub ui` 命令，以及专属于它的
     `apps/cli/src/hub-ui.ts`、`apps/cli/src/hub-ui-html.ts`、`apps/cli/src/hub-ui-app/`、`apps/cli/test/hub-ui.test.ts`
     与 `apps/cli/scripts/build.mjs` 中的 `viteBuild` 步骤（同时移除
     `apps/cli/package.json` 的 `typecheck` 中对 `src/hub-ui-app/tsconfig.json`
     的检查及仅服务于 `hub-ui-app`
     的前端 devDependencies，如确认无其他测试依赖）。
   - **Owner 管理能力无缺口**：全部 Owner 远程签名管理能力已完整收编至
     `ipab swarm member list/set/rm`、`ipab swarm request list/approve/reject`、`ipab swarm authority update`。
   - **明确 `builtin://swarm-admin`
     为独立后续 Idea**：本 Idea（`cli-command-redesign`）聚焦 CLI 命令体系重整，不在本次新建完整 React+MCP
     Apps 的 `bundles/swarm-admin` 应用；仅在 `builtin://` 命名规范中预留
     `builtin://swarm-admin`，未来开发完成后直接按 `builtinApps` 标准注册即可经
     `ipab exec builtin://swarm-admin` 启动，无需改动 CLI 命令树。

---

### Q13：彻底移除 `pin`/`unpin` 的全链路清理与 SQLite 存量数据兼容

#### 1. 全仓库 `pin`/`unpin` 依赖链盘点

- **CLI 与帮助**：`cli.ts`（`pin`、`unpin`、`pin list`、`pin show`
  命令定义、解析、执行分支）、`cli-daemon.ts`（如有转发）。
- **Daemon API 与 Client**：
  - `daemon-api.ts`：`GET /v1/store/pins`、`POST /v1/store/pins`、`GET /v1/store/pins/:ref`、`DELETE /v1/store/pins/:ref`、`handleStorePinAdd()`、`pinReference()`。
  - `daemon-client.ts`：`client.store.pins` / `pin()` / `unpin()` /
    `pinShow()`。
- **Daemon MCP**：`daemon-mcp.ts` 移除 `fs_pin` 工具定义与 `handleToolCall`
  分支；`DaemonMcpBackend` 移除 `fsPin`。
- **核心模块**：
  - `apps/cli/src/pins.ts`：**整文件删除**（需先将 `builtins.ts` 对 `NamedPin`
    类型与 `state.ts` 中 `this.builtins` 的内置 App 查找剥离为独立的
    `BuiltinAppEntry` 类型，不再借用 `NamedPin` 概念！）。
  - `swarm.ts`：移除 `pinNameSubscription()` 等仅供 `ipab pin` 调用的函数。
  - `doctor.ts` / `daemon-api.ts`：移除 `legacyPinCount` 检查与过时 pin 提示。

#### 2. 本地 SQLite 状态库（`state.sqlite`）存量表兼容与清理策略

现有 `state.sqlite` 中可能存在两张旧表：`content_pins` 与
`legacy_named_pins`，以及 `holds` 表中对应的 `ipab:<id>:pin:<uuid>` 记录。

- **零破坏兼容原则**：
  - `State` 初始化时**不再建新表** `content_pins` /
    `legacy_named_pins`，也**不因旧表存在而报错**（`state-storage.ts` 的
    `schemaPage()` 仅校验 `identity` 和 `holds` 两张核心表，不受影响）。
  - **一次性自动清理 / 惰性释放**：在 `store gc`（以及
    `recoverInactive()`）执行时，若检测到 `holds` 表中存在以 `ipab:<id>:pin:`
    开头的旧 pin owner 记录（且无活跃进程 PID）：
    1. 通过 `store.recoverOwner(owner, () => [])` +
       `store.reconcile(owner, () => [])` 在 `@ipab/ipfs-store`
       中安全释放该旧 pin owner；
    2. 从 `holds` 表删除该记录；
    3. 若 `content_pins` / `legacy_named_pins` 表存在，执行
       `DROP TABLE IF EXISTS content_pins; DROP TABLE IF EXISTS legacy_named_pins;`。
  - 如此保证：老用户升级 CLI 后打开已有 `--state-dir` 不会崩溃，且下次运行
    `ipab store gc` 时自动清理历史遗留 pin 占用的块，无死锁、无孤儿 hold。

---

### Q14：移除 `pin`/`unpin` 后 `store gc` 的 GC Roots 安全不变量核验

逐一核实全仓库所有 `store.retain(owner, roots)`
调用点（共 7 类 owner），确认**没有任何有效业务数据依赖用户态 `content_pins`**：

| #   | GC Root 类别                                      | Owner 命名模式                             | 维护位置                                                                                                   | 移除 `pin` 后是否安全                                                                                                                                                       |
| :-- | :------------------------------------------------ | :----------------------------------------- | :--------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **`local` Swarm 完整 UnixFS 树**                  | `LOCAL_SWARM_HOLD_OWNER`                   | `swarm.ts`（L386/399/451）                                                                                 | **安全**：每次 `local` Swarm 写入新 HEAD/State Root 均直接更新该固定 owner，覆盖树下全部路径（含 `runs/.../output`、模板、绑定、Skill 与用户 `fs set`/`fs publish` 内容）。 |
| 2   | **运行中 Session / 活跃操作临时锁**               | `Ownership`（`ipab:<id>:<op>:<uuid>`）     | `history.ts`（L224）、`ipc.ts`（L235/544）、`space.ts`、`publish-source.ts`、`daemon-api.ts`（L3602/4026） | **安全**：由 `holds` 表记录当前活跃 PID，`recoverInactive()` 仅在进程死亡且无 `recordId` 时回收。                                                                           |
| 3   | **未清理 Run/Session 的输出保留**                 | `history:<runId>`                          | `history.ts` `saveHistory()`（L333）                                                                       | **安全**：`holds.recordId = record.id`，`recoverInactive()` 显式跳过 `if (hold.recordId)`；直到 `session rm` 调用 `removeHistory()` 才释放。                                |
| 4   | **Swarm 同步缓存与发布过程**                      | `swarm.ts` 各 Swarm 缓存/发布 owner        | `swarm.ts`（L2209/2315/2753/3457）、`swarm-fs-core.ts`（L1598）                                            | **安全**：独立于 `content_pins`，直接写入 `ipfs-store` retention。                                                                                                          |
| 5   | **Artifact 版本历史链**                           | 挂在 `local` Swarm 树或远端 Swarm 状态根下 | `swarm.ts` / `publish-source.ts`                                                                           | **安全**：Artifact 节点通过 DAG link 指向 `previous` 与 `payload`，只要当前路径在 Swarm UnixFS 树中可达，`ipfs-store` GC 遍历 DAG 自动保留整条可达链。                      |
| 6   | **本地已同步 Skill 缓存**                         | `skills.ts` 安装 owner                     | `skills.ts`（L840）                                                                                        | **安全**：独立调用 `context.store.retain(owner, [installation.cid])`。                                                                                                      |
| 7   | **原用户态 `content_pins` / `legacy_named_pins`** | `ipab:<id>:pin:<uuid>`                     | `pins.ts`（移除）                                                                                          | **需同步修正 `history.ts` L289**：移除 `state.isPinOwner(hold.owner)` 跳过条件，改为按 Q13 策略在 `recoverInactive()` 中清理遗留 `pin:` hold。                              |

**额外核验不变量**：

- `apps/cli/src/daemon-api.ts` 的 `POST /v1/store/gc` 在调用 `store.gc()`
  前应确保活跃 Session（`DaemonSessionRegistry` 中非终态会话的
  `bundleCid`、`appCid`、checkpoint `bundleCid`）均已由对应的运行中 `Ownership`
  或 `local` Swarm 持有。经查：`openSession`/`execSession`
  在生命周期内持续持有运行态 `Ownership`（直至进程退出并转交
  `saveHistory`），因此不存在 GC 误删活跃会话依赖块的窗口。

---

### Q15：`binding` / `template` / `skill` / `bundle assemble` 与全线 `rm` 改造方案

#### 1. `register` → `binding`（含新增 `binding resolve`）

- **命令重命名**：`binding list`、`binding set SCHEMA APP [--swarm S]... [--replace]`、`binding rm SCHEMA [--swarm S]...`、`binding resolve TARGET_OR_SCHEMA [--refresh | --no-refresh]`。
- **Daemon API**：
  - 新增 `POST /v1/swarms/bindings/resolve`（请求体
    `{ targetOrSchema: string, swarm?: string, refresh?: boolean }`），复用
    `DaemonService.createMcpBackend().appResolve` 的核心解析逻辑：
    1. 若 `targetOrSchema` 为 `builtin://schema/<name>` 或合法 Schema CID（先经
       `schemaAlias()` 解析，再检验是否为 Schema 块或直接查绑定表）→ 按 Schema
       CID 解析绑定；
    2. 否则按 Bundle 目标（`ipab://`、`ipfs://`、本地路径或 Swarm 路径）打开 Bundle（`shallow: true`）提取
       `bundle.schemaKey` → 查询
       `swarmAssociation(ctx, url, schemaCid)`，若无 Swarm 绑定则回退内置
       `builtins.defaults.get(schemaCid)`；
    3. JSON 返回：`{ target: string | null, schemaCid: string, appCid: string, source: string, builtinDefault: boolean }`；
    4. 未找到绑定时抛出 `HostError(..., 1, "NOT_FOUND")`。
  - 内部 `BindingRequest.kind` 保持 `"register"` 或同步改名为
    `"binding"`（同步改为 `"binding"` 更清晰，全仓无外部兼容约束）。

#### 2. `templates` → `template` & `skills` → `skill`

- **`template`**：`template list`、`template show`、`template set`、`template rm`（原
  `templates remove`）、`template render`。错误文案中所有 `ipab templates ...`
  同步改为 `ipab template ...`。
- **`skill`**：
  - `skill list`、`skill show`、`skill set`、`skill rm`、`skill sync`。
  - **`skill rm [NAME] [--type SCHEMA]...` 彻底消除 `--global` 类型分裂**：
    - 位置参数
      `NAME`（可选，0 或 1 个）：指定要删除的全局 Skill 名称，沿用 kebab-case（`1..64`
      字符）校验；
    - `--type SCHEMA`（可重复）：指定要解除关联的 Schema（支持 CID 或
      `builtin://schema/<name>`）；
    - 校验：至少提供 `NAME` 或至少一个 `--type`，否则
      `syntax("skill rm requires NAME and/or at least one --type SCHEMA.")`（退出码
      `2`）。
    - 底层调用
      `removeSwarmSkill(ctx, url, { globalName: positional[0], types })`（完全复用现有实现，仅 CLI 入参形态重整）。
  - **`skill sync --replace`**：替换 `--override-existing`，底层传递给
    `manageSkills(..., { overrideExisting: Boolean(parsed.options.replace) })`。

#### 3. `build` → `bundle assemble` 与全线 `rm` 动词统一

- `ipab build [SOURCE] [-o FILE] [--replace] [--no-import]` 完整迁入
  `ipab bundle assemble [SOURCE] [-o FILE] [--replace] [--no-import]`，保留
  `--no-import` 免 Daemon 离线快速路径（`cli.ts` L2267）。
- 全线删除命令统一为
  `rm`：`fs rm`、`session rm`、`swarm rm`、`swarm member rm`、`binding rm`、`template rm`、`skill rm`。所有内部错误提示中的
  `remove` 同步替换为 `rm`。

---

### Q17：`daemon start / stop / restart / run / status` 精确控制链路

#### 1. 现状与缺口

- 现有 `daemon.ts` 已具备：
  - `daemonClientEndpoint(stateDir)`：读取
    `<stateDir>/swarm-daemon/endpoint.json` 并请求 `GET /health`（Bearer
    token 鉴权 + 校验 `pid` 与 `stateDir` + `api === "v1"`）；
  - `ensureDaemon(stateDir, env)`：持 `swarm-daemon/launch` 目录锁，以
    `detached: true` 拉起子进程并轮询 `daemonResponsive()` 等待就绪；
  - `serveDaemon()`：已内置 `POST /v1/daemon/shutdown`（Bearer 鉴权 → 置
    `shuttingDown = true` → 返回 `{ ok: true }` → 触发 `options.onShutdown()`
    触发前台 `AbortController` 优雅排干并释放锁与删除 `endpoint.json`）。
- **关键缺陷**：
  1. `ensureDaemon()` L777 当前 spawn 的参数为
     `["--state-dir", resolve(stateDir), "daemon"]`，重整后裸 `ipab daemon`
     只显示帮助，**必须改为
     `["--state-dir", resolve(stateDir), "daemon", "run"]`**；
  2. 缺少 `GET /v1/daemon/status` 端点供 CLI `daemon status`
     获取丰富状态（`pid`、`port`、`stateDir`、`startedAt`、`uptimeMs`、`activeSessions`、`swarmsCount`）；
  3. 缺少 `stopDaemon(stateDir)` 客户端控制函数与
     `daemon start/stop/restart/status` CLI 路由。

#### 2. 五个子命令的精确行为与退出码

| 命令                        | 控制链路                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 边界场景与退出码                                    |
| :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------- |
| **`ipab daemon`**（裸命令） | 无副作用，直接输出 `daemon` 命令组帮助                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 退出码 `0`                                          |
| **`ipab daemon run`**       | 原裸 `ipab daemon` 的前台实现（免自动拉起、禁止 `--json`/`--swarm`），持锁运行并在 `SIGINT`/`SIGTERM` 或收到 `/v1/daemon/shutdown` 时优雅排干退出                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 正常退出 `0`；已被其他 daemon 占锁时报错 `1`        |
| **`ipab daemon start`**     | ① 先调 `daemonClientEndpoint(stateDir)`：若已在运行，幂等返回 `{ status: "already_running", pid, port, stateDir }`（退出码 `0`）；<br>② 若未运行，调 `ensureDaemon(stateDir, env)`（内部持 launch 锁、spawn `daemon run`、轮询 `/health` 就绪，超时 15s）；<br>③ 再次读取 `daemonClientEndpoint(stateDir)` 返回 `{ status: "started", pid, port, stateDir }`                                                                                                                                                                                                                                                                                | 启动成功或已在运行均返回 `0`；启动失败/超时返回 `1` |
| **`ipab daemon stop`**      | ① 调 `daemonClientEndpoint(stateDir)`；若返回 `null`（未运行）→ 返回 `{ running: false, stopped: false }`，stderr 提示 `Daemon is not running for <stateDir>.`，**退出码 `1`**（与 `systemctl` / 显式停止不存在服务语义区分，便于脚本判断）；<br>② 若运行中 → 发送 `POST /v1/daemon/shutdown`（携带 `Authorization: Bearer <token>`）；<br>③ 轮询等待（间隔 100ms，上限 10s）：`!alive(pid)` **且** `(await daemonClientEndpoint(stateDir)) === null`；<br>④ 正常退出返回 `{ running: false, stopped: true, pid, stateDir }`（退出码 `0`）；若超时仍存活返回 `HostError("Timed out waiting for daemon to stop.", 1, "DAEMON_STOP_TIMEOUT")` | 停止成功 `0`；未运行 `1`；超时 `1`                  |
| **`ipab daemon restart`**   | ① 调内部 `stopDaemon(stateDir, { ignoreNotRunning: true })`（若未运行则静默忽略，不报错）；<br>② 调 `startDaemon(stateDir, env)` 拉起新实例并探测就绪；<br>③ 返回 `{ status: "restarted", previousPid: pid \| null, pid, port, stateDir }`                                                                                                                                                                                                                                                                                                                                                                                                  | 成功 `0`；停止超时或启动失败 `1`                    |
| **`ipab daemon status`**    | ① 调 `daemonClientEndpoint(stateDir)`（**绝不触发 `autoStart`**！）；<br>② 若返回 `null` → 输出 `{ running: false, stateDir }`（人类可读：`Daemon is not running (state-dir: ...)`），**退出码 `1`**；<br>③ 若运行中 → 调用新增 `GET /v1/daemon/status` 返回 `{ running: true, pid, port, stateDir, startedAt, uptimeMs, activeSessions, totalSessions, swarmsCount }`，**退出码 `0`**                                                                                                                                                                                                                                                      | 运行中 `0`；未运行 `1`                              |

---

### Q18：`apps/cli/src/daemon-mcp.ts` 对齐清单与边界界定

基于对 `daemon-mcp.ts`
全部 39 个工具的逐项核查，将改造划分为**本次必须同步变更**与**明确延后/保持稳定**两类：

#### 1. 本次必须同步变更（纳入本 Idea 实施范围）

| MCP 工具                                          | 变更类型           | 具体改造内容                                                                                                                                              |
| :------------------------------------------------ | :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`fs_pin`**                                      | **直接移除**       | 从 `MCP_TOOLS`、`handleToolCall`、`DaemonMcpBackend` 与测试中彻底移除，与 CLI 移除 `pin`/`unpin` 保持 100% 一致。                                         |
| **`fs_get`**                                      | **描述与能力对齐** | 更新 description 去掉旧 `builtin:` 提及改为 `builtin://`；说明支持 Bundle 检视/读取与普通路径指引，与新 `fs get` 语义一致。                               |
| **`session_list`**                                | **能力增强**       | 新增可选参数 `includeArchived?: boolean`（默认 `false`，与 CLI `session list --all` 对齐），为 `true` 时合并 `runs` 归档记录并映射至 `SessionStatus v2`。 |
| **`session_inspect`**                             | **能力增强**       | 支持传入活跃 `sessionId` 或归档 `runId`，统一返回活跃态/终态详情（与 CLI `session show` 共享后端）。                                                      |
| **`session_kill`**                                | **新增工具**       | 参数 `{ sessionId: string }`，调用 `sessionRegistry.killSession(sessionId)` 强杀卡死会话进程，与 CLI `session kill` 对齐。                                |
| **`session_open` / `session_exec`**               | **URI 对齐**       | 参数说明与解析逻辑全面切换为 `builtin://<name>`（如 `builtin://console`），移除 `builtin:app.*` 示例。                                                    |
| **`app_resolve` / `app_associate` / `skill_set`** | **URI 对齐**       | Schema 参数示例与校验切换为 `builtin://schema/<name>`（如 `builtin://schema/node-app.v1`）。                                                              |

#### 2. 明确界定保持不变 / 延后对齐的边界（本次不破坏既有 MCP 工具名）

- `swarm_list` / `swarm_status` / `swarm_members` / `swarm_meta` /
  `swarm_sync`：已与新 `ipab swarm` 高度对齐，保持不变。
- `fs_ls` / `fs_stat` / `fs_cat` / `fs_set` / `fs_rm` / `fs_search`：已与新
  `ipab fs` 1:1 同构，保持不变。
- `fs_history`：本次保留作为只读查询归档历史的兼容工具，但其底层直接委托给合并后的统一 Session/Run 查询逻辑（后续独立 MCP
  v2 整理时可考虑下线）。
- `app_list` / `app_resolve` / `app_associate`：本次暂不更名为
  `binding_*`，避免同时冲击外部 MCP 客户端的既有工具名依赖；其底层与 CLI
  `binding list/resolve/set/rm` 共享同一套 Daemon 服务。
- `template_*` / `skill_*` / `profile_*` / `config_get` / `daemon_status` /
  `session_ui_*`：命名已为单数且与新 CLI 对齐，本次仅同步内部 `builtin://`
  校验。

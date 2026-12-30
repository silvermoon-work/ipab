# IPAB 命令参考

本文档是 IPAB `0.3.0`（L0 `ipab-kernel` +
L1 本地宿主壳，`@ipab/cli`）的权威 CLI 命令参考。所有命令、子命令、选项与退出码均以
[`apps/cli/src/cli-spec.ts`](../apps/cli/src/cli-spec.ts) 和
[`apps/cli/src/cli/parse.ts`](../apps/cli/src/cli/parse.ts)
为准；任何命令也可通过 `ipab <command> --help` 查看实时帮助。

> **历史命令隔离说明**：IPAB `0.3.0` 之前四层 Swarm / Local Daemon
> CLI 中已移除的命令（`swarm`、`template`、`skill`、`store`、`profile`、`daemon`）与选项（如
> `--swarm`、`--store-data-dir`）不再受支持。详见文末
> [已移除的历史命令与选项（0.3.0 之前）](#已移除的历史命令与选项030-之前)
> 及归档文档
> [`docs/archive/pre-0.3-cli-reference.md`](archive/pre-0.3-cli-reference.md)。

## 两层命令架构（15 顶层入口）与全局选项规则

```text
ipab [--state-dir PATH | --remote NAME] [--json] COMMAND [ARGS...]
```

### 顶层入口总览

| 层级                                    | 顶层入口  | 子命令 / 职责                                                                                                                                                 |
| --------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **L0 内容树与 Bundle（`ipab-kernel`）** | `fs`      | `ls` / `stat` / `cat` / `get` / `set` / `rm` — 读写、导出与删除内容树路径                                                                                     |
|                                         | `bundle`  | `build` / `assemble` / `inspect` / `import` — 构建、组装、检查与导入 Content Bundle                                                                           |
|                                         | `app`     | `list` / `inspect` / `set` / `rm` — 管理 `/ipab/apps` 下的 App                                                                                                |
|                                         | `binding` | `list` / `inspect` / `set` / `rm` / `resolve` — 管理 `/ipab/bindings` 下的 Schema-to-App 绑定                                                                 |
| **L1 宿主、服务、会话、信任与网关**     | `host`    | `run` / `status` / `stop` / `service-spec` — 运行、检查、停止本地 L1 宿主壳或生成 OS 守护配置                                                                 |
|                                         | `service` | `register` / `list` / `inspect` / `authorize` / `enable` / `disable` / `start` / `stop` / `restart` / `update` / `remove` / `reset-failed` — 管理常驻 L1 服务 |
|                                         | `session` | `list` / `inspect` / `suspend` / `kill` / `request` / `notify` / `logs` / `wait` / `note (get\|set\|history)` — 管理交互活动与交接笔记                        |
|                                         | `open`    | 通过绑定或指定 App 打开目标内容                                                                                                                               |
|                                         | `exec`    | 直接运行一个 App                                                                                                                                              |
|                                         | `trust`   | 本地开发：`init` / `enroll` / `approve` / `revoke`；L0 权威：`inspect` / `evaluate` / `list` / `install` / `apply`                                            |
|                                         | `mcp`     | 在 stdio 上桥接本地或远端 L1 MCP 工具                                                                                                                         |
|                                         | `config`  | `list` / `get` / `set` / `unset` — 管理本地宿主配置                                                                                                           |
|                                         | `doctor`  | 诊断本地 `ipab-kernel`、状态目录与信任就绪状态                                                                                                                |
|                                         | `gateway` | `status` / `identity (init\|import\|rotate\|show)` — 检查本地 Gateway 状态与管理 mTLS 身份                                                                    |
|                                         | `remote`  | `add` / `list` / `remove` / `test` — 管理并测试远端 Gateway 工作台别名                                                                                        |

### 全局选项与参数解析规则

| 全局选项           | 说明                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `--state-dir PATH` | 覆盖本地状态目录（优先于 `IPAB_STATE_DIR` 与默认路径）。与 `--remote` 互斥。                        |
| `--remote NAME`    | 指向已通过 `ipab remote add` 注册的远端 Gateway 工作台别名（仅可指定一次）。与 `--state-dir` 互斥。 |
| `--json`           | 输出机器可读 JSON（`fs cat` 与 `mcp` 不支持 `--json`；对它们传入 `--json` 将返回退出码 `2`）。      |
| `-h`, `--help`     | 显示根帮助或指定命令组/子命令帮助。                                                                 |
| `-V`, `--version`  | 输出 `@ipab/cli` 版本号。                                                                           |

- 全局选项可在命令前或子命令后传递，但在 `--`
  之后的所有参数都会按位置参数或透传参数原样传递，不再被 CLI 解析。
- `open`、`exec`、`service register`、`service update` 支持在 `--`
  后附带透传给 App 的参数（`-- ARGS...`）。
- 仅限本地工作台的命令（不可与 `--remote` 联用）：
  - `host run`、`host service-spec`、`host service-install|service-start|service-status|service-uninstall`
  - `trust init`、`trust enroll`、`trust approve`、`trust revoke`
  - `config list|get|set|unset`、`doctor`、`bundle build`、`bundle diff`
  - `gateway status`、`gateway identity init|import|rotate|show`
  - `remote add|list|remove|test`
  - 对本地专用命令传入 `--remote` 会直接拒绝（`LOCAL_ONLY`，退出码
    `1`；本地开发信任命令返回 `INVALID_ARGUMENT`，退出码 `2`）。

### 退出码与 JSON 错误信封

| 退出码 | 含义                                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `0`    | 执行成功                                                                                                                        |
| `1`    | 运行时错误、宿主未启动（`HOST_NOT_RUNNING`）、远端不可用（`REMOTE_UNAVAILABLE`）、本地专用限制（`LOCAL_ONLY`）或 IPC / 权威拒绝 |
| `2`    | 参数或语法错误（`INVALID_ARGUMENT`，例如未知选项、参数个数不符、互斥选项冲突、未知配置键）                                      |
| `3`    | CAS / 路径冲突（`PATH_CONFLICT`、`content.pathConflict`、`content.headConflict`）                                               |

启用 `--json` 时，失败响应以 JSON 写入 stdout，结构为：

```json
{
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "Unknown option \"--swarm\" for \"exec\". Run ipab --help."
  }
}
```

当底层返回结构化诊断信息时，会附带 `details`（或 `detail` / `status`）字段。

---

## L0 内容树与 Bundle 命令

<a id="content-path-encoding"></a>

### 字面路径与 URI 转义

CLI 和 MCP 的内容树路径、`fs set` / `fs_set` 的绑定路径、本地来源与
`--output` / `output`、Bundle 内部文件名，以及 Host/Gateway JSON 的
`target.path` 都是**字面路径**。不要把其中的 `#` 或 `%` 改写为转义串。
给 shell 参数加引号，例如
`ipab fs get '/demo/C#/%20literal.txt' -o ' copy #%.txt'`。

读取目标也可用裸 CID 或 `ipfs://<CID>/<子路径>`。URI 子路径按 `/` 分段，各段
只解码一次。HTTP `GET /v1/content/{file,car}` 的 `path` 则是**整个绝对路径**
编码一次，`root` 必填（`head` 或显式 CID）。`+` 是加号，不是空格；发送端可用
`%2B`。两种传输不要混用：

| 字面文件路径        | `ipfs://<CID>/` 后缀    | 显式根下的 HTTP `path=` 值   |
| ------------------- | ----------------------- | ---------------------------- |
| `issue #37.md`      | `issue%20%2337.md`      | `%2Fissue%20%2337.md`        |
| `100% complete.txt` | `100%25%20complete.txt` | `%2F100%25%20complete.txt`   |
| `C#/%20literal.txt` | `C%23/%2520literal.txt` | `%2FC%23%2F%2520literal.txt` |
| `C#/ literal.txt`   | `C%23/%20literal.txt`   | `%2FC%23%2F%20literal.txt`   |

例如当前树的 JSON inspect 请求使用
`{"target":{"root":null,"path":"/demo/C#/%20literal.txt"}}`；对应 GET 为
`/v1/content/file?root=head&path=%2Fdemo%2FC%23%2F%2520literal.txt`。
`/notes/a%GGb.txt` 可作字面 JSON 路径；在 URI 中应写 `notes/a%25GGb.txt`。
URI 中的裸 `#`、`?`、空格、`%GG`、无效 UTF-8、段内 `%2F` 和点段会被拒绝；
HTTP 内容查询中的裸 `#`、坏转义、空段、点段、重复或缺失键返回
`400 / INVALID_INPUT`。浏览器活动链接的 `#` 仍是能力片段，不应转义或公开。
逻辑路径要求 NFC；导入本地普通目录时名称转为 NFC，碰撞会在上传前拒绝。
导出不以 CID 替换不安全的文件名，Windows 设备名和其他落盘限制仍适用。

配套版本：Bundle/Builder `0.3.0-rc.1`，Kernel、平台制品和 Kernel Client
`0.3.1-rc.1`（ABI `1.0.0`），Open SDK `0.2.0-rc.1` 与 Viewer SDK
`0.3.0-rc.1`。先确认配套依赖可用，再升级 Host Client、Host、CLI；停止旧的
常驻 Host/Gateway/Kernel，升级后重启、重连 MCP，并核对远端 Host 版本。
既有对象不需要改名或迁移。回退时先暂停相关写入，整体恢复兼容版本并重启，
不要为旧版本改名、重建或清理对象。

### `fs` — 内容树文件系统

目标路径 `TARGET` 支持内容树路径（如 `/`、`/notes/readme.md`）或直接内容寻址
`ipfs://<cid>[/<subpath>]`。

| 命令                                                                                        | JSON | 说明                                                                                                                      |
| ------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------- |
| `ipab fs ls [TARGET] [--all] [--recursive]`                                                 | 是   | 列出目录项（默认 `/`）；`--all` 包含 `.` 开头隐藏项                                                                       |
| `ipab fs stat [TARGET]`                                                                     | 是   | 查看路径或 CID 的元数据（默认 `/`）                                                                                       |
| `ipab fs cat TARGET [--entry] [--raw] [--offset BYTES] [--bytes COUNT]`                     | 否   | 将文件内容输出到 stdout；`--entry` 读取 Bundle 入口文件；`--raw` 跳过 TTY 二进制保护；`--bytes` 最大 `67108864`（64 MiB） |
| `ipab fs get TARGET [-o\|--output PATH]`                                                    | 是   | 导出文件、目录或 Bundle 到本地路径                                                                                        |
| `ipab fs set PATH SOURCE_OR_CID [--expect OLD_CID \| --replace] [--expected-head HEAD_CID]` | 是   | 上传本地文件/目录/CAR 或直接绑定已有 CID 到 `PATH`（不可为 `/`）；`--expect` 与 `--replace` 互斥，冲突返回退出码 `3`      |
| `ipab fs rm PATH [--expect OLD_CID] [--expected-head HEAD_CID]`                             | 是   | 删除内容树路径绑定，支持 `--expect` 与 `--expected-head` CAS 保护                                                         |

```sh
ipab fs ls / --json
ipab fs stat /notes/readme.md
ipab fs cat /docs/guide --entry
ipab fs get /docs/guide -o ./guide
ipab fs set /notes/readme.md ./readme.md --replace
ipab fs rm /notes/readme.md --expect bafy...
```

#### 本机私有路径

默认空间 `shared` 可被共享；`--private` 显式选择同一工作台的另一棵树。
两者可有同名地址，互不覆盖。普通本机私域使用同一内核的持久根
`local/default`，与 Runtime Home 根分离。`fs scope PATH` 只查询策略，
不检查内容是否存在，也不创建私根。每个空间的 `/`
是直接边界，后代均继承，不能就地改域。
`fs ls/stat/cat/get/set/rm` 和在线 `bundle inspect/import` 均可选 `--private`。

```sh
ipab fs scope /project/state --private --json
ipab fs set /project/state ./state.json --private
ipab fs snapshot --private --json
ipab fs stat ipfs://<private-head>/project/state --private
ipab fs cp /reference /project/reference --from-space shared --to-space private
ipab fs cp /project/report /published/report --from-space private --to-space shared --expose
ipab fs get /project/state --private --car --output ./backup.car
```

- `fs snapshot` 返回所选树的头与游标；用已记录的头读取尚保留的历史。
  `--expected-head` 与路径条件用所选树做 CAS，冲突不会自动覆盖或重试。
- `fs cp`
  先固定源版本和选中节点的 CID，再在目标树直接绑定，不搬运 CAR，不复制父链或旁支。
  默认要求目标不存在；`--expect CID` 与 `--expected-head CID`
  在同一次目标提交中生效。
  私有到共享需要 `--expose`（SDK 为 `expose: true`），且不得复制整个私有根。
  提交回执丢失时结果未知，先重新读取目标，不会自动重试。
  `fs mv` 只接受同域当前路径，使用一次提交；跨域请显式复制并核对，再另行删除。
- `fs set ... --from-space private` 不可直接绑定到共享路径，`app set` 和
  `binding set`
  也拒绝显式私有来源。这不是对已知裸 CID 的全局发布控制。
- 本机私有导出必须指定 `--output`；`--car` 保留 CAR，不加则物化文件或目录。
  导出副本脱离路径保护。受管目录打包和上传仍拒绝包含旧私有库状态的来源。

本机客户端使用
`L1IpcClient.localContent`（`scope`、`private`、`copy`、`move`），
MCP 的 `fs_ls`、`fs_stat`、`fs_set`、`fs_get` 可传 `space: "private"`；
`fs_scope`、`fs_snapshot`、`fs_copy`、`fs_move` 使用同一空间及 CAS 规则。
显式私有能力不支持 `--remote`。旧客户端继续访问共享树。

普通 Workbench 和 Gateway 固定绑定 `main`，事件仅订阅 `roots=main`。
它们不列举私根，不接受外传 `rootId`、私有句柄或根管理。未来 Sync 只从 `main`
快照的可达 DAG 与 `roots=main` 增量同步，事件断档重取 `main` 快照，不列根、
扫描块库或通过全库探针推断私有内容。

私有根用于防呆、防误发布和防跨设备误写；路径和事件隔离不是加密。一个共享块库中，
已知裸 CID（包括历史目录 CID）可能被读取、`probe` 或增量上传复用，不保证
`missing`
或 403。CID 可读不证明某私有路径存在；要求裸 CID 也不可读时须使用独立授权或物理隔离。

私根归属校验失败不会回退到 `main`。旧 `private-v1` 不会自动迁移、打开或删除；
没有有效新归属时，旧库痕迹会阻止初始化普通私域。回退前应停写、停宿主并保留
共享库、Host 数据库、归属凭据和旧目录；旧版本不能读取新的持久私根。

### `bundle` — Content Bundle 构建与检查

| 命令                                                                                             | JSON | 说明                                                                                         |
| ------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------- |
| `ipab bundle build [SOURCE] [-o\|--output PATH] [--output-dir DIR] [--replace]`                  | 是   | （仅本地）构建确定性 ABI §4.1 Content Bundle 或 Schema CAR（默认当前目录）                   |
| `ipab bundle assemble [SOURCE] [-o\|--output PATH] [--output-dir DIR] [--replace] [--no-import]` | 是   | 按 `ipab.build.yaml` 配方组装 Content Bundle CAR，默认同时导入内核（`--no-import` 跳过导入） |
| `ipab bundle inspect TARGET`                                                                     | 是   | 检查本地目录、`.car`、类型文件或内核路径/CID 的 Bundle 结构与清单                            |
| `ipab bundle diff BASE TARGET`                                                                   | 是   | 只读离线对比本地 Bundle 根 CID、目录或 `.car`，可混用                                        |
| `ipab bundle import SOURCE`                                                                      | 是   | 校验并增量导入本地 `.car` 或 Bundle 目录到 `ipab-kernel`                                     |

```sh
ipab bundle build ./my-bundle --output-dir dist --replace
ipab bundle assemble ./my-app --json
ipab bundle inspect ./dist/my-bundle.car
ipab bundle import ./dist/my-bundle.car
```

### `bundle diff` — 离线版本对比

`BASE` 是旧版，`TARGET` 是新版。每侧可用完整 Bundle 根 CID、本地 Bundle 目录或
单根 Bundle `.car`。目录沿用 `.bundle-ignore`
与 Bundle 构建校验，已有 CAR 应放在树外
或明确忽略。支持本地绝对/相对路径；若目录名恰好是 CID，请加 `./`。不接受 URI、
内容树路径、网络共享或 `--remote`；退役的 `--swarm` 是未知选项。

目录和 CAR 不依赖内容库。CID 仅从选定状态目录读取（`--state-dir` 优先于
`IPAB_STATE_DIR`，再取系统默认目录）；缺失即报错，不换库、不联网。无需预先运行
L1
Host 或 L0；命令仅在需要 CID 时借用或按需启动本机 L0，退出时只停自行启动的进程。
比较不导入、不修改输入或内容树绑定。内核启动时可能产生运行期文件，因此状态目录
不能位于参与比较的 Bundle 目录内。

```sh
# before 与 after 是有效的本地 Bundle 目录；先在树外构建 after.car。
ipab bundle build ./after --output ./after.car
ipab bundle diff ./before ./after.car --json

# 比较已保存的根 CID（例如先在该状态目录运行 Host，用 fs set 绑定两版并记录 CID，
# 再运行 ipab --state-dir ./state host stop；以下替换为实际 CID）。
ipab --state-dir ./state bundle diff <baseCid> <targetCid>
```

默认输出双方根 CID、`A`/`D`/`M` 路径和 unified diff；非严格 UTF-8 或含控制字节的
文件使用原始字节数和 SHA-256。重命名为删除加新增；文本转二进制只报告一条摘要。
`--json` 返回单个 v1 对象，无 `result` 包装。CID 为 CIDv1；组内按相对路径的
UTF-16 码元升序，清单变更按字段名排序。以下用占位符表示实际根 CID：

```json
{
  "version": 1,
  "baseCid": "<baseCid>",
  "targetCid": "<targetCid>",
  "added": [
    {
      "path": "notes.md",
      "kind": "text",
      "patch": "--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1,1 @@\n+Notes\n"
    }
  ],
  "removed": [
    {
      "path": "old.bin",
      "kind": "binary",
      "before": {
        "bytes": 1,
        "hash": {
          "algorithm": "sha256",
          "value": "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d"
        }
      },
      "after": null
    }
  ],
  "modified": [
    {
      "path": ".bundle.yaml",
      "kind": "text",
      "patch": "--- a/.bundle.yaml\n+++ b/.bundle.yaml\n@@ -1,3 +1,3 @@\n-title: Old\n+title: New\n entry: README.md\n type: .bundle-type.yaml\n"
    }
  ],
  "manifestChanges": [
    { "field": "title", "change": "modified", "before": "Old", "after": "New" }
  ]
}
```

`manifestChanges` 比较根 `.bundle.yaml` 声明的
`version`、`title`、`description`、
`entry`、`type`、`preview`。`change` 为 `added`、`removed` 或 `modified`，`null`
表示缺失，空字符串和版本 `0` 则保留。仅注释/排版变化时只生成文件补丁；
`.bundle-type.yaml` 按普通文件比较。无差异时四组全为 `[]`，默认输出
`No changes.`。

每侧上限为 128 MiB 块负载、65,536 条 CAR 记录、20,000 个文件及 128 MiB 展开文件
字节；CAR 编码开销预算为每条记录 128 字节（以记录上限计）。沿用 Bundle 库的
单块、深度和校验限制。每个变更文本最多 500,000 行，超出编辑矩阵预算时完整输出
对应区间的删除与新增。所选输出格式总上限为 64 MiB UTF-8；超限不输出部分差异。

有无变化均退出 `0`；引用、读取、校验和超限错误退出 `1`，语法错误退出 `2`。
默认诊断写 stderr；`--json` 错误沿用 `error` 信封，输入错误含 `details.side`
（`base` 或 `target`）。

### `app` — App 注册表（`/ipab/apps`）

| 命令                                                                                         | JSON | 说明                                                          |
| -------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------- |
| `ipab app list`                                                                              | 是   | 列出 `/ipab/apps` 下已注册的 App                              |
| `ipab app inspect APP`                                                                       | 是   | 按短名（`/ipab/apps/<name>`）或 CID 查看 App 清单与元数据     |
| `ipab app set NAME SOURCE_OR_CID [--expect OLD_CID \| --replace] [--expected-head HEAD_CID]` | 是   | 注册或更新 `/ipab/apps/<NAME>`（接受本地 CAR/目录或已有 CID） |
| `ipab app rm NAME [--expect OLD_CID] [--expected-head HEAD_CID]`                             | 是   | 移除 `/ipab/apps/<NAME>`（不隐式删除 `/ipab/bindings` 绑定）  |

### `binding` — Schema-to-App 绑定（`/ipab/bindings`）

| 命令                                                                                         | JSON | 说明                                                                                         |
| -------------------------------------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------- |
| `ipab binding list`                                                                          | 是   | 列出 `/ipab/bindings` 下全部 Schema-to-App DAG 绑定                                          |
| `ipab binding inspect SCHEMA_CID`                                                            | 是   | 查看指定 `SCHEMA_CID` 的 App 绑定                                                            |
| `ipab binding set SCHEMA_CID APP [--expect OLD_CID \| --replace] [--expected-head HEAD_CID]` | 是   | 将 `SCHEMA_CID` 绑定到 App（短名或 CID），在 `/ipab/bindings/<SCHEMA_CID>` 建立真实 DAG 链接 |
| `ipab binding rm SCHEMA_CID [--expect OLD_CID] [--expected-head HEAD_CID]`                   | 是   | 移除 `/ipab/bindings/<SCHEMA_CID>` 绑定                                                      |
| `ipab binding resolve TARGET_OR_SCHEMA_CID`                                                  | 是   | 解析目标 Bundle 路径/CID 或 Schema TID 对应的绑定 App CID                                    |

---

## L1 宿主、服务、会话与信任命令

### `host` — L1 本地宿主壳生命周期

L1 宿主壳通过本地 UDS（macOS/Linux）或 Named
Pipe（Windows）提供控制面 IPC，不开启任何未授权回环 TCP 端口（远端访问仅在显式配置 mTLS
Gateway 后启用）。

| 命令                                                                                                                                                               | JSON | 说明                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab host run [--init-trust] [--trust-root PATH] [--node-bin PATH] [--lease-ttl-ms N] [--max-bg-activities N] [--bg-idle-ttl-ms N] [--maintenance-interval-ms N]` | 是   | （仅本地）在前台运行 L1 宿主壳。`--trust-root <PATH>` 须指向只读 Ed25519 冷根公钥 JWK 文件；`--init-trust` 必须与 `--trust-root <PATH>` 联用 |
| `ipab host status`                                                                                                                                                 | 是   | 检查运行中的 L1 宿主壳与 L0 内核看门狗状态                                                                                                   |
| `ipab host stop`                                                                                                                                                   | 是   | 有序关闭运行中的 L1 宿主壳                                                                                                                   |
| `ipab host service-spec [--platform darwin\|linux\|win32] [--exec-path PATH] [--trust-root PATH] [--node-bin PATH]`                                                | 是   | 只读预览当前用户登录托管；目标机运行 `service-install` 绑定真实路径                                                                          |
| `ipab host service-install [--trust-root PATH] [--node-bin PATH]`                                                                                                  | 是   | 注册并后台启动已初始化的工作台                                                                                                               |
| `ipab host service-start` / `ipab host service-status`                                                                                                             | 是   | 显式恢复或查看注册及实际 IPC 就绪状态                                                                                                        |
| `ipab host service-uninstall`                                                                                                                                      | 是   | 停止并移除托管注册，保留工作台数据和 Trust                                                                                                   |

```sh
ipab trust init
ipab host run --trust-root <stateDir>/local-trust/root.jwk.json --init-trust
ipab host status --json
ipab host service-spec --platform linux
ipab host stop
```

在正常登录的非提升账户下使用托管：macOS 14+ 需要 Aqua GUI 用户域；
Linux 需要 systemd 252+ 用户总线及活动的 `graphical-session.target`；
Windows 11 x64 需要 Explorer Startup 和系统 .NET Framework 4.x 编译器。
不保证登录前运行。`host stop` 对已托管的宿主等待退出，并暂停本次登录；
前台宿主仍采用原停机请求契约。移除后重装可更新已固定的 Node/CLI 路径。
`service-status` 在受管进程尚未退出时报告 `stopping`；停机超时报告
`failed` / `STOP_TIMEOUT`，并保留暂停。只有原生管理器确认退出且该代次不再持有
工作台锁时才报告 `stopped`。卸载超时保留 `removing` 并报告 `STOP_TIMEOUT`；
确认进程退出后，重试 `service-uninstall` 完成清理。

`service-spec` JSON 升为 `schemaVersion: 2`，安装与恢复操作使用
`installArgv`、`startArgv`、`uninstallArgv`。Windows 导出
`WindowsStartupServiceSpec`，不再导出 SCM 类型、构造器、账户或命令字段；
旧 `--account` 不再接受。预览不能直接注册为服务。遗留 SCM 注册由其原安装者
检查并移除，IPAB 不接管或修改系统服务。

### `service` — 常驻 L1 服务编排

常驻服务采用 systemd 风格显式生命周期：注册后默认停用且未启动，必须通过
`service authorize` 签发绑定当前 L0 信任纪元的授权后方可 `enable` 自动启动或
`start` 运行。

| 命令                                                                                                             | JSON | 说明                                                  |
| ---------------------------------------------------------------------------------------------------------------- | ---- | ----------------------------------------------------- |
| `ipab service register SERVICE_ID APP_CID [--restart-policy POLICY] [--contract-version VER] [-- ARGS...]`       | 是   | 注册常驻服务（默认 disabled / stopped）               |
| `ipab service list`                                                                                              | 是   | 列出所有已注册常驻服务及其运行状态                    |
| `ipab service inspect SERVICE_ID`                                                                                | 是   | 查看单个服务定义、运行状态与当前生效授权              |
| `ipab service authorize SERVICE_ID`                                                                              | 是   | 显式签发绑定当前 L0 信任纪元/屏障的启动授权           |
| `ipab service enable SERVICE_ID`                                                                                 | 是   | 启用已授权服务，使其随完整工作台启动自动拉起          |
| `ipab service disable SERVICE_ID`                                                                                | 是   | 停用服务并停止运行中的实例                            |
| `ipab service start SERVICE_ID`                                                                                  | 是   | 启动已注册常驻服务                                    |
| `ipab service stop SERVICE_ID`                                                                                   | 是   | 通过 L0 `session.stop` 停止运行中的常驻服务           |
| `ipab service restart SERVICE_ID`                                                                                | 是   | 干净重启常驻服务                                      |
| `ipab service update SERVICE_ID [--app-cid CID] [--restart-policy POLICY] [--contract-version VER] [-- ARGS...]` | 是   | 更新常驻服务定义（变更 App CID 后需重新 `authorize`） |
| `ipab service remove SERVICE_ID`                                                                                 | 是   | 停止并移除常驻服务注册                                |
| `ipab service reset-failed SERVICE_ID`                                                                           | 是   | 清除服务的熔断失败状态                                |

### `open` 与 `exec` — 启动交互式活动

| 命令                                                                                                                         | JSON | 说明                                                |
| ---------------------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------- |
| `ipab open TARGET [--app APP] [--force-new] [--singleton] [--no-browser] [--participant ID] [--lease-ttl-ms N] [-- ARGS...]` | 是   | 通过绑定 App 或 `--app` 指定的 App 打开内容路径/CID |
| `ipab exec APP [--force-new] [--singleton] [--no-browser] [--participant ID] [--lease-ttl-ms N] [-- ARGS...]`                | 是   | 直接通过 L1 ActivityManager 运行 App（短名或 CID）  |

常用选项：

- `--app APP`（仅 `open`）：显式指定 App 短名或 CID，覆盖 Schema 默认绑定。
- `--force-new`：强制创建新的独立活动，不复用已有活动。
- `--singleton`：按单例模式启动或复用该 App 的活动。
- `--no-browser`：不自动打开浏览器窗口。
- `--participant ID` /
  `--lease-ttl-ms N`：声明参与者标识与初始租约 TTL（毫秒）。
- `-- ARGS...`：将 `--` 之后的所有参数原样透传给目标 App。

```sh
ipab open /notes/readme.md --no-browser --json
ipab open /notes/readme.md --app notes --force-new
ipab exec console --no-browser --json
ipab exec my-tool -- --flag value
```

### `session` — 交互活动控制与交接笔记

| 命令                                                                                                          | JSON | 说明                                                                              |
| ------------------------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------- |
| `ipab session list [-a\|--all]`                                                                               | 是   | 列出活跃与需关注的交互活动；`-a` / `--all` 包含已停止的历史活动                   |
| `ipab session inspect ACTIVITY_ID`                                                                            | 是   | 查看活动详情及其正交状态                                                          |
| `ipab session suspend ACTIVITY_ID`                                                                            | 是   | 通过单次 5s L0 `session.stop` 挂起活动                                            |
| `ipab session kill ACTIVITY_ID`                                                                               | 是   | 通过 L0 `session.kill` 强制终止活动                                               |
| `ipab session request ACTIVITY_ID PAYLOAD [--base64url] [--timeout N]`                                        | 是   | 向运行中的活动发送请求帧并输出响应（`--base64url` 表示负载为 base64url 编码字节） |
| `ipab session notify ACTIVITY_ID PAYLOAD [--base64url]`                                                       | 是   | 向运行中的活动发送单向通知帧                                                      |
| `ipab session logs ACTIVITY_ID [--offset N] [--limit N]`                                                      | 是   | 读取活动最新 L0 会话日志                                                          |
| `ipab session wait ACTIVITY_ID [--after-seq N] [--timeout N]`                                                 | 是   | 长轮询等待游标之后的持久活动事件（`message`、`context`、`terminal`）              |
| `ipab session note get ACTIVITY_ID`                                                                           | 是   | 读取活动当前版本化交接笔记                                                        |
| `ipab session note set ACTIVITY_ID [TEXT] --expected-version N [--clear] [--operation-id ID] [--author NAME]` | 是   | 使用 `--expected-version` CAS 乐观锁更新或清空（`--clear`）活动交接笔记           |
| `ipab session note history ACTIVITY_ID`                                                                       | 是   | 列出活动只追加的交接笔记变更历史                                                  |

> **已弃用的附着子命令**：`ipab session attach ACTIVITY_ID [--participant ID] [--lease-ttl-ms N]`、
> `ipab session heartbeat ATTACHMENT_ID [--lease-ttl-ms N]`、`ipab session detach ATTACHMENT_ID`
> 仅保留命令入口以返回明确错误 `BROWSER_ONLY_ATTACH`；活动附着生命周期完全由 Web
> Host 浏览器连接独占管理。

### `trust` — L0 信任权威与本地开发信任

| 类别     | 命令                                                                    | JSON | 说明                                                                        |
| -------- | ----------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------- |
| 本地开发 | `ipab trust init`                                                       | 是   | （仅本地）在 `<stateDir>/local-trust` 生成 Ed25519 冷根与热签名密钥         |
| 本地开发 | `ipab trust enroll`                                                     | 是   | （仅本地）签发并向运行中的本地 Host 安装单设备本地开发信任名册              |
| 本地开发 | `ipab trust approve APP_CID_OR_NAME`                                    | 是   | （仅本地）为指定 App CID 或 `/ipab/apps/<name>` 签发并应用本地 approve 决议 |
| 本地开发 | `ipab trust revoke APP_CID_OR_NAME`                                     | 是   | （仅本地）为指定 App CID 或 `/ipab/apps/<name>` 签发并应用本地 revoke 决议  |
| L0 权威  | `ipab trust inspect`                                                    | 是   | 查看 L0 信任权威状态（支持 `--remote`）                                     |
| L0 权威  | `ipab trust evaluate APP_CID [--device-id ID]`                          | 是   | 评估 `APP_CID` 的 L0 信任裁决（支持 `--remote`）                            |
| L0 权威  | `ipab trust list APP_CID [--device-id ID] [--after CURSOR] [--limit N]` | 是   | 列出 `APP_CID` 的 L0 信任证据记录（支持 `--remote`）                        |
| L0 权威  | `ipab trust install JWS_OR_FILE`                                        | 是   | 向 L0 安装由冷根签名的信任名册 JWS                                          |
| L0 权威  | `ipab trust apply JWS_OR_FILE`                                          | 是   | 向 L0 应用由热密钥签名的信任决议 JWS（approve/revoke）                      |

```sh
ipab trust init
ipab trust enroll
ipab trust approve console
ipab trust inspect --json
```

### `mcp` — stdio MCP 桥接

```sh
ipab mcp
ipab --remote lab mcp
```

`ipab mcp` 通过 stdio 暴露 L1 MCP 服务端（不支持
`--json`），默认连接本地运行中的 L1 宿主壳，也可配合 `--remote NAME`
代理到远端 mTLS Gateway 工作台。当前暴露的 25 个 MCP 工具：

- **宿主与服务（6）**：`host_status`、`service_list`、`service_inspect`、`service_authorize`、`service_start`、`service_stop`
- **会话与交接笔记（8）**：`session_list`、`session_inspect`、`session_open`、`session_suspend`、`session_kill`、`session_note_get`、`session_note_set`、`session_note_history`
- **信任权威（2）**：`trust_inspect`、`trust_evaluate`
- **App 与内容树（9）**：`app_list`、`fs_ls`、`fs_stat`、`fs_set`、`fs_get`、`fs_scope`、`fs_snapshot`、`fs_copy`、`fs_move`

### `config` — 宿主配置

以下均为仅本地命令，读写 `<stateDir>/config.json`：

| 命令                        | JSON | 说明                   |
| --------------------------- | ---- | ---------------------- |
| `ipab config list`          | 是   | 列出全部有效配置及来源 |
| `ipab config get KEY`       | 是   | 读取单个配置键         |
| `ipab config set KEY VALUE` | 是   | 校验并写入单个配置键   |
| `ipab config unset KEY`     | 是   | 将配置键重置为默认值   |

支持的全部配置键（详见
[`packages/host-client/src/config.ts`](../packages/host-client/src/config.ts)）：

| 配置键                | 类型 / 校验规则                                      | 默认值        | 对应环境变量             |
| --------------------- | ---------------------------------------------------- | ------------- | ------------------------ |
| `bundle.outputDir`    | 非空目录路径（不含 NUL）                             | `"dist"`      | `IPAB_BUNDLE_OUTPUT_DIR` |
| `gateway.enabled`     | 布尔值 `true` 或 `false`                             | `false`       | —                        |
| `gateway.host`        | 裸 IPv4 或 IPv6 字面量地址（不含 `%`）               | `"127.0.0.1"` | —                        |
| `gateway.port`        | `1..65535` 整数端口                                  | `null`        | —                        |
| `gateway.identityRef` | 非机密别名，匹配 `^ref:[A-Za-z][A-Za-z0-9_-]{0,63}$` | `null`        | —                        |

状态目录定位优先级：`--state-dir PATH` >
`IPAB_STATE_DIR` > 系统默认（Windows：`%LOCALAPPDATA%\ipab`；macOS/Linux：`$XDG_DATA_HOME/ipab`
或 `~/.local/share/ipab`）。

### `doctor` — 本地健康诊断

```sh
ipab doctor [--fix] [--json]
```

仅本地命令，用于检查本地
`ipab-kernel`、状态目录、配置文件完整性以及本地信任/设备登记就绪状态；`--fix`
尝试修复可自动修复的本地目录或状态问题。

### `gateway` — 本地 mTLS Gateway 与身份管理

以下均为仅本地命令：

| 命令                                                                                                                                                                                                                                    | JSON | 说明                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ---------------------------------------------------- |
| `ipab gateway status`                                                                                                                                                                                                                   | 是   | 检查本地 Gateway 运行态（不会隐式启动 Host）         |
| `ipab gateway identity init ALIAS --device-id ID [--credentials-dir PATH] [--openssl PATH]`                                                                                                                                             | 是   | 生成新的 P-256 mTLS Gateway 身份（需要 OpenSSL 3.x） |
| `ipab gateway identity import ALIAS --device-id ID --cert PATH --key PATH [--directory PATH] [--directory-key PATH] [--root ID] [--root-key PATH] [--local-projection PATH] [--directory-key-fingerprint HEX] [--credentials-dir PATH]` | 是   | 导入已有 P-256 叶证书与私钥作为 Gateway 身份         |
| `ipab gateway identity rotate ALIAS --device-id ID [--credentials-dir PATH] [--openssl PATH]`                                                                                                                                           | 是   | 将已有 Gateway 身份轮换到新的不可变版本              |
| `ipab gateway identity show ALIAS [--credentials-dir PATH]`                                                                                                                                                                             | 是   | 显示指定 Gateway 身份的元数据与 SHA-256 指纹         |

### `remote` — 远端 Gateway 工作台别名

以下均为仅本地命令，管理通过 `--remote NAME` 连接的远端 mTLS Gateway 工作台：

| 命令                                                            | JSON | 说明                                                                                               |
| --------------------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------- |
| `ipab remote add NAME ORIGIN --device-id ID --identity-ref REF` | 是   | 注册新的远端 Gateway 别名（不覆盖已存在别名）；`--identity-ref` 使用裸身份别名（不含 `ref:` 前缀） |
| `ipab remote list`                                              | 是   | 列出已配置的远端工作台别名                                                                         |
| `ipab remote remove NAME --confirm NAME`                        | 是   | 移除远端别名（需 `--confirm` 二次确认；不删除身份密钥）                                            |
| `ipab remote test NAME`                                         | 是   | 验证远端 Gateway 的 mTLS 连通性并检查状态                                                          |

> `--identity-ref` 接收裸 Gateway 身份别名（如 `client-1`，不带冒号）；`ref:`
> 前缀仅用于本地宿主配置键 `gateway.identityRef`。

```sh
ipab remote add lab https://127.0.0.1:8443 --device-id dev-lab --identity-ref client-1
ipab remote test lab --json
ipab --remote lab fs stat / --json
```

---

## Bundle 开发（底层）

Content Bundle 是符合 ABI §4.1 的确定性 UnixFS 目录与 CAR 制品：

- 使用 `ipab bundle build [SOURCE]` 将符合规范的目录或 Schema 编译为确定性
  `.car` 文件（默认输出到 `bundle.outputDir`，即 `dist`）。
- 使用 `ipab bundle assemble [SOURCE]` 按 `ipab.build.yaml`
  配方组装复杂 Bundle 并默认导入 `ipab-kernel`（传 `--no-import` 仅生成
  `.car`）。
- 使用 `ipab bundle inspect TARGET` 校验清单、Schema 与内容寻址结构，再用
  `ipab bundle import SOURCE` 导入。

### Pin 与共享名称

在 `0.3.0` 中，内容留存与共享命名统一由 L0 `ipab-kernel` 的内容树（`ipab fs set`
/ `ipab app set` / `ipab binding set`）与确定性 CID 链接维护，不再通过已移除的
`ipab store` 或 `ipab swarm` 命令操作。

---

## App 开发（上层 Node Profile）

标准 Open App 协议、宿主/应用通信与交互式会话模型见
[`docs/open-app.md`](open-app.md) 和
[`docs/design-overview.md`](design-overview.md)。

- 开发完成后使用 `ipab bundle assemble` 或 `ipab bundle build` 打包 App
  CAR，通过 `ipab app set <name> <car-or-cid> --replace` 注册到
  `/ipab/apps/<name>`。
- 本地开发运行前，需要通过
  `ipab trust init`、`ipab trust enroll`、`ipab trust approve <name-or-cid>`
  完成 L0 信任批准，随后即可通过 `ipab exec <name>` 或
  `ipab open <target> --app <name>` 启动。

### App CAR 中的源码

App Bundle CAR 仅封装运行与声明所需的确定性制品，源码打包策略由对应
`ipab.build.yaml` 配方决定；如需查阅早期 `0.1.x`–`0.2.x`
时代关于源码附带与旧 Node profile 细节的历史文档，请参见归档参考
[`docs/archive/pre-0.3-cli-reference.md`](archive/pre-0.3-cli-reference.md)。

---

## 已移除的历史命令与选项（0.3.0 之前）

以下旧版四层 Swarm / Local Daemon CLI 命令与选项已在 `0.3.0`
架构切换时移除，**当前 `@ipab/cli` 不再接受这些命令或参数**（传入将返回退出码
`2` / `INVALID_ARGUMENT`）：

| 已移除的旧命令 / 选项                                                                    | 移除原因与 0.3.0 对应方式                                                                                                                                 |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab swarm ...`、`--swarm URL_OR_ALIAS`（如 `ipab exec --swarm work ...`）              | Swarm 抽象与自托管 Hub 已退役（见 [`docs/self-hosted-hub.md`](self-hosted-hub.md)）；跨设备工作台访问改用 `ipab remote` + `--remote NAME` 与 mTLS Gateway |
| `ipab daemon start\|stop\|restart\|run\|status`                                          | 旧回环 HTTP Daemon 已由零 TCP 本地 L1 宿主壳取代，改用 `ipab host run\|status\|stop\|service-spec`                                                        |
| `ipab store usage\|gc`、`--store-data-dir`、`IPAB_STORE_DIR`、`IPAB_STORE_GATEWAY`       | 内容存储由 L0 `ipab-kernel` 统一托管，状态目录统一通过 `--state-dir` / `IPAB_STATE_DIR` 指定                                                              |
| `ipab template ...`、`ipab skill ...`、`ipab profile ...`                                | 已从核心内核与 CLI 移除（不再硬编码 `ipab/templates/*`、`ipab/skills/*` 四路径模型）                                                                      |
| `ipab fs search`、`ipab fs set PATH --source SOURCE`、`--refresh` / `--no-refresh`       | `fs set` 直接接受位置参数 `SOURCE_OR_CID`；Swarm 刷新与旧搜索命令已随 Swarm 移除                                                                          |
| `ipab session show\|view\|call\|close\|rm`、`ipab session note clear`                    | 改为 `session inspect`、`session request`/`notify`、`session suspend`/`kill`、`session note set ... --clear`                                              |
| `ipab exec --wait\|--browser\|--log`、`ipab open --new\|--wait\|--browser\|--log\|--raw` | 改为 `--force-new`、`--singleton`、`--no-browser`、`--participant`、`--lease-ttl-ms`，事件等待改用 `session wait`                                         |
| `ipab config reset`                                                                      | 改为 `ipab config unset KEY`                                                                                                                              |
| `ipab doctor --yes`                                                                      | `doctor` 当前仅接受 `--fix`                                                                                                                               |

完整历史快照保留在
[`docs/archive/pre-0.3-cli-reference.md`](archive/pre-0.3-cli-reference.md)（仅供背景溯源，不代表当前实现契约）。

# 核心设计：执行结果的便捷访问（CLI 设计）

> **Idea ID**：`202612100543e9be` **配套补充设计**（`local`
> 实挂载并发与容错、SQLite 弱引用与 GC 兼容、Daemon HTTP 流式接口、MCP `fs_*`
> 对称性）：[Supplemental.md](./Supplemental.md)。

本核心设计逐条回应 `research-scope` 中标记为 `[x]` 的 5 项 CLI 设计问题。

---

## 一、`ipab fs cat` 命令签名、参数选项与输出/退出码契约

### 1.1 命令签名与帮助位置

```text
ipab fs cat TARGET [--offset N] [--limit N] [--raw] [--refresh | --no-refresh]
```

归属 `ipab fs` 命令组（与 `fs ls` / `fs stat` / `fs set` / `fs rm`
并列），受全局 `--swarm`、`--state-dir`、`--store-gateway` 约束；与 `fs`
其他子命令一样，不允许重复传多个 `--swarm`（重复时返回 `exit 2`）。

**全局 `--json` 明确不支持**：与 `exec` / `open` / `mcp` / `daemon`
保持一致，凡是 stdout 承载原始数据流的命令均拒绝 `--json`。传入
`ipab --json fs cat ...` 返回 `exit 2`（`SYNTAX`）：
`--json is not supported for fs cat; stdout is reserved for raw file content.`
（结构化元数据通过 `ipab --json fs stat TARGET` 获取；MCP 侧结构化内容与截断由
`fs_cat` 工具提供。）

### 1.2 参数选项定义

| 选项                         | 类型与约束                   | 默认值                    | 行为说明                                                                                                   |
| ---------------------------- | ---------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `TARGET`                     | 必填位置参数（1 个）         | 无                        | 支持 Swarm 路径、`ipab://<swarm>/<path>` URI、`ipfs://<CID>[/<subpath>]` URI（详见第二节）。               |
| `--offset N`                 | 非负安全整数（`0` 或正整数） | `0`                       | 从目标字节流的第 `N` 字节开始输出；若 `N >= size`，输出空内容（0 字节，正常返回 `exit 0`）。               |
| `--limit N`                  | 正安全整数（`>= 1`）         | 无上限（流式读完）        | 最多输出 `N` 字节；到达上限后停止拉取后续块。                                                              |
| `--raw`                      | 布尔标志                     | `false`                   | ① 允许在 TTY 下直接输出二进制字节；② 允许输出 `dag-cbor` / `other` 原始 IPLD 块字节。                      |
| `--refresh` / `--no-refresh` | 互斥布尔标志                 | 继承 `swarm.forceRefresh` | 与 `fs ls` / `fs stat` 一致，控制非 `local` Swarm HEAD 缓存刷新；对 `ipfs://` 目标不触发 Swarm HEAD 查询。 |

参数非法（如 `--offset -1`、`--offset abc`、`--limit 0`、同时传 `--refresh` 与
`--no-refresh`、传入
`--json`、缺少或多余位置参数）均由 CLI 参数校验阶段拒绝，返回
`exit 2`（`SYNTAX`）。

### 1.3 stdout / stderr 与退出码契约

- **stdout 严格纯净**：仅写入目标文件的原始字节流，不追加多余换行、头部或元信息，确保
  `ipab fs cat ... > out.bin`、`ipab fs cat ... | jq .` 字节级无损。
- **stderr**：仅输出进度/诊断信息与错误消息。
- **退出码**：
  - `0`：读取成功（含空文件或 `--offset >= size` 的空切片）。
  - `1`：运行时错误（路径或 CID 不存在 `NOT_FOUND`、目标是目录
    `IS_DIRECTORY`、非文件块未加 `--raw` `NOT_A_FILE`、TTY 二进制拦截
    `BINARY_OUTPUT`、块读取/网络失败）。
  - `2`：参数语法或冲突错误（`SYNTAX`，含传入 `--json`）。

---

## 二、`fs cat` / `fs ls` / `fs stat` 统一目标解析规则

三者共用同一套只读目标解析器
`parseFsReadTarget(input, options)`，采用**显式 URI 协议分离**设计（不隐式将裸
`<CID>` 当作直读目标，彻底避免与 Swarm 内以 CID 命名的路径段产生歧义，如
`types/<schemaCid>`）：

| 优先级 | 输入形态                                              | 解析结果                                        | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| :----: | ----------------------------------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1**  | `ipab://<swarm>/<path>` 或 `ipab:///<path>`           | `{ mode: "swarm", swarm, path }`                | 复用并扩展 `parseNameReference`：允许 `ipab://<swarm>/` 与 `ipab:///` 表示根目录（`path: ""`）；若未写 authority（`ipab:///`），回落到 `--swarm` 或默认 Swarm（`local`）。                                                                                                                                                                                                                                                                                                                    |
| **2**  | `ipfs://<CID>` 或 `ipfs://<CID>/<subpath>`            | `{ mode: "cid", rootCid, subpath, swarmHint? }` | 显式不可变内容寻址 URI（`ipfs:` 大小写不敏感，须以 `ipfs://` 开头；禁止 query `?` 与 fragment `#`）：<br>• authority 段必须通过严格 `CID.parse` 校验并规范化为 CIDv1（非法 CID 返回 `exit 2`）；<br>• 若存在 `<subpath>`，对每段做合法性校验（经 `normalizeSwarmFsPath(subpath, { allowRoot: true, allowTrailingSlash })`，`fs cat` 禁止尾随 `/` 和空段，`fs ls`/`fs stat` 允许尾随 `/`）；<br>• 仅当显式传入 `--swarm` 时记录 `swarmHint`，用于缺失私有块的按需拉取源，绝不查询 Swarm HEAD。 |
| **3**  | 普通路径（如 `/`、`runs/<id>/output`、`/demo/a.txt`） | `{ mode: "swarm", swarm, path }`                | 沿用现有 `normalizeSwarmFsPath` 校验与选定 Swarm（`--swarm` 或默认 Swarm `local`）。`fs ls` 省略 `TARGET` 时等同 `path: ""`（根目录）。                                                                                                                                                                                                                                                                                                                                                       |

### 冲突规则与错误文案

1. **URI Swarm 与 `--swarm` 冲突**：
   - 当 `TARGET` 为 `ipab://<uriSwarm>/...` 且用户同时传入
     `--swarm <flagSwarm>`，将两者分别解析为规范 Swarm URL 后若不一致，直接返回
     `exit 2`：
     `Target URI selects Swarm "<uriSwarm>" which conflicts with --swarm "<flagSwarm>".`
   - 若两者解析为同一 Swarm（例如 `ipab://local/...` 与
     `--swarm local`），视为一致并正常放行。
2. **`ipfs://` 格式与解析错误**：
   - 语法错误（缺失 CID、非法 CID、含 `?`/`#`）：返回 `exit 2`（`SYNTAX`），提示
     `Invalid IPFS URI; expected ipfs://<CID>[/<subpath>].`。
   - 根 CID 不在本地 Store（且未通过可用源拉取到）：`Content <rootCid> not found in local Store.`（`exit 1`,
     `NOT_FOUND`）。
   - `ipfs://<CID>/<subpath>`
     中间段不是目录或末段不存在：`Path "<subpath>" not found under ipfs://<rootCid>.`（`exit 1`,
     `NOT_FOUND`）。
3. **误传裸 CID 的友好提示**：
   - 当用户在普通路径模式下传入未加 `ipfs://` 前缀的 `<CID>`（或
     `<CID>/<subpath>`）且在当前 Swarm 中未找到对应路径（`NOT_FOUND`）时，在报错后附加引导提示：
     `Path "<path>" not found in Swarm. To read a CID directly, use ipfs://<cid>[/<subpath>].`
4. **`ipfs://` 模式下 `fs ls` / `fs stat` 输出约定**：
   - `--json` 结果保留既有字段结构，其中
     `swarm: null`、`headCid: null`、`rootCid: "<rootCid>"`、`path: "<subpath>"`、`virtual: false`、`readOnly: true`、`snapshotVersion: "cid"`。
   - 人类可读 `fs stat` 中将 `Swarm:` 行替换为 `Source: ipfs://<rootCid>`，将
     `Snapshot:` 行显示为 `Snapshot: direct CID (read-only)`；`fs ls` 沿用
     `<name|path>\t<cid>\t<size|kind>` 三列格式。

> _注：`ipab fs set` 与 `ipab fs rm` 属于命名空间写操作，不在本次支持 `ipfs://`
> 目标（仍要求 Swarm 路径）。_

---

## 三、`exec` / `open` 诊断输出与 `history list` / `history show` 展示

### 3.1 `ipab exec` / `ipab open` 结束诊断输出（stderr）

为保证既有脚本与人工验收习惯零破坏，保留原有 `Execution:` 与 `Output:`
两行，并在成功挂载到 `local` 后追加 `Mounted:` 行：

```text
Execution: <runId>
Output: <outputCid>
Mounted: ipab://local/runs/<runId>/output
```

- 当本次执行未产出有效 `outputCid`（失败、取消或无输出）时，不尝试挂载，也不打印
  `Mounted:`。
- 当 `outputCid` 已产出但挂载 `local`
  失败（如极端并发冲突超过重试上限或 I/O 异常）时：
  - **不掩盖** App 的退出码，**不丢弃** `Execution:` 与 `Output:`；
  - 在 `Output:` 之后输出明确告警：
    `Warning: failed to mount output at ipab://local/runs/<runId>/output: <reason>`

### 3.2 `RunRecord` 字段与 `history list` / `history show` 输出

在 `RunRecord` 新增可选字段 `outputPath?: string | null`（挂载成功记录
`"runs/<runId>/output"`，未挂载/失败记录 `null`；旧记录读取时默认为 `null`）。

- **`ipab history list`**：
  - 人类可读输出：在 `Output:` 行后新增 `Mount:` 行（仅当 `outputPath`
    非空时打印，避免无产出或旧记录冗余刷屏）：
    ```text
    run <runId>
      Status:   succeeded
      Started:  ...
      Ended:    ...
      Duration: ...
      App:      <appCid>
      Output:   <outputCid>
      Mount:    ipab://local/runs/<runId>/output
      Argv:     ...
    ```
  - `--json` 输出：`items[]` 中新增 `outputPath`（字符串或 `null`）。
- **`ipab history show <RUN_ID>`**：
  - 人类可读输出：在 `Output:` 后显示
    `Mount: ipab://local/runs/<runId>/output`（当 `outputPath` 为 `null` 时显示
    `Mount: none`）。
  - `--json` 输出：完整记录中包含 `outputPath`。

---

## 四、`ipab history remove` 连带删除挂载的 CLI 设计

### 4.1 命令签名与参数

```text
ipab history remove RUN_ID... [--delete-output] [--yes]
ipab history remove FILTERS [--delete-output] [--yes]
```

新增布尔参数 **`--delete-output`**（默认 `false`）：

- **默认（不传 `--delete-output`）**：
  - 仅删除 SQLite `runs` 记录与对应执行日志（对于旧版 `retention.owned === true`
    的存量记录，照常释放其旧 `history:<runId>` hold）；
  - **绝不修改** `local` Swarm 中的 `runs/<runId>/output` 挂载。
- **传入 `--delete-output`**：
  - 删除 SQLite `runs` 记录与日志的同时，尝试从 `local` Swarm 移除这些记录关联的
    `outputPath`（即 `runs/<runId>/output`）。

### 4.2 防误删守卫与边界处理

在执行 `--delete-output` 卸载前，对每个待删除记录的 `outputPath`
做当前绑定校验：

| 当前 `local` 树状态                                                  | 处理方式                                                                                 | 归类原因    |
| -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------- |
| `outputPath` 存在且当前绑定 CID === `record.outputCid`               | 纳入本次原子 `commitSwarmPaths` 删除列表（空父目录 `runs/<runId>` 及空 `runs` 自动剪枝） | `unmounted` |
| `outputPath` 已不存在（用户已提前 `fs rm`）                          | 安全跳过，不报错                                                                         | `missing`   |
| `outputPath` 存在但绑定 CID !== `record.outputCid`（用户已手动覆盖） | 安全跳过并在 stderr 发出告警，绝不误删用户新绑定内容                                     | `modified`  |

### 4.3 交互确认与输出反馈

- **交互确认提示**（未传 `--yes` 时）：
  - 默认模式：`Remove <N> ended records selected by <selector>? Mounted outputs in local Swarm are kept; legacy history retention (if any) will be released.`
  - `--delete-output`
    模式：`Remove <N> ended records selected by <selector> and unmount <M> local Swarm outputs (runs/<runId>/output)? Unreferenced outputs may be reclaimed on next Store GC.`
- **人类可读输出**：
  - 默认模式：`Removed <N> records; local mounted outputs are unchanged.`
  - `--delete-output`
    模式：`Removed <N> records; unmounted <U> local outputs (skipped <S> missing/modified). Garbage collection is not guaranteed.`
- **`--json` 输出**：在既有返回字段基础上增加：
  ```json
  {
    "removed": ["<runId>"],
    "retentionClaimsReleased": true,
    "garbageCollectionGuaranteed": false,
    "unmountedPaths": ["runs/<runId>/output"],
    "skippedMountPaths": [
      { "path": "runs/<otherId>/output", "reason": "missing" }
    ]
  }
  ```

---

## 五、`ipab fs cat` 的 TTY 二进制保护与非文件块处理

### 5.1 节点/块类型处理矩阵

| 目标节点 `kind`                 | 默认行为                                                                                                                 | 传入 `--raw` 行为                         |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| `file`（UnixFS file）           | 流式读取文件内容（TTY 下执行二进制检测）                                                                                 | 流式读取文件内容（跳过 TTY 二进制检测）   |
| `raw`（IPLD raw `0x55`）        | 直接输出原始块字节（TTY 下执行二进制检测）                                                                               | 直接输出原始块字节（跳过 TTY 二进制检测） |
| `directory`（UnixFS directory） | 报错 `exit 1`（`IS_DIRECTORY`）：`Target is a directory. Use "ipab fs ls <TARGET>" to list entries.`                     | 同左（目录无法 `cat`）                    |
| `cbor`（`dag-cbor`） / `other`  | 报错 `exit 1`（`NOT_A_FILE`）：`Target is a <kind> IPLD block, not a UnixFS file. Pass --raw to output raw block bytes.` | 输出原始块字节（跳过 TTY 二进制检测）     |

### 5.2 TTY 二进制安全检测策略

- **触发条件**：仅当同时满足 **未传 `--raw`** 且
  **stdout 为 TTY**（`io.stdoutIsTty === true`）时触发。
- **检测窗口**：对首段到达的字节缓冲区（最多前 `8192`
  字节）进行预检；**在预检通过前不向 stdout 写入任何字节**，确保拦截时终端画面干净、无乱码残留。
- **判定逻辑**：
  1. 若前 8192 字节中出现 `0x00`（NUL 字节），直接判定为二进制；
  2. 使用 `TextDecoder("utf-8", { fatal: true })`
     解码（对恰好落在 8192 字节边界的截断多字节 UTF-8 尾序列使用
     `{ stream: true }` 避免误报）；若抛 `TypeError`，判定为二进制。
- **拦截反馈**：向 stderr 输出：
  `Refusing to write binary content to a terminal. Redirect output, pipe to another command, or pass --raw.`
  并以 `exit 1`（`BINARY_OUTPUT`）退出。
- **非 TTY（管道/重定向）**：直接跳过二进制检测，逐块流式写入 stdout，确保二进制文件管道透传与大文件低内存占用。

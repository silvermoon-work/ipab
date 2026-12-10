# 补充设计：底层实挂载机制、GC 弱引用、HTTP 流式传输与 MCP 对称性

> **Idea ID**：`202612100543e9be`
> **配套核心设计**（CLI 设计）：[Spec.md](./Spec.md)。

本补充设计逐条回应 `research-scope` 中标记为 `[ ]` 的 4 项底层与协议设计问题。

---

## 一、`exec` / `open` 实挂载至 `local` Swarm 的并发控制与容错

### 1.1 挂载时机与执行路径

涉及两条执行收尾路径，须保持一致行为：

1. **Daemon 路径**：`apps/cli/src/daemon-api.ts` 中的 `finalizeRunCleanup`；
2. **直连/嵌入式路径**：`apps/cli/src/runtime.ts` 中的
   `execute`（主要用于单测或无 Daemon 场景，当提供挂载回调或共享上下文时执行相同逻辑）。

收尾时序（`outputCid` 已提交且 `owner` 仍在持有保护期间）：

1. **先挂载到 `local` Swarm**：调用
   `setSwarmFsPath(ctx, LOCAL_SWARM_URL, "runs/<runId>/output", outputCid, { replace: true })`。
   - 此时 `owner`（`run:<runId>`）尚未 release，确保 `outputCid` 在挂载完成并被
     `local-swarm-head` 接管前全程处于受保护状态，无 GC 竞态窗口。
   - 挂载成功后将 `record.outputPath = "runs/<runId>/output"` 写入 `RunRecord`。
2. **再写 SQLite `runs` 记录**（弱引用，不创建 `history:<runId>` hold）。
3. **最后释放临时 `owner`（`run:<runId>`）**。

### 1.2 并发写入串行化与 CAS 重试

- **进程内串行化**：在 `DaemonService` 中对 `LOCAL_SWARM_URL` 的写入统一经过既有
  `KeyedMutex`（按 `LOCAL_SWARM_URL` 加锁），消除同一 Daemon 进程内多路并发
  `exec` 的 412 CAS 冲突。
- **跨进程兜底**：`commitSwarmPaths` 保留 `localSwarmPointer` 的 SQLite
  CAS 乐观锁与重试机制（默认 `maxAttempts: 8`），支持独立进程并发写入。
- **性能与不膨胀验证**：
  - `localSwarmPointer` 仅维护唯一 owner `local-swarm-head`，每次写入后立即
    `reconcile(LOCAL_SWARM_HOLD_OWNER, [newRoot])`，不累积历史 HEAD pin；
  - `local` 搜索索引为查询期懒更新，写入 `runs/<runId>/output`
    不会触发同步重建；
  - 每次写入仅编码 `runs/<runId>`、`runs` 与 `/` 共 3 个小 `dag-pb`
    目录块，开销在毫秒级。

### 1.3 挂载失败的容错边界

- 若挂载阶段抛出错误（如极端并发超出重试、Store 异常）：
  - 记录 `record.outputPath = null`；
  - 通过诊断流输出告警
    `Warning: failed to mount output at ipab://local/runs/<runId>/output: <reason>`；
  - **不覆盖** App 原有退出码与
    `record.status = "succeeded"`，仍正常写入 SQLite 记录并输出 `Execution:` 与
    `Output:`；
  - 若 `output.retention` 配置为 `"history"`
    且挂载失败，则不静默丢弃保护——在本次失败降级路径中输出明确提示说明产物未被
    `local` 树保留。

---

## 二、SQLite 弱引用与 GC / 存量记录兼容性

### 2.1 新执行记录的弱引用模型

- 新执行产出通过 `local` Swarm 树（`runs/<runId>/output`）被 `local-swarm-head`
  唯一保护，形成**单一 GC 根模型（Reachability = Retention）**。
- `saveHistory` 对已成功挂载到 `local` 的新记录不再调用
  `Ownership.create(..., "history:<runId>")`：
  - `record.retention` 固定为 `{ owned: false, state: "none" }`；
  - `record.outputPath` 记录 `"runs/<runId>/output"`。
- 当 `output.retention === "none"` 时，不执行自动挂载（或仅在
  `output.retention === "history"` 时自动挂载，默认值为 `"history"`）：
  - 这样既保留了 `output.retention` 配置键的明确语义（`"history"`
    = 执行结果保留在 `local` `runs/<runId>/output`；`"none"`
    = 不自动挂载保留），又无需破坏现有配置项校验。

### 2.2 存量记录向后兼容

- 升级前已写入 SQLite、且 `record.retention.owned === true` 的历史记录：
  - `history list` / `history show` 正常展示（`outputPath` 为 `null`）；
  - `removeHistory` 保留既有释放分支：检测到 `record.retention.owned === true`
    时，照常执行 `recoverOwner` + `reconcile` 释放旧的
    `ipab:<identity>:history:<runId>` hold 并删除 hold 元数据。
- `recoverInactive` 保持原逻辑不变，继续安全清理异常退出残留的临时 `run:<id>`
  hold。

### 2.3 与 `ipab store gc` 的关系

- 用户执行 `ipab fs rm runs/<runId>/output`（或
  `ipab history remove <id> --delete-output`）后，`local` HEAD 更新并
  `reconcile`，旧目录块与未被引用的 `outputCid` 立即失去 `local-swarm-head`
  强引用；
- 若该 `outputCid` 无其他 `local` 路径引用、也无显式 `ipab pin`，下一次
  `ipab store gc` 即可回收其磁盘空间；
- 若用户曾通过 `ipab fs set my/saved <outputCid>` 固化了引用，删除
  `runs/<runId>/output` 不会影响 `my/saved` 的可达性。

---

## 三、Daemon HTTP API 与流式传输边界

### 3.1 新增流式读取端点 `POST /v1/swarms/fs/cat`

现有 Daemon JSON 接口受 `MAX_JSON_BODY_BYTES`（16
MiB）约束且需整包缓冲。为支持大文件流式 `ipab fs cat`，新增专用端点：

- **请求**：`POST /v1/swarms/fs/cat`（JSON body）
  ```json
  {
    "target": "<TARGET>",
    "swarm": "<optional-resolved-swarm-url>",
    "offset": 0,
    "limit": 262144,
    "raw": false,
    "refresh": false
  }
  ```
- **响应（纯流式字节输出）**：
  - 在发送 HTTP 响应头前完成目标解析、节点类型校验（拒绝 `directory` 及未加
    `--raw` 的 `cbor`/`other`）；
  - 返回
    `200 OK`、`Content-Type: application/octet-stream`，并在响应头携带元数据：`X-Ipab-Cid`、`X-Ipab-Kind`、`X-Ipab-Size`、`X-Ipab-Path`、`X-Ipab-Swarm`；
  - 响应体直接逐块写入 `store.read(cid)` 产出的 `Uint8Array`（跳过前 `offset`
    字节，写入不超过 `limit` 字节），支持背压与 `AbortSignal`
    取消，内存占用 O(单块大小)。
  - CLI `ipab fs cat` 禁用 `--json`，因此该 HTTP 端点无需 JSON 包装协商分支；MCP
    `fs_cat` 在 Daemon 进程内直接读取字节流并按 `maxBytes`（默认
    `262144`）截断与 `utf8`/`base64` 编码返回。

### 3.2 既有 `/v1/swarms/fs/ls`、`/v1/swarms/fs/stat` 与 `/v1/runs/remove` 扩展

- `/v1/swarms/fs/ls` 与 `/v1/swarms/fs/stat`：
  - 新增可选 `target` 字段（允许传入 `ipab://`、`ipfs://<CID>[/<subpath>]`
    或普通路径），保留原有 `swarm` + `path` 向后兼容；
  - `ipfs://` 模式不强制要求 `swarm` 参数。
- `/v1/runs/remove`：
  - 请求体新增可选 `deleteOutput?: boolean`；
  - `dryRun: true` 时除返回 `ids` 外，附加 `mountablePaths: string[]`
    供 CLI 交互确认提示使用；
  - 正式执行时若 `deleteOutput: true`，在删完 SQLite 记录后，通过单次批量
    `commitSwarmPaths` 对校验通过的 `runs/<runId>/output`
    执行原子移除，并在响应中返回 `unmountedPaths` 与 `skippedMountPaths`。

---

## 四、Daemon MCP 工具集对称性（`daemon-mcp.ts`）

| 工具             | 变更类型                         | 输入 Schema（新增/调整字段）                                                                                                       | 返回结构与行为                                                                                                                                                                                                                                                       |
| ---------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`fs_cat`**     | **新增**（`readOnlyHint: true`） | `{ target?: string, swarm?: string, path?: string, offset?: integer (>=0), maxBytes?: integer (>=1, 默认 262144), raw?: boolean }` | 复用统一目标解析（支持 `ipab://`、`ipfs://<CID>[/<subpath>]` 或 `swarm + path`），返回 `{ cid, path, swarm, kind, size, offset, bytesRead, truncated, encoding: "utf8"\|"base64", content }`。                                                                       |
| **`fs_ls`**      | **增强**（向后兼容）             | 保留 `{ swarm?, path? }`，新增 `{ target?: string, recursive?: boolean, all?: boolean }`                                           | 支持传入 `target` 为 `ipab://` 或 `ipfs://<CID>[/<subpath>]`；未传 `target` 时沿用原有 `swarm + path` 行为。                                                                                                                                                         |
| **`fs_stat`**    | **修复并增强**（向后兼容）       | 保留 `{ target?, swarm?, path? }`                                                                                                  | 支持 `ipfs://<CID>[/<subpath>]` 并保持既有裸 CID 调用向后兼容；修复 CID 直查强走 Bundle 检查的缺陷，改为走统一只读 stat（`inspectBlockMetadata`），支持普通文件、目录、raw/cbor 与 Bundle；仅当 `kind === "directory" && isBundle === true` 时尝试附加 `schemaCid`。 |
| **`fs_get`**     | **明确边界**（行为不变）         | 保持不变                                                                                                                           | 在工具描述中明确其专用于 **Bundle 结构与元数据读取**；普通文件读取引导使用 `fs_cat`。                                                                                                                                                                                |
| **`fs_history`** | **增强**（向后兼容）             | 保持不变                                                                                                                           | 每条 run 对象新增 `outputPath: string \| null`（例如 `"ipab://local/runs/<runId>/output"` 或 `null`），便于 Agent 直接串联 `fs_ls` / `fs_cat`。                                                                                                                      |

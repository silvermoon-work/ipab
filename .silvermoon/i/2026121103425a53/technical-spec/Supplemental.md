# 补充设计

> 本文件记录 `research-scope`
> 中由 Agent 补充调研的问题（**Q1、Q2、Q4**）的技术方案，与同目录的
> [Spec.md](./Spec.md)（核心设计）配套。

## 其他补充问题（调研结果与设计方案）

### Q1. 同目标复用匹配键与并发去重

#### 1. 匹配键定义（`OpenReuseKey`）

仅 `mode === "open"` 且调用方未指定 `newSession: true`
时参与匹配；`mode === "exec"` 永不参与复用。

Daemon 在启动前通过只读预解析（不创建持久化
`RunRecord`）确定目标类别、规范化标识、输入 `bundleCid` 与最终解析的
`appCid`，构造确定性匹配键：

| 打开目标类别                | 规范化规则                                                                                                                                                        | 匹配键格式                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `ipab://<swarm>/<path>` URI | `parseTargetUriOrPath` 解析并通过 `resolveDefaultSwarm` 将 Swarm 别名（如 `local`）与规范 URL 统一为 `canonicalSwarmUrl`；路径规范化为以 `/` 开头的无尾随斜杠路径 | `uri:${canonicalSwarmUrl}:${canonicalPath}::app:${appCid}`                |
| 裸 Content Bundle CID       | `CID.parse(target).toString()` 规范化 CID 字符串                                                                                                                  | `cid:${canonicalBundleCid}::app:${appCid}`                                |
| 本地目录 / `.car` 路径      | `path.resolve` 规范化绝对路径（Windows 统一盘符与路径大小写）+ 本次快照生成的 `snapshotBundleCid`                                                                 | `local:${canonicalAbsPath}::snapshot:${snapshotBundleCid}::app:${appCid}` |

- 若显式传入不同的 `--app` / `app` 参数导致 `appCid`
  不同，匹配键不同，不会误复用；
- 本地目录若内容发生修改导致 `snapshotBundleCid`
  变化，匹配键自动变化并创建新会话，避免附着到旧快照；
- 匹配候选仅限 `status === "active" || status === "detached"` 且进程存活、未进入
  `closing` 的 `open` Session。

#### 2. 并发打开去重（In-Flight Coalescing）

- `SessionRegistry` 维护
  `inFlightOpenByKey: Map<string, Promise<OpenSessionResult>>`；
- 当多个客户端（例如 CLI 与 MCP）几乎同时打开同一 `OpenReuseKey` 且均未传
  `newSession: true` 时：
  - 首个请求写入 `inFlightOpenByKey` 并执行 `prepareRun` +
    `launchDaemonSession`；
  - 并发到达的后续请求等待该 Promise 完成后，对同一 Session 执行附着流程（合并
    `viewportId`、按需返回 `webUrl`），并返回 `reused: true`；
  - 若首个启动请求失败，`finally` 中移除 `inFlightOpenByKey`
    条目，后续请求可正常重试。
- **避免产生噪音运行历史**：因为预解析阶段先检查 `findReusableSession(reuseKey)`
  与 `inFlightOpenByKey`，命中复用时无需调用 `prepareRun`，不会在 `runs`
  历史中留下多余的已取消运行记录。

---

### Q2. CLI `ipab open` / `ipab exec` 统一 Daemon 托管与即时返回模型

#### 1. CLI 参数扩展

- `ipab open <target>`：
  - 新增 `--new`（强制新建独立 Session，绕过同目标复用）；
  - 新增 `--wait`（阻塞等待 Session 结束并返回最终退出码与结果）；
  - 保留 `--swarm`、`--app`、`--no-open`、`--refresh`、`--raw`、`--json`。
- `ipab exec <app> [args...]`：
  - 新增 `--wait`（阻塞等待 Session/Run 结束并返回最终退出码与输出）；
  - 保留 `--swarm`、`--no-open`、`--refresh`、`--json`。

#### 2. 统一委托 Daemon 托管与默认即时返回

- **CLI `ipab open`**：
  - 将本地路径参数经 `resolveLocalPathIfPresent` 转为绝对路径后，调用
    `POST /v1/sessions/open`（携带 `target`, `swarm`, `app`, `refresh`,
    `newSession`, `openBrowser: false`）；
  - Daemon 创建或复用托管 Session 并返回
    `{ session, tools, views, reused, browserHostPath }`；
  - 若未传 `--no-open` 且存在
    `webUrl`，CLI（或 Daemon，保持单方唤起避免重复弹窗）打开浏览器；
  - 默认（无 `--wait`）：打印简洁会话信息（或 `--json`
    结构化输出）后**立即退出返回 0**；
  - 传入 `--wait`：调用新增端点
    `GET /v1/sessions/:id/wait`（长等待直到终态）等待会话结束，输出最终
    `outputCid` 或错误信息并按会话退出码返回；用户在 `--wait`
    期间按 Ctrl+C 仅中止 CLI 本地等待（detach），不杀死 Daemon 托管的共享 Session。
- **CLI `ipab exec`**：
  - 统一调用 `POST /v1/sessions/exec`（携带 `app`, `argv`, `swarm`, `refresh`,
    `openBrowser: false`）；
  - **兼容非 MCP 批处理 App**：当前 `SessionRegistry.execSession` 仅按 MCP
    App 等待 `ipab.mcp` 通道就绪，需扩展为同时支持无 `ipab.mcp` 通道的普通 App：
    - 若子进程打开了 `ipab.mcp` 通道，按现有 MCP App Session 流程就绪返回
      `webUrl` / `tools` / `views`；
    - 若子进程在就绪前已正常退出（快速批处理 App）或未请求 `ipab.mcp`
      通道，仍作为 Daemon 托管的 `exec` Session 正常返回
      `{ session, tools: [], views: [] }`，不因未连接 MCP 通道而误报启动失败；
  - 默认（无 `--wait`）：按需打开浏览器（仅当存在 `webUrl` 且未传
    `--no-open`），输出 `sessionId` / `runId` / `webUrl` / `status`
    后**立即返回 0**；
  - 传入 `--wait`：通过 `GET /v1/sessions/:id/wait` 等待退出并返回实际退出码与
    `outputCid` / 错误信息。

---

### Q4. Host 受控目标 URI 写回原语与权限边界

#### 1. 最小权限绑定（不可伪造的目标上下文）

- 仅当 `openSession` 的输入是 `ipab://<swarm>/<path>` URI 时，Daemon 在
  `prepareRun` 阶段解析并记录不可变的 `openTarget`：
  ```ts
  export interface PreparedOpenTarget {
    readonly uri: string; // 规范化展示 URI，如 ipab://local/demo/memo-doc
    readonly swarmUrl: string; // 规范化 Swarm URL
    readonly path: string; // 规范化路径，如 /demo/memo-doc
    readonly writable: boolean; // 当前主体对该 Swarm 是否具备写权限
    readonly initialCid: string; // 打开时解析到的基线 Content Bundle CID
  }
  ```
- 对于裸 CID 或本地目录/`.car` 打开，`openTarget` 为 `null`。
- `ContextServer` 将 `openTarget` 与当前 `runId`
  绑定；子进程**无法传入任意 Swarm 或路径**，只能针对本次打开绑定的唯一
  `openTarget` 调用受控原语。

#### 2. `open-session` 扩展新增 IPC 方法

在 `apps/cli/src/context.ts`（`ContextServer` 与子进程客户端代理）中新增两个
`open-session` 扩展方法：

1. **`getOpenTarget()`**：
   - 返回当前绑定目标状态：`{ uri: string; writable: boolean; baseCid: string } | null`（`baseCid`
     随每次成功 Save 实时更新）。
2. **`saveOpenTarget({ cid, expectCid })`**：
   - 校验：
     - 当前 Session 存在 `openTarget` 且 `openTarget.writable === true`；
     - `cid` 为合法 CID 且属于本 Session 已知的有效 Content
       Bundle（原始输入 CID 或本 Session `deriveBundle`
       产出的 CID，防止任意未校验块被写入）；
   - 执行原子 CAS 写入：调用
     `handleSwarmFsSet({ swarm: openTarget.swarmUrl, path: openTarget.path, cid, expect: expectCid })`（一律直接将新内容 Bundle
     CID 写入目标 Path，不包装 Version Bundle）；
   - **写入成功**：更新运行态 `openTarget.baseCid = cid`，通知 `SessionRegistry`
     刷新并广播 `SessionStateEvent`，返回：
     ```ts
     { status: "saved", uri: openTarget.uri, cid, previousCid: expectCid }
     ```
   - **CAS 冲突**：捕获 `CAS_CONFLICT` / `CONFLICT`
     错误后，目标 Path 不做任何变更；读取该 URI 当前最新绑定的 `remoteCid`（通过
     `handleSwarmFsStat`），并确保该 `remoteCid`
     对应的 Bundle 块对本地 Store 可读（若为远端 Swarm 则按需拉取元数据/内容块，使 App 随后调用
     `context.get(remoteCid, ...)`
     能够读取远端最新版本执行冲突解决），同时本次派生出的 `localCid`（即传入的
     `cid`）继续保留在本地 Store 中，返回：
     ```ts
     { status: "conflict", uri: openTarget.uri, baseCid: expectCid, localCid: cid, remoteCid }
     ```
   - **其他失败（网络/权限/存储错误）**：抛出
     `IpabAbiError("OPERATION_FAILED", ...)`，Session 保持活跃不崩溃，已派生的
     `cid` 仍被当前执行保留。

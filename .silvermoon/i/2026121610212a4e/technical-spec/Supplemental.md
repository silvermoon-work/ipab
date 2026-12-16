# 补充设计：Windows ACL Worker 边界护栏、跨层错误码映射与文档联动

> Idea：`2026121610212a4e`（alias：`windows-acl-startup-embed-timeout`）。
> 上游：`research-scope`（`80678819705b5a55fe949a8b6e9140e59d594795`）。
> 配套核心设计见 [Spec.md](./Spec.md)（回应 Q1–Q5）。

## 其他补充问题（调研结果）

### Q6：Windows ACL 加速机制在进程退出、异常崩溃、并发序列化、特殊路径字符及既有单测 Mock 下的边界与回退保护

1. **进程退出与句柄生命周期管理**：
   - `packages/bundle/src/pointer/protected-files.ts` 的持久化 PowerShell
     Worker 仅在真正有 Windows
     ACL 异步请求时才懒启动（Linux/macOS 永远不创建，零开销）。
   - 维护一个单进程串行队列（`queue`）与空闲回收定时器（`IDLE_TTL_MS = 15_000`）：
     - 有请求在途时：清除空闲定时器，并对
       `child`、`child.stdin`、`child.stdout`、`child.stderr` 调用
       `.ref()`，防止事件循环在 ACL 检查完成前过早退出；
     - 队列清空后：对 `child` 及 stdio 流调用 `.unref()`，启动已 `.unref()`
       的空闲定时器；到期后主动关闭 `stdin`
       让 PowerShell 自然退出，彻底避免短生命周期 CLI 进程在退出前多等 15s 或残留后台进程。
   - 提供模块内部测试钩子（如 `resetWindowsAclWorkerForTests` 或进程 `exit`
     监听清理），确保测试与进程正常退出时无僵尸子进程。
2. **异常崩溃、超时与 fail-closed 恢复**：
   - 若 Worker 在请求处理期间意外退出、输出格式异常、或超出单次请求保护超时（如
     `10_000 ms`），立即销毁当前 Worker（`child.kill()`）、将当前及受影响的在途请求以明确错误拒绝（严格 fail-closed，绝不静默放行），并清空单例引用，允许后续请求按需冷启动新的健康 Worker。
   - 严禁把失败请求自动降级为跳过 ACL 校验。
3. **特殊路径字符与注入免疫**：
   - 所有路径在 Node 侧经 `Buffer.from(path, "utf8").toString("base64")`
     编码后以 `\t` 分隔写入 `stdin`，PowerShell 侧经
     `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(...))`
     解码为普通字符串变量后直接传给 `[IO.Directory]::GetAccessControl($p)` /
     `[IO.File]::GetAccessControl($p)` / `SetAccessControl($p, $acl)`。
   - 路径永不进入命令行参数解析、PowerShell 表达式求值或通配符展开（避免
     `[a]`、单引号、美元符号、空格、换行与非 ASCII 字符引发的解析错误或命令注入）。
4. **对既有单测 Mock 的兼容策略**：
   - `apps/cli/test/state-storage-platform.test.ts`、`daemon-api.test.ts`、`daemon-api-branches.test.ts`、`daemon-mcp-tools.test.ts`、`fs-cli.test.ts`、`hub-cli-branches.test.ts`、`hub-mvp.test.ts`
     共 7 个测试文件以 4 参 `boolean` 返回值 Mock
     `windowsStateAccess`：`apps/cli/src/state-storage-windows.ts`
     保持原导出函数名、前 4 个参数与 `boolean`
     返回类型完全不变，仅通过可选第 5 回调参数 `onVerifiedPrivateDirs`
     向上传递已验证受管子目录，保证全部 7 个测试文件零破坏。
   - `packages/bundle/test/protected-files.test.ts` 与 `protected-batch.test.ts`
     当前直接 Mock `node:child_process.execFile`：改造 `protected-files.ts`
     使用持久化 `spawn` Worker 时，同步更新这两个包内单测以验证
     `spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", ...], { windowsHide: true })`、Base64 帧编解码、多请求复用单进程、Worker 崩溃 fail-closed 与重建，以及
     `FileAccessIO` 依赖注入契约完全不变。

---

### Q7：新增超时错误码在 JSON-RPC、HTTP 嵌入壳、诊断日志及开发文档中的联动映射与向后兼容约束

1. **核心代码改动文件清单**：
   - `packages/bundle/src/pointer/protected-files.ts`（持久化无模块 Windows ACL
     Worker）
   - `packages/bundle/test/protected-files.test.ts`、`packages/bundle/test/protected-batch.test.ts`
   - `apps/cli/src/state-storage-windows.ts`、`apps/cli/src/state-storage.ts`（单趟校验回传已验证受管子目录写入
     `private-parent-cache`）
   - `apps/cli/src/daemon.ts`（`ensureDaemon` 中 `daemon.log`
     使用继承私有目录路径）
   - `apps/cli/src/space.ts`（`validatedBundle` 移除逐块重复 `owner.retain`）
   - `apps/cli/src/ipc.ts`（`ContextHandler` 增加 `retainedRoots` /
     `retainedCids` / `verifiedDirectoryRoots` 缓存与目录条目受控并发读取）
   - `apps/cli/src/daemon-api.ts`（`DaemonService` 增加有界
     `validatedAppCache`，命中时先执行 `owner.retain([appCid])`；`prepareRun`
     接收并响应可选 `AbortSignal`）
   - `apps/cli/src/daemon-session-registry.ts`（实现
     `getStartupTimeoutMs()`；`resolveOpenTargetForEmbed` /
     `spawnOpenTargetForEmbed` 接收并协作处理 `AbortSignal`）
   - `apps/cli/src/daemon-embed-session.ts`（新增 `EMBED_INIT_TIMEOUT`
     错误码、JSON-RPC `-32000` 映射、`kind: "session"` vs `kind: "target"`
     分层超时预算、超时 vs 吊销优先级分离与确定性清理）
   - `docs/open-app.md`（补充 `EMBED_INIT_TIMEOUT` 错误码与冷启动超时契约说明）
2. **协议与错误码映射矩阵**：
   | 场景                                                            | 错误码               | JSON-RPC `code` / `data.errorCode`                          | HTTP（`daemon-browser-host`） | 是否终态吊销             |
   | --------------------------------------------------------------- | -------------------- | ----------------------------------------------------------- | ----------------------------- | ------------------------ |
   | `openEmbed` 目标解析 / 子会话冷启动 / 视图握手超时              | `EMBED_INIT_TIMEOUT` | `-32000` / `"EMBED_INIT_TIMEOUT"`（附 `timeoutMs`, `kind`） | 不适用（服务端通道期）        | 否（调用方可诊断或重试） |
   | 父会话关闭 / 通道断开 / 权限失效 / 附件解绑 / `embedToken` 过期 | `EMBED_REVOKED`      | `-32000` / `"EMBED_REVOKED"`                                | `403`（`EMBED_REVOKED`）      | 是                       |
   | `scoped-app` 越权目标 / `kind: "session"` / 非白名单            | `EMBED_FORBIDDEN`    | `-32000` / `"EMBED_FORBIDDEN"`                              | 不适用                        | 是                       |
3. **诊断日志联动**：
   - 在 `openEmbed` 触发 `EMBED_INIT_TIMEOUT` 时，错误对象 `details` 携带
     `{ timeoutMs, kind }`，通道响应将其透传至 `error.data`（JSON-RPC）或
     `error.details`（legacy），便于调用方与 Daemon 日志直接定位是 `attach` 还是
     `target` 冷启动触及预算，而不再与权限吊销混淆。
4. **跨仓非阻塞协作建议（不在本次代码修改范围内）**：
   - `silvermoon-work/ipab-sdk`：
     1. 在 `@ipab/mcp-apps-sdk` 的 `EmbedErrorCode` TypeScript 联合类型中补充
        `"EMBED_INIT_TIMEOUT"`（运行时已兼容，不会误判为终态吊销）；
     2. 可选优化 `@ipab/open-sdk` 的
        `listBundleFiles()`，对同层子目录引入受控并发（如 concurrency =
        8）以进一步压缩超大型多目录 Bundle 的 IPC 往返次数。

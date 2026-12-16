# 测试范围：Windows 状态存储 ACL 预检、多目录 Bundle 启动性能与嵌入握手超时修复

## 实现测试（自动化）

- **Windows ACL 持久化 Worker 与受管私有子目录缓存**
  - `TC-01 持久化 Worker 复用与帧编码`：多次调用 `requireAccountOnly` /
    `requireAccountOnlyMany` / `requireAccountOnlyDirectory` /
    `protectAccountOnly` 复用单个隐藏窗口 `powershell.exe` Worker（固定系统级
    `cwd`、Base64 帧传递含特殊字符路径），并保持空闲 `.unref()` 与退出清理。
  - `TC-02 Worker 异常 fail-closed 与自动重建`：Worker 异常退出、返回非法帧或请求超时时严格拒绝当前请求，清空失效实例并在后续合法请求按需重建健康 Worker。
  - `TC-03 状态目录单趟校验预热与 ReparsePoint 护栏`：`windowsStateAccess`
    单趟校验通过后仅将满足非 ReparsePoint、Owner 为当前账户、受保护可继承
    `FullControl` 的受管子目录回传并写入
    `private-parent-cache`，不破坏既有 4 参 Mock 契约。
  - `TC-04 Daemon 日志继承与 Windows ACL 负向安全`：`ensureDaemon` 创建
    `daemon.log` 走继承路径不触发额外
    `protectAccountOnly`；非当前账户、多余 Allow
    ACE、未保护继承、Junction/符号链接等负向场景仍 100% fail-closed。
- **Bundle 校验、块保留与 App 元数据缓存**
  - `TC-05 validatedBundle 仅根保留与 GC 完整性`：多目录/多文件 Bundle 调用
    `validatedBundle` 仅执行一次 `owner.retain([root])`
    而非逐块重复保留，GC 期间全部子块均受保护且 `AbortSignal` 即时中止。
  - `TC-06 validatedAppCache 不可变复用与独立所有权`：同一 `appCid`
    连续加载命中缓存时仍先执行新 run 的
    `owner.retain([appCid])`，跳过重复整包校验，并返回独立防御性副本防止下游污染共享缓存。
- **IPC VFS 多目录遍历与读取吞吐**
  - `TC-07 ContextHandler 普通 Bundle 根缓存`：同一 Content Bundle 连续发起多次
    `get` / `read` 时仅执行一次浅打开与保留，避免重复
    `openBundle(shallow)`、`owner.retain` 与目录根校验。
  - `TC-08 ContextHandler 目录受控并发读取与边界`：目录 `get`
    在并发上限内并发读取子条目且严格保序，遵守 1 MiB 响应上限与 `AbortSignal`
    即时取消。
- **嵌入打开分层超时、独立错误码与确定性清理**
  - `TC-09 EmbedLimitsConfig 兼容与分层预算`：`DEFAULT_EMBED_LIMITS_CONFIG`
    8 字段及默认值保持不变；`kind: "session"` 沿用
    `initHandshakeTimeoutMs`，`kind: "target"` 采用 `spawnOpenTimeoutMs`（默认
    `startupTimeoutMs + initHandshakeTimeoutMs`）不再被 8s 截断冷启动。
  - `TC-10 EMBED_INIT_TIMEOUT 与 EMBED_REVOKED 严格解耦`：`openEmbed` 纯超时返回
    `EMBED_INIT_TIMEOUT`（含 `timeoutMs`/`kind` 详情与 JSON-RPC `-32000`
    映射）；真实父关闭/通道断开/权限失效仍优先返回 `EMBED_REVOKED`。
  - `TC-11 超时取消清理与多父合并等待保护`：`openEmbed` 超时/取消后确定性透传
    `AbortSignal`、释放父级 `pending`
    配额槽位、终止非共享冷启动子进程并回收孤儿临时子会话，同时不误杀多父合并等待中的合法同伴。
- **Windows 大型多目录 Bundle 与第三方 `session.embed` 端到端回归**
  - `TC-12 大型自闭环多目录 Bundle 启动性能回归`：真实 `DaemonService` + 隔离
    `--state-dir` 打开含 40+ 目录、100+ 文件、~12 MB 的单根自闭环 Content
    Bundle，通过 `@ipab/open-sdk` 完成初始化且耗时远低于
    `DEFAULT_STARTUP_TIMEOUT_MS`（15s）。
  - `TC-13 第三方 IPAB_SESSION_EMBED_ALLOWLIST 端到端闭环`：隔离 `--state-dir` +
    `IPAB_SESSION_EMBED_ALLOWLIST` 下第三方容器 Open App 完成冷启动 `embed_open`
    → `embed_rpc`（含子 Editor `save` 产出 `retainedBundleCid`
    并在回收后父仍可读）→ `detach`，并覆盖真实超时返回 `EMBED_INIT_TIMEOUT`
    与真实吊销返回 `EMBED_REVOKED`。

## 部署测试（端到端／手工）

- **Windows 隔离环境实际构建与 CLI 验收**
  - `D-01 Windows 隔离 Daemon 启动与多目录自闭环 Bundle 验收`：使用本地构建的
    `@ipab/cli` 在独立 `--state-dir`
    下启动 Daemon 并打开大型多目录自闭环 Bundle，核实无 15s 启动超时且进程退出无残留
    `powershell.exe`。
  - `D-02 Windows 第三方容器 App 嵌入闭环与文档核验`：在独立 `--state-dir` 配置
    `IPAB_SESSION_EMBED_ALLOWLIST` 实测第三方容器 App 嵌入子 App（含
    `embed_open`、`embed_rpc`、`save` 回流），并核验 `docs/open-app.md`
    错误码说明与根级 `pnpm check` 全绿。

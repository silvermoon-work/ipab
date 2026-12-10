# 测试范围：Phase 1 — `@ipab/app-sdk` Layer 0 最小内核 ABI 与 Syscall API

> 对应 Idea：`202612090906ae07`（Phase 1，总追踪 Idea：`202612090608be75`）。

## 实现测试（自动化）

- **`@ipab/app-sdk`
  包契约、开发者入口与独立旧运行时适配器（`packages/app-sdk`）**
  - **包边界、权威类型与错误类**
    - `TC-01：主入口导出、常量、无环依赖边界与 IpabAbiError 契约`：验证零第三方运行时依赖、`engines.node`
      对齐、仅暴露 6 项正交原语（不含 `BundleInspection`）及 `IpabAbiError`
      结构化错误码。
    - `TC-02：hasAppContext / getAppContext 版本校验与扩展能力守卫`：验证缺失上下文与主版本不兼容抛出
      `ABI_UNSUPPORTED`，以及 `Open` / `RawBlock` 扩展类型守卫与断言行为。
  - **独立旧运行时适配器与共享协议工具**
    - `TC-03：standalone legacy-adapter 适配旧运行时（pre-v1）上下文`：验证
      `legacy-adapter.ts` 将无 `abiVersion` 的旧上下文适配为
      `abiVersion: 0`、`get`/`openChannel` 抛出 `ABI_UNSUPPORTED`、`put` 委托旧
      `output.writeFile`/`output.link`（link 返回输入 `cid`）并保留既有扩展。
    - `TC-04：readBoundedStream 与 ./protocol 共享协议工具校验`：验证有界可取消流读取、`isValidChannelName`
      白名单、载荷 JSON 可序列化与字节上限校验及通道事件帧判别。
- **内核 ABI 握手、洁净新运行时与多宿主能力边界（`apps/cli`）**
  - **新运行时初始化与构造重构**
    - `TC-05：新运行时 handshake 握手、6 项正交原语与零遗留降级逻辑`：验证新运行时
      `context.ts`/`ipc.ts`/`child.ts` 无旧运行时降级逻辑、同时支持 `handshake`
      与兼容 `identity` RPC，以及 `ContextHandler`/`ContextServer`
      具名 options 构造在两处实例化点一致生效。
  - **多宿主 IPC 能力声明边界**
    - `TC-06：多宿主 IPC 能力边界（cli-daemon.ts 严禁声明 channels）`：验证直连
      `ContextServer` 声明 `"channels"`，而 `cli-daemon.ts`
      纯 HTTP 代理宿主严禁声明 `"channels"` 并以 `CHANNEL_UNSUPPORTED` 干净拒绝
      `openChannel`。
- **VFS 内容寻址只读 Syscall（`get`）**
  - **目录解析、retain 与路径安全**
    - `TC-07：get 按规范 CID 与 ipab:// URI 读取目录条目、retain 与 1 MiB 目录上限`：验证 CID 与
      `ipab://<swarm>/<path>` 单层目录枚举（含 v7 Swarm
      Root）、非 v7 根 retain、安全相对路径校验及 1 MiB 目录响应上限。
  - **惰性读流与取消语义**
    - `TC-08：get 文件节点惰性流打开、单文件 CID 直读与零句柄泄漏`：验证 `get`
      返回文件节点时不占用读流槽位、仅查元数据零句柄泄漏，首次 `pull()` 按单文件
      `node.cid` 复用 `"read"` RPC 拉流并在 EOF 释放槽位。
    - `TC-09：get 阶段取消、拉流前预取消零 RPC 与读流中取消清理`：验证查找阶段取消、返回文件节点后首次
      `pull()` 前取消抛出 `OPERATION_ABORTED`
      且不发内核 RPC，以及读流中途取消向内核发送 `readCancel` 并释放槽位。
- **输出空间写入 Syscall（`put`）**
  - **流式写入与零拷贝挂载**
    - `TC-10：put 流式写入、1-in-flight 背压、64 KiB 切片与 32 流并发上限`：验证
      `ReadableStream<Uint8Array>` 按 64 KiB 切片与 1-in-flight 背压写入、与
      `get` 共享 32 条活跃流上限、返回规范 CIDv1，以及未完成写流退出标记
      `OUTPUT_PENDING`。
    - `TC-11：put 零拷贝挂载 { cid }、规范 CIDv1 返回与取消防幽灵提交`：验证
      `{ cid }`
      零拷贝挂载返回规范 CIDv1、拒绝裸字符串误传，以及流式写入或挂载完成瞬间取消时抛出
      `OPERATION_ABORTED` 并标记输出失败。
- **通用双向子通道（`openChannel`）与 JSON-RPC 2.0 传输**
  - **命名空间治理、权限与单活约束**
    - `TC-12：openChannel 命名空间治理、未支持/无权限区分与单活冲突`：验证单一
      `ipab.*` 保留前缀与开放第三方通道名、`CHANNEL_UNSUPPORTED` 与
      `CHANNEL_FORBIDDEN` 严格区分、同名通道 `CHANNEL_ALREADY_OPEN`
      单活限制及内核权威 `appCid` 绑定。
  - **帧校验、背压、微缓冲与生命周期**
    - `TC-13：双向 JSON-RPC 2.0 帧收发、1 MiB 帧校验与 64 帧在途背压`：验证通道事件帧与既有
      `version: 1` RPC 共存、1 MiB 帧上限与非 JSON 载荷抛出
      `CHANNEL_PAYLOAD_INVALID`，以及超出 64 帧在途抛出 `CHANNEL_BACKPRESSURE`。
    - `TC-14：64 帧预监听微缓冲、事件循环保活与幂等关闭`：验证首个 `onMessage`
      前最多 64 帧 FIFO 微缓冲（超限关闭）、`port.ref()`/`unref()`
      按活跃请求与通道联动保活，以及 `close()` 幂等与后续 `send()` 抛出
      `CHANNEL_CLOSED`。
    - `TC-15：握手期取消后置清理与进程退出/IPC 断开原子回收`：验证 `channelOpen`
      握手取消后置清理不泄漏通道资源，以及进程退出、IPC 断开或
      `ContextServer.close()` 时原子关闭所有活跃通道。
- **向后兼容回归验证（方案 A）**
  - **既有顶层挂点与信号语义兼容**
    - `TC-16：既有 App 顶层兼容挂点与遗留 VFS/Output/Open/特权 API 零破坏回归`：验证
      `inspectBundle`、`readFile`、`readBlock`、`output.writeFile`、`output.link`、Open
      5 方法、`explorerRead`、`systemConsole` 在新运行时零破坏继续工作，且不接管
      `SIGTERM`/`SIGINT` 默认退出行为。

## 部署测试（端到端／手工）

- **最小非 MCP 回环测试 App 端到端验证**
  - **子进程隔离执行与回环通道闭环**
    - `TC-17：最小非 MCP 回环测试 App（ipab.test.echo 通道）端到端验证`：通过测试宿主注入
      `ipab.test.echo`（确认生产 Daemon 不注册
      `ipab.test.*`）运行最小非 MCP 测试 App，端到端验证
      `getAppContext`、`get`、`put`、`openChannel` 双向 JSON-RPC
      2.0 回环、保活与关闭后自然退出。
- **包产物合规与仓库全量门禁验证**
  - **构建、publint 与根检查**
    - `TC-18：工作区全量构建、包产物校验（publint）与根 pnpm check 门禁验收`：验证
      `@ipab/app-sdk` 构建产物、`exports`/源码与声明映射、`publint` 校验及仓库根
      `pnpm check` 全量通过。

# 测试规格（索引）：Phase 1 — `@ipab/app-sdk` Layer 0 最小内核 ABI 与 Syscall API

> 对应 Idea：`202612090906ae07`（Phase
> 1，总追踪 Idea：`202612090608be75`）。本文件承接
> [test-scope/Spec.md](../test-scope/Spec.md)
> 的分组结构，逐条链接至独立用例规格文件。

## 公共测试环境与前置条件

- Node.js `v26.14.0`（根 `.node-version`）与 `pnpm`
  工作区依赖已安装，测试运行器为 Vitest（单次运行模式，含四项全局覆盖率阈值门禁）。
- 所有自动化测试均在隔离临时存储、内存假端口或本地子进程 IPC 夹具中运行，不依赖外网或生产 Daemon 状态。
- `ipab.test.echo`
  回环通道仅由测试宿主在测试夹具中显式注入，生产 Daemon 与默认 CLI 宿主永不注册
  `ipab.test.*` 通道。

## 实现测试（自动化）

- **`@ipab/app-sdk`
  包契约、开发者入口与独立旧运行时适配器（`packages/app-sdk`）**
  - [TC-01：主入口导出、常量、无环依赖边界与 IpabAbiError 契约](./cases/TC-01.md)
  - [TC-02：hasAppContext / getAppContext 版本校验与扩展能力守卫](./cases/TC-02.md)
  - [TC-03：standalone legacy-adapter 适配旧运行时（pre-v1）上下文](./cases/TC-03.md)
  - [TC-04：readBoundedStream 与 ./protocol 共享协议工具校验](./cases/TC-04.md)
- **内核 ABI 握手、洁净新运行时与多宿主能力边界（`apps/cli`）**
  - [TC-05：新运行时 handshake 握手、6 项正交原语与零遗留降级逻辑](./cases/TC-05.md)
  - [TC-06：多宿主 IPC 能力边界（cli-daemon.ts 严禁声明 channels）](./cases/TC-06.md)
- **VFS 内容寻址只读 Syscall（`get`）**
  - [TC-07：get 按规范 CID 与 ipab:// URI 读取目录条目、retain 与 1 MiB 目录上限](./cases/TC-07.md)
  - [TC-08：get 文件节点惰性流打开、单文件 CID 直读与零句柄泄漏](./cases/TC-08.md)
  - [TC-09：get 阶段取消、拉流前预取消零 RPC 与读流中取消清理](./cases/TC-09.md)
- **输出空间写入 Syscall（`put`）**
  - [TC-10：put 流式写入、1-in-flight 背压、64 KiB 切片与 32 流并发上限](./cases/TC-10.md)
  - [TC-11：put 零拷贝挂载 { cid }、规范 CIDv1 返回与取消防幽灵提交](./cases/TC-11.md)
- **通用双向子通道（`openChannel`）与 JSON-RPC 2.0 传输**
  - [TC-12：openChannel 命名空间治理、未支持/无权限区分与单活冲突](./cases/TC-12.md)
  - [TC-13：双向 JSON-RPC 2.0 帧收发、1 MiB 帧校验与 64 帧在途背压](./cases/TC-13.md)
  - [TC-14：64 帧预监听微缓冲、事件循环保活与幂等关闭](./cases/TC-14.md)
  - [TC-15：握手期取消后置清理与进程退出/IPC 断开原子回收](./cases/TC-15.md)
- **向后兼容回归验证（方案 A）**
  - [TC-16：既有 App 顶层兼容挂点与遗留 VFS/Output/Open/特权 API 零破坏回归](./cases/TC-16.md)

## 部署测试（端到端／手工）

- **最小非 MCP 回环测试 App 端到端验证**
  - [TC-17：最小非 MCP 回环测试 App（ipab.test.echo 通道）端到端验证](./cases/TC-17.md)
- **包产物合规与仓库全量门禁验证**
  - [TC-18：工作区全量构建、包产物校验（publint）与根 pnpm check 门禁验收](./cases/TC-18.md)

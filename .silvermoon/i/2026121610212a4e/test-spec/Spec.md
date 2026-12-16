# 测试规格（索引）：Windows 状态存储 ACL 预检、多目录 Bundle 启动性能与嵌入握手超时修复

> Idea：`2026121610212a4e`（alias：`windows-acl-startup-embed-timeout`）。
> 上游：`test-scope`（`6075693b03af4c3bf043f48b26689477a42e1bfa`）。

## 公共测试环境与前置条件

- 运行时：Node.js `>=22.20.0`（本机验证环境 Windows + Node v26），包管理器
  `pnpm@12.29.0`。
- 单元测试与 Mock 测试通过 Vitest（`pnpm test-ci` /
  `pnpm check`）运行；真实 Windows ACL 与端到端性能回归在隔离临时目录（经
  `realpathSync.native` 规范化，避免 Windows
  8.3 短路径干扰）执行并在结束后完整清理。

## 实现测试（自动化）

- **Windows ACL 持久化 Worker 与受管私有子目录缓存**
  - [TC-01：持久化 Worker 复用与帧编码](./cases/TC-01.md)
  - [TC-02：Worker 异常 fail-closed 与自动重建](./cases/TC-02.md)
  - [TC-03：状态目录单趟校验预热与 ReparsePoint 护栏](./cases/TC-03.md)
  - [TC-04：Daemon 日志继承与 Windows ACL 负向安全](./cases/TC-04.md)
- **Bundle 校验、块保留与 App 元数据缓存**
  - [TC-05：validatedBundle 仅根保留与 GC 完整性](./cases/TC-05.md)
  - [TC-06：validatedAppCache 不可变复用与独立所有权](./cases/TC-06.md)
- **IPC VFS 多目录遍历与读取吞吐**
  - [TC-07：ContextHandler 普通 Bundle 根缓存](./cases/TC-07.md)
  - [TC-08：ContextHandler 目录受控并发读取与边界](./cases/TC-08.md)
- **嵌入打开分层超时、独立错误码与确定性清理**
  - [TC-09：EmbedLimitsConfig 兼容与分层预算](./cases/TC-09.md)
  - [TC-10：EMBED_INIT_TIMEOUT 与 EMBED_REVOKED 严格解耦](./cases/TC-10.md)
  - [TC-11：超时取消清理与多父合并等待保护](./cases/TC-11.md)
- **Windows 大型多目录 Bundle 与第三方 `session.embed` 端到端回归**
  - [TC-12：大型自闭环多目录 Bundle 启动性能回归](./cases/TC-12.md)
  - [TC-13：第三方 IPAB_SESSION_EMBED_ALLOWLIST 端到端闭环](./cases/TC-13.md)

## 部署测试（端到端／手工）

- **Windows 隔离环境实际构建与 CLI 验收**
  - [D-01：Windows 隔离 Daemon 启动与多目录自闭环 Bundle 验收](./cases/D-01.md)
  - [D-02：Windows 第三方容器 App 嵌入闭环与文档核验](./cases/D-02.md)

# 测试范围：将自托管 Hub 服务端拆分为独立 App（`@ipab/hub`）

> 对应需求规格：[requirements/Spec.md](../requirements/Spec.md)
> 对应技术规格：[technical-spec/Spec.md](../technical-spec/Spec.md)、[technical-spec/Supplemental.md](../technical-spec/Supplemental.md)

## 实现测试（自动化）

- **`@ipab/hub-protocol` 共享协议与 UnixFS 核心**
  - **协议签名、验签与 CAR 编解码**
    - `TC-01`：`@ipab/hub-protocol`
      协议签名验签、重放保护与 CAR 编解码——验证 Ed25519 签名与验签、`NonceReplayCache`
      重放拦截、DAG-CBOR 与 CAR 编解码及 URL/权限解析行为。
  - **路径规范化与 UnixFS Mutation**
    - `TC-02`：`@ipab/hub-protocol/unixfs` 路径规范化与 UnixFS 树变更——验证
      `normalizeSwarmFsPath`、`applyUnixfsMutations`、`resolveUnixfsPath`、`listUnixfsDirectory`
      与初始 Root Bundle 创建及 `HubError` 错误语义。
- **`@ipab/hub`（`ipab-hub`）独立服务端 CLI 与存储兼容**
  - **精简 CLI 参数解析与环境变量覆盖**
    - `TC-03`：`ipab-hub` 精简 CLI 参数解析、环境变量优先级与非法参数校验——验证
      `init`/`serve`/`--help`/`--version`/`--json`、CLI > 环境变量 > 默认值覆盖、互斥参数与已移除参数（`--max-history`、`--swarm-id`、`--owner-key-file`）均返回退出码
      `2`。
  - **生命周期信号与既有存储兼容**
    - `TC-04`：`ipab-hub` 优雅关闭与既有数据目录零迁移启动——验证
      `SIGINT`/`SIGTERM` 优雅停止 HTTP 监听并关闭 `IpfsStore`（退出码
      `0`），以及旧版 `ipab hub init` 生成的数据目录可直接由
      `ipab-hub serve --dir` 启动。
- **`@ipab/cli`（`ipab`）命令面变化与跨包协同闭环**
  - **CLI 命令面精简与迁移引导**
    - `TC-05`：`@ipab/cli` 移除 `hub init`/`serve`
      并保留 Owner 远程管理命令——验证 `ipab hub init` / `ipab hub serve`
      返回退出码 `2` 及迁移提示、从 `--help` 移除，且
      `hub request`/`member`/`authority`/`ui` 保持不变。
  - **独立 Hub 与 CLI 端到端协作**
    - `TC-06`：独立 `@ipab/hub` 与 `@ipab/cli` 跨包协同闭环——验证
      `swarm join`、Owner 远程审批、`publish`/`get`、并发路径自动合并、`PATH_CONFLICT`
      报错与 `ipab hub ui` 远程管理。
- **依赖隔离、交付物校验与 Package Smoke**
  - **包边界与独立安装运行门禁**
    - `TC-07`：依赖隔离断言、`publint` 与 11 包 `package-smoke` 验证——验证
      `@ipab/hub` 与 `@ipab/hub-protocol` 不含重客户端依赖且 `engines.node`
      一致、11 个交付包通过 `publint`，并在无 `@ipab/cli` 的干净环境中独立运行
      `ipab-hub init` / `serve`。

## 部署测试（端到端／手工）

- **自托管 Hub 独立部署、HTTPS/反代接入与文档走查**
  - **打包安装、多设备或回环反代接入与文档一致性**
    - `TC-08`：独立安装
      `ipab-hub`、HTTPS/反代模拟接入与自托管文档走查——验证打包产物独立安装、两台设备或本机回环反代（`--trust-proxy` +
      `--join-code`）接入与 Owner 远程管理，以及
      `docs/self-hosted-hub.md`、`apps/hub/README.md` 与 `skills/ipab/SKILL.md`
      命令走查一致。

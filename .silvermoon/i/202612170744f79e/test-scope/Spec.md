# 测试范围：普通 App 默认支持受限子会话嵌入

> Idea：`202612170744f79e`（`default-session-embed`）；阶段：`test-scope`。

## 实现测试（自动化）

- **默认嵌入能力与生命周期**
  - **零声明零白名单默认可用**
    - `TC-01`（普通 App 默认可用 `ipab.embed/v1`）：验证未声明 `capabilities`
      且未设置 `IPAB_SESSION_EMBED_ALLOWLIST` 的普通 App 可直接完成
      `open`（`kind: "target"`）→ `rpc` → `events` → `detach`
      全流程并在 run 结束后吊销嵌入能力。
  - **内容寻址升级连续性**
    - `TC-02`（CID 升级后嵌入能力持续可用）：验证普通 App 升级产生新 CID 后无需更新任何白名单或重启 Daemon 仍可直接打开
      `ipab.embed/v1` 并嵌入子会话。

- **特权隔离与运行时安全边界**
  - **特权通道隔离**
    - `TC-03`（`builtin://console` 隔离与普通 App 禁止提权）：验证
      `builtin://console` 的 `ConsoleGrant`、`privileged-console` 与 `console.*`
      授权保持不变，且默认具备嵌入能力的普通 App 无法调用 `console.*` 或提权。
  - **`scoped-app` 安全约束**
    - `TC-04`（`scoped-app` 运行时安全边界）：验证普通 App 发起
      `kind: "session"`、非法目标/本地路径、嵌套 Console
      App、自嵌入、成环嵌入、越权 Swarm 目标及超配额嵌入均按既有错误码拒绝，且空
      `grantedCapabilities` 返回 `CHANNEL_FORBIDDEN`。

- **视图 CSP、`viewGrant` 与 `ipab.static` 联动**
  - **裸路径与非法票据防护**
    - `TC-05`（裸 `/ui/r/` 强缓存与非法 `?viewGrant=` 拒绝）：验证裸
      `/ui/r/<cid>/...` 仍返回 `frame-src 'none'` 与 `immutable`
      强缓存，非法/过期/跨路径/已吊销 `?viewGrant=` 返回 `404`、`no-store` 与
      `frame-src 'none'`。
  - **启动期放行与静态通道联动**
    - `TC-06`（默认 `allowEmbedFrames` 与 `ipab.static`
      联动吊销）：验证普通 App 启动期视图即携带 `allowEmbedFrames: true` 的
      `?viewGrant=`（`private, no-cache`），打开/关闭 `ipab.static`
      文档模式时正确切换 `private, no-store`、`/ui/s/<token>/d/`
      放行及旧票据吊销。

- **构建契约、目录索引与兼容清理**
  - **Authoring 构建契约**
    - `TC-07`（`ipab.yaml` 拒绝顶层 `capabilities` 且保留
      `discovery.capabilities`）：验证顶层 `capabilities`
      按未知字段报错且不再生成 `resources/ipab-capabilities.v1.json`，同时
      `discovery.capabilities` 仍正常解析输出。
  - **目录索引与旧 Bundle 兼容**
    - `TC-08`（`app inspect` 移除 `embedCapability` 与旧 Bundle 兼容加载）：验证
      `app inspect` 返回结果不再包含 `embedCapability`，`ValidatedAppCache`
      清理能力字段，且含历史 `resources/ipab-capabilities.v1.json`
      的旧 Bundle 仍可正常加载并默认嵌入。
  - **环境变量清理**
    - `TC-09`（移除 `IPAB_SESSION_EMBED_ALLOWLIST`
      剥离与策略依赖）：验证 Daemon 与 CLI 子进程启动不再读取或剥离
      `IPAB_SESSION_EMBED_ALLOWLIST`，旧策略模块清理后无残留引用。

## 部署测试（端到端／手工）

- **仓库根级质量门禁**
  - **全量构建与检查**
    - `D-01`（仓库根级 `check` 全量验证）：验证在工作区执行根级
      `typecheck`、`lint`、`format-check`、`test` 与 `build` 全部通过。

- **构建产物 CLI 端到端验证**
  - **真实 CLI 冒烟**
    - `D-02`（构建后 CLI 默认嵌入与 `app inspect --json`
      冒烟）：验证构建产物在不设置 `IPAB_SESSION_EMBED_ALLOWLIST`、无顶层
      `capabilities` 声明下完成普通 App 构建、`app inspect --json` 无
      `embedCapability` 以及默认嵌入子会话视图。

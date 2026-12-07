# 补充设计：Daemon 常驻 MCP Server 工程实现、安全边界与平滑演进

> 本文件回答 `research-scope` 中由 Agent 补充调研的 3
> 个工程实现问题，与核心设计 [Spec.md](./Spec.md) 配套。

---

## 补充问题 1：薄 stdio 代理（`ipab mcp`）的冷启动、端点发现与自动重连

### 现状调研

- `apps/cli/src/daemon.ts` 中的 `serveDaemon`
  默认监听回环随机端口（`127.0.0.1:0`），每次启动生成 64 位十六进制随机 `Bearer`
  Token，并写入受保护的 `<stateDir>/swarm-daemon/endpoint.json`。
- `apps/cli/src/daemon.ts` 已提供 `daemonClientEndpoint(stateDir)`（带 `/health`
  探测）与 `ensureDaemon(stateDir, env)`（带排他锁的单例冷启动）。
- 当前 M2 的 `apps/cli/src/mcp-bridge.ts`
  将所有 MCP 路由与会话生命周期直接绑定在 `ipab mcp`
  进程内存中，一旦宿主重启该 stdio 进程，所有托管状态随之丢失。

### 设计方案

1. **极薄转发器架构**：`ipab mcp` 不再持有任何 Session
   Registry 或业务状态，仅作为
   `stdin/stdout (JSON-RPC NDJSON) ↔ Daemon http://127.0.0.1:<port>/mcp (Streamable HTTP)`
   的有状态转发代理。
2. **冷启动与凭据发现**：
   - 启动时先调用 `ensureDaemon(stateDir, env)`
     确保常驻 Daemon 运行，并从受保护的 `swarm-daemon/endpoint.json` 读取
     `{ port, token }`；
   - 向上游 Daemon `/mcp` 发起 `initialize` 请求并保存 Daemon 返回的
     `Mcp-Session-Id`。
3. **Daemon 重启后的透明重连**：
   - 当转发请求遇到连接拒绝（`ECONNREFUSED`）、连接中断或
     `401/403`（Token 随 Daemon 重启轮换）或 `404`（旧 `Mcp-Session-Id`
     失效）时：
     - 代理自动重新执行 `ensureDaemon` 获取最新 `{ port, token }`；
     - 使用缓存的客户端 `initialize`
       参数（`clientInfo`、`capabilities`、`protocolVersion`）静默向新 Daemon 重建一次 MCP
       Session；
     - 对幂等请求自动重试一次，对非幂等写操作返回明确的
       `DAEMON_RESTARTED_RETRYABLE` 错误提示，避免静默重复写入。
4. **生命周期解耦**：当宿主关闭 `ipab mcp` 的 `stdin` 时，代理向 Daemon 发送
   `DELETE /mcp`（携带
   `Mcp-Session-Id`）通知该 MCP 视口已断开，随后优雅退出；Daemon 收到视口断开通知后，仅将关联的活跃 Session 转为
   `detached`，绝不终止 App 进程。

---

## 补充问题 2：Daemon 回环 `/mcp` 安全边界与空闲退出协同

### 1. 回环安全边界

复用并强化 `apps/cli/src/daemon.ts` 既有的回环防护体系：

- **仅绑定 `127.0.0.1`**：绝不监听 `0.0.0.0` 或公网接口。
- **严格鉴权**：`/mcp` 所有方法（`POST`、`GET`、`DELETE`）均强制校验
  `Authorization: Bearer <token>`（使用 `timingSafeEqual`
  常量时间比对），不开放免鉴权回环访问。
- **防 DNS Rebinding 与跨站访问**：严格复用 `allowedLoopbackHost(host, port)` 与
  `allowedLoopbackOrigin(origin, port)`；对非回环 `Host` 或携带非预期 `Origin`
  的请求直接返回 `403`。
- **请求体与并发上限**：对 `/mcp` 单次 JSON-RPC 请求体设置明确上限（与现有
  `daemon-api.ts` 一致），并限制单 Daemon 最大并发托管 Session 数（默认沿用
  `MAX_MANAGED_SESSIONS = 8`，可通过配置调整）。
- **无静态 Token 泄露到 IDE 配置**：因为默认接入走
  `ipab mcp`（stdio），各 IDE 配置文件中无需写入静态明文 Token，凭据始终留在受操作系统 ACL 保护的
  `swarm-daemon/endpoint.json` 中。

### 2. 与 `IPAB_DAEMON_IDLE_TIMEOUT_MS` 空闲退出机制协同

- `serveDaemon` 通过 `options.hasActiveWork?.()`
  决定空闲计时器到期后是否允许退出。
- 扩展 `hasActiveWork()` 的判定逻辑：
  - 只要 `SessionRegistry` 中存在任意 `starting`、`active` 或 `detached`
    状态的 Session，**或者**存在尚未关闭的活跃 MCP 视口连接，`hasActiveWork()`
    必须返回 `true`，禁止 Daemon 空闲退出。
  - 仅当所有 Session 均已显式进入终态（`finished`，且无残留活跃视口）时，才恢复允许空闲退出。
- **机器重启或异常终止后的恢复**：Daemon 将活跃 Session 的最小元数据索引持久化到状态目录（或复用
  `runs` 表中未终结记录）；Daemon 再次启动时，探测记录中的 `pid`
  已不存在则自动将其标记为
  `crashed`，确保不会在重启后静默丢失未闭合会话的可见性。

---

## 补充问题 3：与 M2 `@ipab/open-sdk` 零改动演进及 M3-b Console 对接

### 1. 复用与下沉路径（App 侧零改动）

- **`@ipab/open-sdk` 零改动**：`packages/open-sdk/src/mcp-apps/` 的
  `defineMcpApp`、`runMcpApp`、`connectMcpAppView` 保持现有协议不变；下游 Open
  App 依然按 M2 规范暴露自身回环 Streamable HTTP MCP 端点、`ui://` 视图与工具。
- **路由层下沉复用**：
  - 将 `apps/cli/src/mcp-bridge.ts`
    中的下游连接管理（`DownstreamMcpClient`）、超时控制（`withTimeout`）、工具/资源提取逻辑抽离至 Daemon 侧
    `SessionRegistry` 与 `SessionToolRouter`；
  - Daemon 直接在进程内托管 `origin: "daemon"` 的 App（复用 `ContextHandler` 与
    `DaemonService.runs`），同时通过新增内部回环接口（`/v1/sessions/register`、`/v1/sessions/:id/heartbeat`、`/v1/sessions/:id/unregister`）接纳终端
    `ipab open` / `ipab exec` 注册的 `origin: "cli"` Session；
  - `apps/cli/src/mcp-bridge.ts` 精简为连接 Daemon `/mcp`
    的薄 stdio 转发器（旧的直连桥接逻辑整体由 Daemon 承接）。

### 2. 与 M3-b `runtime-session-console` 共享数据源

- 在 Daemon 内部 HTTP API 新增 `/v1/sessions`（列表与单条详情）及
  `/v1/sessions/:id/close`（受控关闭并进入 `finished`，可选 `save`），与
  `/v1/runs` 保持同一套 `runId` 关联。
- `runtime-session-console`（Idea `2026120615186771`）与 `daemon-ui.ts`
  只读状态页可直接消费 `/v1/sessions`，统一展示：
  - 全部 `active` / `detached` / `crashed` Session；
  - 每个 Session 的来源（`cli` / `daemon`）、模式（`open` /
    `exec`）、输入 CID、当前 revision、Checkpoint 列表、本地 Web UI 入口；
  - 对 `detached` / `crashed` Session 提供显式接管或关闭入口，形成完整的“MCP +
    CLI + Console”统一运维闭环。

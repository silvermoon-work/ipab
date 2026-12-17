# 核心设计：单父会话并发嵌入上限可配置且支持关闭

> Idea：`2026121615396e89`；alias：`configurable-embed-limit`。
> 配套补充设计见 [Supplemental.md](./Supplemental.md)。

## 用户关注的问题（调研结果）

### Q1：配置入口、键名、默认值、优先级与查询方式

- **宿主配置键名**：在 `apps/cli/src/config.ts` 的 `ConfigKey` 联合类型中新增
  **`embed.maxPerParent`**，遵循既有 `<domain>.<camelCase>` 命名规范（与
  `daemon.uiPort`、`swarm.cacheTtl`、`history.limit` 一致）。
- **环境变量**：在 `environments` 映射中新增
  **`IPAB_EMBED_MAX_PER_PARENT`**，遵循既有 `IPAB_<DOMAIN>_<UPPER_SNAKE>`
  规范。
- **默认值**：`defaults["embed.maxPerParent"] = 4`，与
  `DEFAULT_EMBED_LIMITS_CONFIG.maxEmbedsPerParent = 4`
  保持严格一致，不改变未配置宿主的保守保护基线。
- **优先级**：直接沿用 `effectiveConfig()` 标准优先级
  **`env > user（state.sqlite config 表）> default`**（不新增顶层 CLI flag）。
- **读写与查询入口**：接入既有宿主配置闭环，自动支持：
  - `ipab config get [embed.maxPerParent] [--json]`
  - `ipab config set embed.maxPerParent <value>`
  - `ipab config reset embed.maxPerParent`
  - Daemon HTTP `GET /v1/host/config[?key=embed.maxPerParent]`、
    `PUT /v1/host/config/embed.maxPerParent`、
    `DELETE /v1/host/config/embed.maxPerParent`
  - MCP 只读工具 `config_get`（按 key 透传，无需额外白名单）

### Q2：显式关闭上限的表达、校验与恢复默认

- **规范存储与运行期表示**：采用 **`0`** 表示“无上限 / 关闭限制”，正安全整数
  （`>= 1`）表示有限上限。理由：
  1. 与仓库既有 `daemon.uiPort = 0`（自动端口）和
     `swarm.cacheTtl = 0`（关闭缓存）惯例一致；
  2. 保持 `EmbedLimitsConfig.maxEmbedsPerParent` 为 `number`、SQLite `config`
     表与 JSON 响应均为稳定数值类型，避免对调用方和测试造成不必要的类型破坏。
- **文本输入别名与严格校验**（`parseValue("embed.maxPerParent", value, text)`）：
  - 当 `text = true`（CLI 文本参数、HTTP 字符串值、环境变量）：
    - `"default"` → 归一化为默认值 `4`（与 `daemon.uiPort` / `swarm.*` 一致）；
    - `"unlimited"` → 归一化为 `0`（显式关闭上限的易读别名）；
    - `/^(0|[1-9]\d*)$/` 且为安全整数 → 转为对应 `number`（`0` 或正整数）。
  - 当 `text = false`（SQLite 读取 / JSON 数值体）：
    - 仅接受
      `typeof value === "number" && Number.isSafeInteger(value) && value >= 0`。
  - 其他任何输入（负数、小数、前导零如
    `"01"`、含空白、空字符串、`null`、布尔值、
    `NaN`、`Infinity`、超出安全整数范围或未知字符串）均以 `syntax(...)` 拒绝
    （`exitCode = 2`），不静默放开。
- **`resolveEmbedLimitsConfig`
  校验更新**（`apps/cli/src/daemon-embed-session.ts`）：
  - 将 `maxEmbedsPerParent` 从 `assertPositiveInteger` 改为
    `assertNonNegativeInteger`；`0`
    合法且语义为无上限，负数、非整数、非有限数仍抛出
    `EmbedSessionError("VALIDATION_ERROR", ..., 2)`。
- **恢复默认**：
  - `ipab config reset embed.maxPerParent` 删除 SQLite 中的用户覆盖项，按
    `env > default(4)` 回退；
  - `ipab config set embed.maxPerParent default` 将用户配置显式写回 `4`。
- **异常配置 Fail-Closed**：
  - 非法 `IPAB_EMBED_MAX_PER_PARENT` 在 `effectiveConfig()` 解析阶段即抛出
    `HostError`（`exitCode = 2`）；
  - SQLite 中损坏值在 `state.config()` 的 `validateUserConfig()` 阶段即拒绝。

### Q3：生效时机（免重启）与运行中会话／排队请求处理

- **免重启动态生效**：
  - 与 `DaemonService` 现有
    `getBuiltinConsoleCid: () => this.configuredConsoleCid()`
    模式保持完全一致：
    - 在 `EmbedRegistryHost` 新增可选回调 `getMaxEmbedsPerParent?(): number`；
    - 在 `SessionRegistryOptions` 新增可选回调
      `getMaxEmbedsPerParent?: () => number`；
    - 在 `DaemonService` 构造 `SessionRegistry` 时传入
      `getMaxEmbedsPerParent: () => this.configuredMaxEmbedsPerParent()`，其中
      `configuredMaxEmbedsPerParent()` 实时读取
      `this.configValue("embed.maxPerParent")`
      （即动态求值 `env > state.sqlite > default(4)`）；
    - 当测试或调用方显式传入
      `SessionRegistryOptions.embedLimits.maxEmbedsPerParent`
      时，优先使用显式覆盖值，保证既有单测隔离不受影响。
  - 用户通过 `ipab config set` / `ipab config reset`（或 HTTP
    `PUT`/`DELETE /v1/host/config/embed.maxPerParent`）
    修改配置后，**无需重启 Daemon**，下一次 `open()`
    挂载请求立即读取最新生效上限。
  - 若宿主机为 Daemon 进程设置了
    `IPAB_EMBED_MAX_PER_PARENT`，按标准优先级由环境变量覆盖用户配置，变更环境变量仍需重启 Daemon。
- **调低上限时的运行中父会话**：
  - **不强制驱逐或 detach 已挂载的子会话**（符合需求非目标：不引入自动驱逐，避免破坏用户未保存工作）；
  - 后续新的 `open()` 请求会即时看到新上限 `N`，只要
    `activeEmbeds + pending >= N`
    即返回 `EMBED_QUOTA_EXCEEDED`（携带当前生效 `maxEmbedsPerParent: N` 与真实
    `activeEmbeds`），直到活跃挂载数降到 `N` 以下。
- **已入队 / 进行中的 `open()` 请求**：
  - 配额准入校验位于 `assertParentCanEmbed()`；在 `open()` 入口与
    `openReserved()`
    关键检查点均读取实时 `resolveEffectiveMaxEmbedsPerParent()`：
    - 当 `maxEmbedsPerParent === 0` 时跳过数量上限拦截；
    - 当 `maxEmbedsPerParent > 0` 时按
      `parent.childEmbedIds.size + pending >= maxEmbedsPerParent`
      拒绝并清理临时孤儿资源，不会泄漏 `pending` 槽位。

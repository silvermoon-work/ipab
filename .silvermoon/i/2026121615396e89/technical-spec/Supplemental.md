# 补充设计：单父会话并发嵌入上限的计数、诊断与边界

> Idea：`2026121615396e89`；alias：`configurable-embed-limit`。
> 对应核心设计见 [Spec.md](./Spec.md)。

## 其他补充问题（调研结果）

### Q4：单父会话计数口径与诊断信息

- **计数口径**：
  - 沿用 `EmbedSessionManager` 既有单父维度计数模型：
    - `parent.childEmbedIds.size`：当前已挂载到该父会话的活动 embed 附件数；
    - `slots.size`（`this.pending.get(parentSessionId)`）：当前正在进行中的并发
      `open()`
      槽位数（含新建 spawn 与复用 attach 的初始化窗口）；
    - `detach()` 或父会话关闭级联清理（`embed_parent_cleanup`）会移除对应
      `embedId`；任何失败、超时或撤销均在 `finally` / `release()` 释放 `pending`
      槽位。
  - 当实时 `maxEmbedsPerParent === 0`（无上限）时，`assertParentCanEmbed()`
    仍严格校验父会话状态（`!isAvailableStatus(parent.status)` 抛出
    `EMBED_SESSION_UNAVAILABLE`），仅跳过并发数量上限检查；防环
    （`EMBED_CYCLE_DETECTED`）、防自嵌入（`EMBED_SELF_APP_FORBIDDEN`）、只读隔离、
    权限校验以及全局 `SessionRegistry.maxSessions` 保护均不受影响。
- **诊断信息**：
  - 当 `maxEmbedsPerParent > 0` 且触发超限时，继续抛出
    `EmbedSessionError("EMBED_QUOTA_EXCEEDED", ...)`，错误消息与 `details`
    均携带当前实时生效的 `maxEmbedsPerParent` 以及 `parentSessionId`、
    `activeEmbeds`，确保调高/调低配置后诊断信息与实际生效值完全一致。

### Q5：与 `dynamic-embed-allowlist`（Idea `202612161342fa44`）的边界与文档协同

- **职责硬隔离**：
  - `embed.maxPerParent` / `IPAB_EMBED_MAX_PER_PARENT`
    属于**宿主资源容量配置**，存储在既有
    `state.sqlite` 的 `config` 表，通过通用 `ipab config` 与 `/v1/host/config`
    读写；
  - `session.embed` 授权白名单（`IPAB_SESSION_EMBED_ALLOWLIST` 及独立 Idea
    `202612161342fa44` 的 SQLite 授权表）属于**能力安全授权边界**。
  - 将 `embed.maxPerParent` 设为 `0` / `unlimited` **绝不会**向未授权普通 App
    授予 `session.embed` 能力，也不会绕过任何安全门禁。
- **文档更新范围**：
  - `docs/reference.md`：在配置键说明表中补充 `embed.maxPerParent`（默认值 `4`、
    环境变量 `IPAB_EMBED_MAX_PER_PARENT`、`0` 或 `unlimited`
    关闭上限、免重启生效）；
  - `docs/open-app.md`：在 `EMBED_QUOTA_EXCEEDED` 排障与嵌入说明处补充
    `embed.maxPerParent` / `IPAB_EMBED_MAX_PER_PARENT` 配置方法，并明确其与
    `IPAB_SESSION_EMBED_ALLOWLIST` 授权门禁彼此独立。

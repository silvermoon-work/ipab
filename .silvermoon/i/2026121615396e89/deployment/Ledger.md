# 部署记录（Ledger）：单父会话并发嵌入上限可配置且支持关闭

> Idea：`2026121615396e89`；alias：`configurable-embed-limit`。

## 部署内容（部署了哪些东西）

- **目标分支与提交**：`origin/main`，核心实现提交
  `b30ac9c4ffe2ba5ab2aa4c3d929c1484669c92b5`
- **关键变更**：
  - 新增宿主配置键 `embed.maxPerParent`（默认 `4`）与环境变量
    `IPAB_EMBED_MAX_PER_PARENT`；
  - 支持通过 `ipab config set embed.maxPerParent <N|0|unlimited|default>` 与
    `ipab config reset embed.maxPerParent`
    配置或关闭单父会话并发嵌入上限，运行中 Daemon **免重启即刻生效**；
  - 保留未配置时默认值 `4`
    的兼容性，以及防环、防自嵌入、`detach`、父关闭级联清理与
    `IPAB_SESSION_EMBED_ALLOWLIST` 授权边界不变。
- **回滚说明**：执行 `ipab config reset embed.maxPerParent` 并清除
  `IPAB_EMBED_MAX_PER_PARENT` 即可立即恢复默认上限
  `4`（无需重启 Daemon）；代码层面可回退提交 `b30ac9c4`。

## Agent 自测记录（验了哪些东西）

在本地构建产物 `apps/cli/dist/main.js` 与隔离临时 `--state-dir`
上执行了端到端自测（**D-01**，测后已停止临时 Daemon 并清理临时目录）：

1. `node apps/cli/dist/main.js config get embed.maxPerParent --json --state-dir <tmp>`
   → 自动拉起 Daemon 并返回
   `{"items":[{"key":"embed.maxPerParent","value":4,"source":"default"}]}`（exit
   0）。
2. `config set embed.maxPerParent 8` 后 `config get` → 返回
   `{"items":[{"key":"embed.maxPerParent","value":8,"source":"user"}]}`（exit
   0）。
3. `config set embed.maxPerParent unlimited` 后 `config get` → 归一化存储为
   `0`，返回
   `{"items":[{"key":"embed.maxPerParent","value":0,"source":"user"}]}`（exit
   0）。
4. `config set embed.maxPerParent -- -1` → 返回退出码 `2` 与清晰提示
   `embed.maxPerParent requires a non-negative safe integer (0 or unlimited to disable limit, or default).`。
5. `config reset embed.maxPerParent` 后 `config get` → 恢复
   `value: 4, source: "default"`（exit 0）。
6. 停止临时 Daemon 后设置 `IPAB_EMBED_MAX_PER_PARENT=6` 重新拉起并 `config get`
   → 返回
   `{"items":[{"key":"embed.maxPerParent","value":6,"source":"env"}]}`（exit
   0）。

## 用户验收指引

1. 在本地工作区执行 `pnpm build`（如需更新全局 `ipab` 命令，可按需运行
   `pnpm link-cli`）。
2. 查看与动态修改上限（无需重启 Daemon）：
   ```powershell
   ipab config get embed.maxPerParent
   ipab config set embed.maxPerParent 8
   ipab config set embed.maxPerParent unlimited   # 存为 0，关闭单父并发嵌入上限
   ipab config get embed.maxPerParent
   ```
3. 在容器型 Open App（如
   `@ipab/tower-app`）中连续打开超过 4 层子 App，确认不再触发
   `EMBED_QUOTA_EXCEEDED`。
4. 如需恢复默认保护值，执行 `ipab config reset embed.maxPerParent`（或设为正整数
   `N`）。
5. 验收通过后，告知我即可记录 `deployment` 的 `accept (authority: "user")`
   并完成闭环。

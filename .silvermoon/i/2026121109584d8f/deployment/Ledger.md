# 部署记录（Ledger）：IPAB CLI 命令体系重整与 OS 心智模型统一规划

> Idea ID：`2026121109584d8f`（`cli-command-redesign`）  
> 授权模式：用户已明确授权本 Idea 全部 7 个 checkpoint（含 `deployment`
> 最终验收）采用 `delegated`，并保留本地交付、未执行未经授权的远程 `git push`
> 或 npm 发布。

## 部署内容（部署了哪些东西）

- **构建产物**：`@ipab/cli`（`apps/cli/dist/main.js` 及内置资产
  `dist/builtins/skill.ipab.car`、`dist/builtins/*.car`）与全仓 18 个 workspace 包构建产物，对应实现提交
  `1e0a83b4`（基于 `origin/main` `a17743e7`）。
- **关键变更**：
  - 全 CLI 收敛为 4 层 15 个顶层入口（`fs`、`open`、`exec`、`session`、`mcp`、`swarm`、`binding`、`template`、`skill`、`bundle`、`store`、`profile`、`config`、`doctor`、`daemon`），全部单数名词，删除动词统一
    `rm`，全局选项前后置自由化；
  - `fs get` 通用导出与 `fs search`/`fs publish`/`fs cat --bytes` 收编；
  - `session` 与 `history` 合并对齐 `SessionStatus v2` 8 状态，补齐
    `session kill` 与 `daemon start|stop|restart|run|status`；
  - 取消 `daemon ui`/`hub ui`，切换类 Chrome `builtin://` URI，彻底移除
    `pin`/`unpin`（含 MCP `fs_pin`）与历史死代码；
  - 文档（`README.md`、`apps/*/README.md`、`docs/*.md`）与内置 Skill（`skills/ipab/`）同步更新。
- **回滚说明**：本轮变更尚未推送至远端或发布 npm，可通过 `git revert` 或切回
  `a17743e7` 回滚。

## Agent 自测记录（验了哪些东西）

使用真实构建产物 `node apps/cli/dist/main.js` 在隔离私有目录
`apps/cli/.test-work/deploy-verify-*`
下执行全部 5 项部署用例（`D01`–`D05`），自测完成后已优雅停止 Daemon 并清理临时目录：

1. **`D01`（`daemon` 全生命周期启停与状态探测）**：**PASS**
   - `daemon status --json`（未运行）→ `exit 1`，`{"running":false,...}`；
   - `daemon start --json` → `exit 0`；
   - `daemon status --json`（运行中）→ `exit 0`，PID `29216`；
   - `daemon restart --json` → `exit 0`，新 PID `17052`（确认进程重建）；
   - `daemon stop --json` → `exit 0`；
   - 再次 `daemon status --json` → `exit 1`。
2. **`D02`（`fs` 完整读写、发布、导出与搜索闭环）**：**PASS**
   - `fs publish docs/hello hello.md --json` → `exit 0`；
   - `fs ls docs --json`、`fs stat docs/hello --json`、`fs search hello --json`（2
     matches）→ 均 `exit 0`；
   - `fs cat ipab://local/docs/hello/.bundle.yaml --bytes 20` →
     `exit 0`，精确输出 20 字节（`title: IPAB Data\nent`）；
   - `fs get ipab://local/docs/hello -o out-unwrapped --json` →
     `exit 0`，解包产出 `hello.md`；
   - `fs get ipab://local/docs/hello --raw -o out-raw --json` →
     `exit 0`，产出原始 Artifact 节点文件（`.bundle-type.yaml`、`.bundle.yaml`、`entry.json`）。
3. **`D03` & `D04`（`session` 生命周期强杀、`builtin://console`
   启动与旧入口拒绝）**：**PASS**
   - `exec --no-open --json builtin://console` → `exit 0`，返回
     `sessionId: "s1"`；
   - `session list --json`（1 个活跃会话）、`session show s1 --json` →
     `exit 0`；
   - `session kill s1 --json` → `exit 0`，终态精确归因为 `interrupted`；
   - `session list --all --json`、`session rm s1 --yes --json` → `exit 0`；
   - 旧入口拒绝校验：`daemon ui`、`hub ui`、`pin list`、`get`、`history list`、`exec builtin:app.system-console`
     全部返回退出码 `2`。
4. **`D05`（成品帮助树与内置 Skill 核验）**：**PASS**
   - `ipab --help`（`exit 0`）完整呈现 15 个规范顶层入口；
   - 裸 `ipab daemon`（`exit 0`）仅输出帮助且包含
     `start|stop|restart|run|status`；
   - `pnpm --filter @ipab/cli build` 重建 `dist/builtins/skill.ipab.car` 并通过
     `seedSkillSource()` 校验。

## 用户验收指引

- 本地可直接执行 `pnpm link-cli` 后运行
  `ipab --help`、`ipab daemon status`、`ipab exec builtin://console`
  体验新 15 入口体系。
- 若需同步主线并让 `silvermoon check-idea 2026121109584d8f`
  完成远端同步校验，授权执行 `git push origin HEAD:main` 即可。

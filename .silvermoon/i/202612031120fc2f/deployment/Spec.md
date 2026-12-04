# 部署交付物：按 Idea 粒度动态调整 Checkpoint 接受策略（consensus / delegated）

## 1. 部署范围与构建产物

- **实现提交**：`bdacd1f8791fc5a06dbf78bd5c92ecf011079796`
- **构建产物（未发布 npm，仅完成本地全链路构建与合规校验）**：
  - `@silvermoon-work/silvermoon-core`（含冻结 v1 CID
    `bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4` 与新 v2 CID
    `bafkreigevpzjuqsea7flnod4thcpkazyq26uzjurq6dxpj6jsotxpgw46e`）
  - `@silvermoon-work/check.silvermoon-project` /
    `@silvermoon-work/check.silvermoon-idea` /
    `@silvermoon-work/check.silvermoon-commit`（已打包至各自 `dist/bundle.car`）
  - `silvermoon` CLI（`silvermoon/cli/dist/main.js` 及 `dist/builtins/` 内全部
    6 项 CAR 与有序 `schema.events.v1.json`、`schema.events.v2.json`）

## 2. Agent 部署自测记录

1. **构建与发布包合规（TC-10）**：
   - 按依赖序完成 `core` → `check-project` / `check-idea` / `check-commit` →
     `silvermoon` CLI 构建，全部通过。
   - `pnpm --filter silvermoon lint-package`（`publint --strict`）通过（`All good!`），确认
     `@silvermoon-work/silvermoon-core` 仅位于
     `devDependencies`，未泄露至公开包运行时依赖。
2. **冷启动离线 Event Schema 解引用与自动注入（TC-11）**：
   - 在全新独立 `--state-dir` 与独立 `TASK_CONTENT_CONFIG` 下，直接执行
     `node silvermoon/cli/dist/main.js inspect <v1Cid>` 与
     `inspect <v2Cid>`，无需预先运行任何命令即成功离线读出完整 v1（7 种事件）与
     v2（9 种事件）canonical JSON Schema。
   - 执行 `create-idea` 与 `check-changes` 自动完成 6 项 CAR 与 v1/v2 Event
     Schema 的两阶段幂等注入，新建 Idea 首行准确写入 v2 `eventSchemaCid`。
3. **本仓真实 `check-idea` 与 `check-changes` 端到端验证**：
   - 使用新构建的 `silvermoon/cli/dist/main.js` 在真实 `silvermoon-work/ipab`
     仓库运行 `check-idea 202612031120fc2f --json`，成功验证真实旧 v1 Idea
     的兼容推进、完整输出 `acceptanceSources`、`diagnostic` 与可读
     `message`，并顺利推进至 `deployment` 阶段。
   - 在独立临时仓库中验证 D2 场景 A/B 合法事件序列与未升级 v1 拒绝／显式
     `upgradeEventSchema` 升级后通过 `check-changes`。

## 3. 用户验收操作指引

请按需执行以下任一或全部验证命令（使用当前 worktree 构建好的 CLI）：

```sh
# 1. 验证离线冷启动读取 v1 / v2 Event Schema
node silvermoon/cli/dist/main.js inspect bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4
node silvermoon/cli/dist/main.js inspect bafkreigevpzjuqsea7flnod4thcpkazyq26uzjurq6dxpj6jsotxpgw46e

# 2. 在本仓运行新 CLI 的 check-idea（查看 acceptanceSources / diagnostic / Policy 摘要）
node silvermoon/cli/dist/main.js check-idea 202612031120fc2f
```

确认真实部署结果符合预期后，请明确同意 `deployment` 阶段接受，我将追加
`deployment` 的 `accept`（`authority: "user"`）并完成本 Idea 收尾。

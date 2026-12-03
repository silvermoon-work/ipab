# 需求规格：支持按 Idea 粒度动态调整 Checkpoint 接受策略（consensus / delegated）

## 问题背景

目前 Silvermoon 的 `checkpointAcceptance`（将各阶段配置为 `consensus` 或
`delegated`）仅支持在项目级 `.silvermoon/config.yaml` 中统一声明，无法像
`preferredLanguage` / `setLanguage` 那样在单个 Idea 层面按需覆盖。

在实际多 Agent 协作中，不同 Idea 的风险与自治程度差异很大：高风险架构改动需要用户在关键阶段保持
`consensus`，而常规修复或用户明确授权主 Agent 托管的 Idea 则希望将部分中间 Checkpoint（如
`research-scope`、`technical-spec`、`test-scope` 等）在当前 Idea 内调整为
`delegated`，而不必修改全仓库配置。

## 预期目标

1. 在 Silvermoon 事件模型中引入新的 per-idea 事件类型，允许用户显式将当前 Idea 的指定 Checkpoint（7 个阶段之一）设置为
   `consensus`、`delegated` 或 `null`（恢复继承项目级配置／内置默认）。
2. 明确生效优先级（Idea 事件 > `.silvermoon/config.yaml` 的
   `checkpointAcceptance` > 内置默认）以及策略收紧／放宽对已有 `accept`
   记录的影响规则（收紧后旧 `delegate` 接受自然失效，不篡改历史事件）。
3. 明确权限与防越权纪律：该事件只能由用户显式授权触发，严禁 Agent 在等待用户审批时自行放宽策略。
4. 同步升级事件 Schema（保持对既有 `eventSchemaCid`
   老 Idea 的向后兼容）、`@silvermoon-work/silvermoon-core`、`check-idea`、`check-commit`、`silvermoon`
   CLI 与 `SKILL.md` 及对应测试。

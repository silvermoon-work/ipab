---
name: silvermoon
description: >-
  在 IPAB 体系下操作 Silvermoon 平级目录与 Check 驱动的提交／接受工作流，涵盖
  Idea 创建、阶段推进、提交前检查、事件日志追加与共识／委托接受纪律。
license: MIT
compatibility: >-
  Requires the self-contained silvermoon CLI (Node.js >=22.20.0, bundled IPAB
  local Swarm; works offline without any online Swarm).
---

# Silvermoon 工作流

Silvermoon 通过自包含的 `silvermoon` CLI（内置 IPAB 运行时、Check Runner、三个
Check Bundles、Idea 模板与本 Skill，按需幂等同步至本机
`ipab://local/.silvermoon/...`）驱动 7 个平级目录与只追加 `events.jsonl`
事件日志的工作流。

## 前置条件

- 已安装自包含的 `silvermoon` CLI（自带 IPAB 运行时与内置 Check Runner / Check
  Bundles / Idea 模板，离线可用，按需幂等同步至本机
  `ipab://local/.silvermoon/...`，不依赖任何在线 Swarm）。
- 项目根目录存在 `.silvermoon/config.yaml`：

```yaml
version: 2
primaryRepository: owner/repo
primaryBranch: main
# preferredLanguage: zh-CN
# checkpointAcceptance:
#   test-spec: delegated
#   implementation: delegated
```

## 项目就绪与创建 Idea

1. 运行 `silvermoon check-project` 校验仓库根、`.silvermoon` 容器与配置、
   `pre-commit` hook、工作区洁净度及 primary 同步状态。Onboarding
   阶段可在提交前先用 `silvermoon check-project` 预检本地配置与 hook，并用
   `silvermoon check-changes --worktree` 校验候选改动。
2. 运行 `silvermoon create-idea [<idea-id>] [--language <BCP-47>]` 渲染新 Idea
   目录（不自动暂存、提交或推送）。

## 推进与检查

- 执行 `silvermoon check-idea <idea-id>` 推进 Idea 检查；执行
  `silvermoon check-changes --staged|--worktree|--commit` 校验候选变更。
- 每次检查返回紧凑摘要与不可变 `outputCid`（Result Bundle 包含 `result.json`
  与 `check/` 原始 Check Spec）；需要查看某阶段完整指引或规则时，使用无状态的
  `silvermoon inspect <outputCid> <relativePath>`（例如
  `silvermoon inspect <outputCid> check/instructions/branch.md`）按需展开。

- `silvermoon-idea` 先校验标准化前提，再严格按 7 个阶段顺序推进：
  `requirements` → `research-scope` → `technical-spec` → `test-scope` →
  `test-spec` → `implementation` → `deployment`。
- 完整阅读每一条 Problem 与阶段指引，只在首个归属阶段与步骤采取行动；状态变更后重新运行
  Check 获取最新报告。任何内容、引擎、I/O、取消、并发或权威不可用错误都不能视作通过。

## 提交前检查

- 使用 `silvermoon-commit` Check 独立校验候选变更快照，支持
  `worktree`（暂存前相对
  `HEAD`）、`staged`（授权提交前相对暂存区）与 `commit`（提交历史核验）模式。
- 暂存前先验 `worktree`，经授权提交前再验 `staged`。快照合法不代表 Idea
  生命周期已完成。

## 数据结构与事件日志

每个 Idea 位于 `.silvermoon/i/<id>/`，包含 `events.jsonl` 与 7 个平级目录：

- `requirements`（需求规格）
- `research-scope`（调研范围）
- `technical-spec`（技术规格）
- `test-scope`（测试范围）
- `test-spec`（测试规格）
- `implementation`（实现交付物）
- `deployment`（部署交付物）

`Spec.md`
只是各阶段的主入口提示，而非机器强制模板或完整性门禁；具体支撑文档按归属放在对应目录内。标识符、事件字段名、目录路径与机器契约保持原样，不翻译。

`events.jsonl` 必须严格遵循只追加（append-only）纪律：

- 首行且唯一一条事件为 `created`（由 `silvermoon create-idea`
  生成），声明不可变的
  `idea`、`at`、`eventSchemaCid` 以及可选的 `language`。
- 后续事件必须以完整 **canonical JCS UTF-8 JSON**（键名按 UTF-16
  字典序严格升序、冒号/逗号后无多余空格、单行、以单个 LF `\n`
  结尾、无 BOM）直接追加在原文件末尾，完整保留原有 UTF-8 字节前缀。
- 严禁改写、删除、重排或截断历史事件；所有事件均
  `additionalProperties: false`（不包含
  `id` 或 `version` 字段），单日志受 1 MiB / 4096 行上限约束。
- 追加前须核对当前前缀与 primary 状态，遇并发冲突按正常流程整合；写入后须运行
  `silvermoon check-changes --worktree` / `--staged` 验证格式与前缀合法性。

### 7 种事件的精确契约与 JCS 示例

> 所有示例的键顺序均已严格符合 JCS 规范，可直接按相同键序构造；`at` 必须是合法的
> RFC 3339 / ISO-8601 UTC 时间戳（如 `2026-12-03T10:00:00.000Z`）。

1. **`created`**（仅首行且唯一，由 `silvermoon create-idea`
   自动生成，勿手写覆盖）
   - 必填：`at`、`eventSchemaCid`、`idea`、`type: "created"`；可选：`language`（规范 BCP
     47 标签）。

   ```json
   {
     "at": "2026-12-03T10:00:00.000Z",
     "eventSchemaCid": "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4",
     "idea": "202612031000abcd",
     "type": "created"
   }
   ```

2. **`submit`**（提交某阶段当前目录树与直接前置目录树）
   - 必填：`at`、`object`（7 个阶段 ID 之一）、`revision`（40/64 位小写十六进制真实 Git
     tree ID）、`type: "submit"`、`upstream`（直接前置阶段的真实 Git tree
     ID，`requirements` 阶段必须为 `null`）。

   ```json
   {
     "at": "2026-12-03T10:05:00.000Z",
     "object": "requirements",
     "revision": "<40-hex-tree-id>",
     "type": "submit",
     "upstream": null
   }
   ```

   ```json
   {
     "at": "2026-12-03T10:20:00.000Z",
     "object": "research-scope",
     "revision": "<40-hex-tree-id>",
     "type": "submit",
     "upstream": "<requirements-40-hex-tree-id>"
   }
   ```

3. **`accept`**（接受与目标 `submit` 完全一致的元组）
   - 必填：`at`、`authority`（`"user"` 或
     `"delegate"`）、`object`、`revision`、`type: "accept"`、`upstream`。

   ```json
   {
     "at": "2026-12-03T10:10:00.000Z",
     "authority": "user",
     "object": "requirements",
     "revision": "<40-hex-tree-id>",
     "type": "accept",
     "upstream": null
   }
   ```

4. **`setAlias`**（设置或清除 Idea 别名）
   - 必填：`alias`（匹配 `^[a-z][a-z0-9-]{0,63}$` 的字符串，或 `null`
     表示清除）、`at`、`type: "setAlias"`。

   ```json
   {
     "alias": "my-feature",
     "at": "2026-12-03T10:01:00.000Z",
     "type": "setAlias"
   }
   ```

5. **`setLanguage`**（设置或清除 Idea 内容语言）
   - 必填：`at`、`language`（规范 BCP 47 标签如 `"zh-CN"` / `"en-US"`，或 `null`
     表示清除）、`type: "setLanguage"`。

   ```json
   {
     "at": "2026-12-03T10:02:00.000Z",
     "language": "zh-CN",
     "type": "setLanguage"
   }
   ```

6. **`abandon`**（显式废弃 Idea；`reason` 为必填非空字符串）
   - 必填：`at`、`reason`（非空说明）、`type: "abandon"`。

   ```json
   {
     "at": "2026-12-03T11:00:00.000Z",
     "reason": "Superseded by another approach.",
     "type": "abandon"
   }
   ```

7. **`resume`**（经授权恢复已废弃的 Idea；不允许额外字段）
   - 必填：`at`、`type: "resume"`。
   ```json
   { "at": "2026-12-03T11:05:00.000Z", "type": "resume" }
   ```

### 获取真实 Git Tree ID

先将阶段目录内的文档变更正常提交（或通过 `silvermoon check-idea <id>` 报告的
`result.json` 读取），再通过 Git 读取该目录的真实 tree ID（绝不用 commit
ID 冒充）：

```sh
git rev-parse HEAD:.silvermoon/i/<idea-id>/<stage>
```

## 真实 Git Tree 元组与接受策略

- `submit` 字段为 `at`、`object`、`revision`、`type: "submit"`、`upstream`。
- `accept` 必须携带与目标 `submit` 相同的 `object`、`revision`、`upstream`
  元组，并附带 `authority`（`user` 或 `delegate`）。
- `revision` 必须是当前归属目录的完整真实 Git tree ID；`upstream`
  必须是直接前置目录的完整真实 Git tree ID（`requirements` 阶段为 `null`）。从
  Check 报告中读取完整 ID，绝不编造复合哈希、递归依赖树、用 commit 冒充
  tree、缩写 ID 或虚拟 Git 引用。
- 相同元组重复提交是幂等的，不会重置匹配的接受记录；目录内容变化、直接前置变化或上游失效时，旧接受自然失效，不会在新上下文中被复用。
- 可选项目配置 `checkpointAcceptance` 仅接受上述 7 个阶段 ID，取值为 `consensus`
  或 `delegated`。默认 `test-spec` 与 `implementation` 为 `delegated`，其余 5
  个阶段为 `consensus`。
- `consensus` 仅认可 `authority: "user"`；`delegated` 认可 `user` 或
  `delegate`。收紧策略后旧的 `delegate`
  接受自然失效；绝不改写历史 `authority`、在等待用户时放宽策略或伪造用户信号。

## 真实测试与部署的责任边界

**Check 只验证事件状态、当前目录 revision 与直接 upstream、接受策略、历史与协议规范、标准化及同步状态。Check 不判断测试、CI、报告真实性、用例完整性、受测代码或声明的提交／路径绑定。**
绝不能将机器检查通过等同于语义批准。

- **需求、调研、技术与测试范围（`requirements`、`research-scope`、`technical-spec`、`test-scope`）**：整理材料、提交准确元组、向用户展示当前内容，并在
  `consensus` 策略下获得用户明确接受。
- **测试规格（`test-spec`）**：默认 `delegated`
  允许 Agent 在真实评审后完成接受，但仍须依次记录 `submit` 与
  `accept`；若项目配置为 `consensus`，仍须由用户接受。
- **实现交付物（`implementation`）**：在本目录的支撑文档中明确记录新增、删除或修改了哪些测试用例以及提交到了哪个 commit（不要把这些说明塞进事件体）。在记录
  `delegated`
  接受之前，Agent 必须实际验证包含该 commit 的本地测试或 CI 通过；未运行或失败的测试绝不授权 Agent 声称通过。
- **部署交付物（`deployment`）**：在既有运维授权下先由 Agent 自测实际部署结果并准备部署支撑材料，提交准确元组后，请用户亲手操作验证真实部署结果并明确接受，再记录
  `deployment` 的
  `accept`（`authority: "user"`），不存在独立的 user-acceptance 阶段。绝不将沉默、一般反馈、演示、自测或 Git 提交推断为用户接受。
- **同步与授权边界**：在既有 Git 授权下正常同步已接受的材料与事件，并重新观察同一 Idea。绝不静默执行 reset、clean、force-push 或擅自 stage、commit、push；生产变更、发布、付费、破坏性操作与安装仍需各自独立授权。需要人类或外部决策时应停止等待，不要轮询未变化的 Check 结果。

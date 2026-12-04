---
name: silvermoon
description: >-
  在 IPAB 体系下操作 Silvermoon 平级目录与 Check 驱动的提交／接受工作流，涵盖
  Idea 创建、阶段推进、提交前检查、事件日志追加与共识／委托接受纪律。
license: MIT
compatibility: >-
  Requires Node.js >=22.20.0, Git, and the self-contained silvermoon CLI
  (bundled IPAB local Swarm; works offline without any online Swarm).
---

# Silvermoon 工作流

Silvermoon 通过自包含的 `silvermoon` CLI（自带 IPAB 运行时、内置 Check
Runner、Check Bundles、Idea 模板与本 Skill，离线可用，按需幂等同步至本机
`ipab://local/.silvermoon/...`，不依赖任何在线 Swarm），围绕
`.silvermoon/i/<id>/` 下的 7 个平级目录与只追加 `events.jsonl` 事件日志，以
Check 驱动 `submit → accept → synchronization` 推进工作。

## 前置条件与 Onboarding

1. **环境检查**：需要 Node.js `>=22.20.0`、Git（可访问仓库 primary
   branch）与已安装的 `silvermoon` CLI。先运行 `silvermoon --version`
   确认可用；若未安装，提示用户安装后再继续，不要擅自全局安装。
2. **项目配置**：项目根目录存在 `.silvermoon/config.yaml`：

```yaml
version: 2
primaryRepository: owner/repo
primaryBranch: main
# preferredLanguage: zh-CN
# checkpointAcceptance:
#   test-spec: delegated
#   implementation: delegated
```

3. **配置 `pre-commit` hook**：通过
   `git rev-parse --path-format=absolute --git-path hooks` 定位实际 hooks
   目录（尊重 `core.hooksPath` 与 linked worktree），在用户授权后写入或前置
   `pre-commit`（保留原有 hook 逻辑；非 Windows
   需赋执行权限；失败必须返回非零，不能用 `|| true` 掩盖）：

```sh
#!/bin/sh
# BEGIN Silvermoon check-changes
silvermoon check-changes --staged || exit $?
# END Silvermoon check-changes
```

4. **就绪校验**：运行 `silvermoon check-project` 校验仓库根、`.silvermoon`
   容器与配置、`pre-commit` hook、工作区洁净度及 primary 同步状态。Onboarding
   提交前可先用 `silvermoon check-project` 预检本地配置与 hook，并用
   `silvermoon check-changes --worktree` 与 `--staged` 校验候选改动。

## 命令速查

```sh
# 校验项目就绪度
silvermoon check-project [--repo <path>] [--state-dir <dir>] [--json]

# 创建新 Idea 目录（不自动暂存、提交或推送）
silvermoon create-idea [<idea-id>] [--repo <path>] [--language <BCP-47>] [--at <iso>] [--state-dir <dir>]

# 推进并检查指定 Idea（支持目录 ID 或最新 setAlias；可通过 .silvermoon/i/ 发现已有 Idea）
silvermoon check-idea <idea-id-or-alias> [--repo <path>] [--state-dir <dir>] [--json]

# 校验候选变更快照（默认 --worktree；指定提交用 --snapshot <rev>）
silvermoon check-changes [--worktree|--staged|--snapshot <rev>] [--allow-delete <id>...] [--repo <path>] [--state-dir <dir>] [--json]

# 无状态按需查看 Result Bundle 目录、result.json 或阶段指引
silvermoon inspect <outputCid> [relativePath] [--state-dir <dir>] [--json]
```

- **退出码**：`0` 表示通过，`1` 表示检查未通过或运行错误，`2` 表示 CLI
  参数错误。
- **渐进式查看详情**：每次检查返回紧凑摘要、`Output CID` 与精确的
  `Inspect details:` 命令。需要阅读完整机器结果时运行
  `silvermoon inspect <outputCid> result.json`（或在检查时加
  `--json`）；需要查看当前阶段指引或规则时，直接执行终端输出的
  `silvermoon inspect <outputCid> <relativePath>`，省略 `relativePath`
  可列出 Bundle 根目录。

## 端到端推进闭环

**关键前提**：`check-idea` 校验的是**已提交的 `HEAD` 与 `primary`
同步状态**（而非工作区未提交文件）。新建的 Idea 也需先提交并同步到
`primary`，才能通过 `idea-folder` 检查；归档的 `.silvermoon/ideas`
不会被读取。

`silvermoon-idea` 先校验标准化前提，再严格按 7 个阶段顺序推进：
`requirements` → `research-scope` → `technical-spec` → `test-scope` →
`test-spec` → `implementation` → `deployment`。

单个阶段的标准推进循环如下：

1. **编写材料**：在当前归属阶段目录更新主入口模板（前 5 阶段为
   `Spec.md`／`Supplemental.md`，后 2 阶段为 `Ledger.md`）及支撑文档。
2. **暂存前预检**：运行 `silvermoon check-changes --worktree`
   校验工作区相对 `HEAD` 的变更。
3. **提交与同步**：获得授权后暂存、运行 `silvermoon check-changes --staged`
   校验暂存区，再提交并同步到 `primary`（快照合法不代表 Idea 生命周期已完成）。
4. **运行 Idea 检查并获取真实 Git tree ID**：执行
   `silvermoon check-idea <id> --json`（或
   `inspect <outputCid> result.json`），完整阅读每一条 Problem
   与阶段指引，从中读取当前阶段目录的完整真实 `revision` 与直接前置
   `upstream`（也可在提交后运行
   `git rev-parse HEAD:.silvermoon/i/<idea-id>/<stage>` 读取目录真实 tree
   ID，绝不用 commit ID 冒充）。
5. **记录 `submit`**：直接向 `.silvermoon/i/<id>/events.jsonl` 末尾追加
   `submit` 事件，然后重复步骤 2–3 校验、提交并同步。
6. **取得并记录 `accept`**：按阶段生效策略完成接受（`consensus`
   需向用户展示内容并获明确同意；`delegated`
   需由 Agent 完成真实评审或验证测试），向 `events.jsonl` 追加同元组
   `accept` 事件，再校验、提交并同步。
7. **推进下一阶段**：重新运行 `silvermoon check-idea <id>` 获取最新报告。

始终只在首个归属阶段与步骤采取行动；任何内容、引擎、I/O、取消、并发或权威不可用错误都不能视作通过。若
Idea 已被 `abandon`，需经授权追加 `resume` 事件后再继续。

## 数据结构、各阶段交付物与事件日志

每个 Idea 位于 `.silvermoon/i/<id>/`，包含 `events.jsonl` 与 7
个平级目录。`silvermoon create-idea`
会在每个目录下生成带推荐标题骨架与写作说明的主入口模板（前 5 个规格阶段为
`Spec.md`，其中 `technical-spec` 配套 `Supplemental.md`；后 2
个交付记录阶段为
`Ledger.md`；仅作为主入口提示，非机器强制模板，可按需调整或增设支撑文档）。标识符、事件字段名、目录路径与机器契约保持原样，不翻译。

| 阶段目录         | 名词标题   | 默认接受    | 交付物要写什么／共识重点                                                                                                                                                                                                                                                                 |
| ---------------- | ---------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requirements`   | 需求规格   | `consensus` | 问题背景、目标与预期结果、范围与非目标、验收标准；与用户对齐“做什么、不做什么、怎样算完成”。                                                                                                                                                                                             |
| `research-scope` | 调研范围   | `consensus` | **只列待调研的关键问题表格**（含「用户关注」勾选列与调研问题，不写技术风险、不确定点或结论）；请用户确认哪些是用户关注的，并补充其他关注的问题。                                                                                                                                         |
| `technical-spec` | 技术规格   | `consensus` | 针对 `research-scope` 记录的问题给出调研结果，**拆成两篇文档**：核心设计 `Spec.md`（用户关注的问题）与补充设计 `Supplemental.md`（Agent 认为有必要调研但不在用户关注范围内的其他问题）。                                                                                                 |
| `test-scope`     | 测试范围   | `consensus` | 以「实现测试（自动化）」与「部署测试（端到端／手工）」为顶层主标题，其下用类似 BDD（`describe` / `test`）的树形结构逐层分组，叶子节点列出测试用例（**只列用例名称和简短描述，不列具体内容**；细节留到 `test-spec`），对齐“测什么”。                                                      |
| `test-spec`      | 测试规格   | `delegated` | `Spec.md` 作为测试用例索引，**每个测试用例单独一个文件**（如 `cases/<case-id>.md`），在各自文件内写明前置条件、操作步骤与预期结果；默认由 Agent 真实评审后接受。                                                                                                                         |
| `implementation` | 实现交付物 | `delegated` | 记录在 `Ledger.md`（台账而非 Spec）：做了哪些实现改动、增删改的测试用例清单及对应 commit、验了哪些本地测试或 CI 真实通过事实。                                                                                                                                                           |
| `deployment`     | 部署交付物 | `consensus` | 记录在 `Ledger.md`（台账而非 Spec）：部署了哪些版本与环境、Agent 自测验了哪些实际部署结果及验收证据。默认 `consensus`（由用户亲手操作验证并明确接受），支持按项目或单 Idea 覆盖为 `delegated`（经用户显式授权后，Agent 真实验证部署结果并保留证据后可以 `authority: "delegate"` 接受）。 |

CLI **不提供**写入事件的子命令，Agent 须直接以只追加（append-only）方式编辑
`events.jsonl`：

- 首行且唯一一条事件为 `created`（由 `silvermoon create-idea`
  生成，勿手写覆盖），声明不可变的 `idea`、`at`、`eventSchemaCid` 以及可选的
  `language`。
- 后续事件必须以完整 **canonical JCS UTF-8 JSON**（**严格 UTF-16
  字典序、冒号/逗号后无多余空格、单行、单个 LF `\n` 结尾、无
  BOM**）直接追加在原文件末尾，完整保留原有 UTF-8 字节前缀。
- `at` 必须为严格毫秒级 UTC ISO-8601 字符串（`YYYY-MM-DDTHH:mm:ss.sssZ`，与
  `new Date().toISOString()` 一致；不可省略毫秒或使用非 `Z` 时区偏移）。
- 严禁改写、删除、重排或截断历史事件；所有事件均
  `additionalProperties: false`（不包含 `id` 或 `version` 字段）。当前 v2
  Schema 允许 9 种类型：`created`、`submit`、`accept`、`setAlias`、
  `setLanguage`、`abandon`、`resume`、`setCheckpointAcceptance`、
  `upgradeEventSchema`（冻结的旧版 v1 Schema 仅允许前 7 种，不含后 2 种）。
- **旧 v1 Idea 显式升级协议（D1）**：若既有 Idea 首行 `created.eventSchemaCid`
  为旧版 v1
  CID（`bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`），
  在保持只读或仅追加 v1 事件时无需升级；如需为其启用 `setCheckpointAcceptance`，
  必须在**非废弃态**经用户明确授权后，先向 `events.jsonl` 末尾显式追加一条单向
  `v1 -> v2` 的 `upgradeEventSchema` 事件，再追加策略事件。绝不改写首行
  `created.eventSchemaCid`
  或任何既有历史字节，也不允许降级、重复升级或跳过升级。
  若旧版 `silvermoon` CLI 因尚未内置 v2 Schema 而对新 Idea 或升级后的 Idea 报
  `schema-trust`／未知 `eventSchemaCid` 失败，应提示用户升级 `silvermoon` CLI
  至支持 v2 Schema 的版本，绝不尝试改写或降级事件日志。
- 追加前须核对当前前缀与 `primary` 状态，遇并发冲突按正常 Git
  流程整合；单日志受 1 MiB / 4096 行上限约束；写入后须运行
  `silvermoon check-changes --worktree` / `--staged` 验证格式与前缀合法性。

8 种可追加事件的 canonical JCS 单行示例（严格键序、可直接按同格式构造）：

```jsonl
{"at":"2026-12-03T10:30:00.000Z","object":"requirements","revision":"<40-or-64-hex-tree-id>","type":"submit","upstream":null}
{"at":"2026-12-03T10:35:00.000Z","authority":"user","object":"requirements","revision":"<40-or-64-hex-tree-id>","type":"accept","upstream":null}
{"at":"2026-12-03T10:40:00.000Z","object":"research-scope","revision":"<40-or-64-hex-tree-id>","type":"submit","upstream":"<requirements-tree-id>"}
{"alias":"my-idea","at":"2026-12-03T10:41:00.000Z","type":"setAlias"}
{"at":"2026-12-03T10:42:00.000Z","language":"zh-CN","type":"setLanguage"}
{"at":"2026-12-03T10:43:00.000Z","reason":"Superseded by new plan","type":"abandon"}
{"at":"2026-12-03T10:44:00.000Z","type":"resume"}
{"at":"2026-12-03T10:45:00.000Z","eventSchemaCid":"bafkreigevpzjuqsea7flnod4thcpkazyq26uzjurq6dxpj6jsotxpgw46e","fromEventSchemaCid":"bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4","type":"upgradeEventSchema"}
{"at":"2026-12-03T10:46:00.000Z","mode":"delegated","object":"technical-spec","type":"setCheckpointAcceptance"}
{"at":"2026-12-03T10:47:00.000Z","mode":null,"object":"technical-spec","type":"setCheckpointAcceptance"}
```

- `setAlias.alias` 须匹配 `^[a-z][a-z0-9-]{0,63}$`，或填 `null` 清除别名。
- `setLanguage.language` 须为非空 BCP-47 标签，或填 `null` 清除覆盖。
- `abandon.reason` 须为非空字符串。
- `setCheckpointAcceptance` 必填 `at`、`mode`（`"consensus"`、`"delegated"`
  或 `null` 清除覆盖）、`object`（7 个合法阶段 ID 之一）、`type`。
- `upgradeEventSchema` 必填 `at`、`eventSchemaCid`（目标受信任 CID）、
  `fromEventSchemaCid`（当前活跃 Schema CID）、`type`；仅允许合法单向升级
  （`v1 -> v2`），废弃态下禁止追加。

## 真实 Git Tree 元组与接受策略

- `submit` 字段为 `at`、`object`、`revision`、`type: "submit"`、`upstream`。
- `accept` 必须携带与目标 `submit` 相同的 `object`、`revision`、`upstream`
  元组，并附带 `authority`（`user` 或 `delegate`）。
- `revision` 必须是当前归属目录的完整真实 Git tree ID；`upstream`
  必须是直接前置目录的完整真实 Git tree ID（`requirements` 阶段为 `null`）。从
  Check 报告中读取完整 ID，绝不编造复合哈希、递归依赖树、用 commit 冒充
  tree、缩写 ID 或虚拟 Git 引用。
- 相同元组重复提交是幂等的，不会重置匹配的接受记录；目录内容变化、直接前置变化或上游失效时，旧接受自然失效，不会在新上下文中被复用（放宽策略不能恢复已失效的元组）。
- **三级优先级与项目配置快照基线**：每个阶段的生效接受模式按
  **Idea 级覆盖（`setCheckpointAcceptance`） > 项目配置基线（`.silvermoon/config.yaml`
  的 `checkpointAcceptance`） > 内置默认**
  求值。项目配置 `checkpointAcceptance` 仅接受 7 个阶段 ID，取值为
  `consensus` 或 `delegated`（**项目配置不支持 `null`**）；默认 `test-spec`
  与 `implementation` 为 `delegated`，其余 5 个阶段（含 `deployment`）为
  `consensus`。单 Idea 中 `mode: null` 清除该阶段覆盖并回退继承项目配置或默认。
- **D2 逐事件时序归约（不追溯）**：`consensus` 仅认可 `authority: "user"`；
  `delegated` 认可 `user` 或 `delegate`。状态机严格按 `events.jsonl` 追加行序
  逐事件求值，每条 `accept` 在其发生位置按当时生效策略固化授权资格且**不追溯**：
  - **先放宽后收紧（场景 A）**：旧的合法 `delegate` 接受仍保持有效，收紧仅约束
    后续新提交／新接受；
  - **先拒绝后放宽（场景 B）**：在 `consensus` 下权限不足的旧 `delegate` 接受
    **不会**因后续放宽而自动复活，必须在真实评审后追加一条新的 `accept`；
  - **项目配置快照基线交互**：若某条历史 `accept` 发生时不存在 Idea 级覆盖而依赖
    项目配置基线，则随当前检查快照中的 `.silvermoon/config.yaml` 重新求值；若该
    `accept` 发生位置存在显式 Idea 覆盖，则不受后续项目配置变化影响。
- **策略调整授权纪律**：
  - **逐项显式授权**：追加任何 `setCheckpointAcceptance`（放宽、收紧或 `null`
    清除覆盖）或 `upgradeEventSchema`
    之前，必须取得用户对**目标 Idea、目标阶段、
    目标值**的明确授权。
  - **清除覆盖前置预览**：提议 `mode: null` 之前，Agent 必须先向用户展示清除后按
    当前所检查快照继承的实际生效结果（例如“清除后将继承项目配置／内置默认成为
    `delegated`”），绝不能把 `null` 描述为必然收紧。
  - **严格防越权**：绝不从一般工作授权、沉默、已有委托接受或卡在等待审批的状态推断
    策略调整授权；严禁为解除阻塞自行将阶段改为 `delegated`、改写历史 `authority`
    或伪造用户信号。

## 真实测试与部署的责任边界

**Check 只验证事件状态、当前目录 revision 与直接 upstream、接受策略、历史与协议规范、标准化及同步状态。Check 不判断测试、CI、报告真实性、用例完整性、受测代码、自然语言授权真实性或声明的提交／路径绑定；新事件不构成身份认证或密码学用户证明。**
绝不能将机器检查通过等同于语义批准。

- **需求、调研、技术与测试范围（`requirements`、`research-scope`、`technical-spec`、`test-scope`）**：整理材料、提交准确元组、向用户展示当前内容；在
  `consensus` 策略下获得用户明确接受，若经用户显式授权覆盖为 `delegated`
  则须完成真实评审后记录 `delegate` 接受。
- **测试规格（`test-spec`）**：默认 `delegated`
  允许 Agent 在真实评审后完成接受，但仍须依次记录 `submit` 与
  `accept`；若项目配置或 Idea 覆盖为 `consensus`，仍须由用户接受。
- **实现交付物（`implementation`）**：在本目录的支撑文档中明确记录新增、删除或修改了哪些测试用例以及提交到了哪个 commit（不要把这些说明塞进事件体）。在记录
  `delegated`
  接受之前，Agent 必须实际验证包含该 commit 的本地测试或 CI 通过；未运行或失败的测试绝不授权 Agent 声称通过。
- **部署交付物（`deployment`，D3 委托边界）**：在既有运维授权下先由 Agent 自测实际部署结果并准备部署支撑材料（`Ledger.md`）。`deployment`
  默认采用
  `consensus`，提交准确元组后须请用户亲手操作验证真实部署结果并明确接受，再记录
  `accept`（`authority: "user"`）；仅在用户显式授权将该 Idea 的 `deployment`
  调整为 `delegated` 后，Agent 方可在真实验证实际部署结果并保留可核查证据后记录
  `accept`（`authority: "delegate"`），不存在独立的 user-acceptance 阶段。绝不将沉默、一般反馈、演示、未验证部署或 Git 提交推断为接受。
- **独立运维授权边界保持不变**：即使 `deployment` 被授权设为
  `delegated`，也仅授权 Agent 在真实验证部署结果并保留证据后记录
  `accept`（`authority: "delegate"`），**不自动授予**生产环境变更、版本发布、付费操作、破坏性操作、Git 推送／强制操作或工具安装权限；这些操作仍须各自取得独立明确授权。
- **同步与授权边界**：在既有 Git 授权下正常同步已接受的材料与事件，并重新观察同一 Idea。绝不静默执行 reset、clean、force-push 或擅自 stage、commit、push；需要人类或外部决策时应停止等待，不要轮询未变化的 Check 结果。

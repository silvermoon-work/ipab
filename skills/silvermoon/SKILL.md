---
name: silvermoon
description: >-
  在 IPAB 体系下操作 Silvermoon 平级目录与 Check 驱动的提交／接受工作流，涵盖
  Idea 创建、阶段推进、提交前检查与共识／委托接受纪律。
license: MIT
compatibility: >-
  Requires the IPAB CLI connected to a Swarm with the generic Check Runner App.
---

# Silvermoon 工作流

在 IPAB 体系下，Silvermoon 通过标准 Template Bundle 创建 Idea，通过通用 Check
Runner App（例如 `ipab:///apps/check`）执行项目、Idea 与提交前 Check，围绕 7
个平级目录与只追加事件日志推进工作。

## 前置条件

- 本机已通过 `ipab doctor` 检查并接入目标 Swarm。
- 当前 Swarm 或本机可用通用 Check Runner App（如 `ipab:///apps/check`）以及
  `silvermoon-project`、`silvermoon-idea`、`silvermoon-commit` Check 和
  `silvermoon-idea` 模板。

## 创建 Idea

1. 先通过 Check Runner App 运行 `silvermoon-project` Check，确认仓库根目录、
   primary 分支跟踪与同步状态、干净工作区以及 `.silvermoon` 容器布局就绪。
2. 生成新 Idea ID（格式 `YYYYMMDDHHmm` + 4 位小写十六进制字符，例如
   `202612022200abcd`）和当前 UTC ISO-8601 时间戳（例如
   `2026-12-02T22:00:00.000Z`）。
3. 使用 `ipab templates render` 渲染新 Idea 目录（可选传入
   `--param language=<BCP-47>`）：

```sh
ipab templates render <silvermoon-idea-template> <idea-id> .silvermoon/i/<idea-id> \
  --param at=2026-12-02T22:00:00.000Z
```

创建仅生成骨架目录与首条 `created` 事件，不自动暂存、提交或推送。

## 推进与检查

- 通过 Check Runner App 的 `run` 模式，向 STDIN 传入 JSON
  `{"repoRoot":"<仓库根目录>","idea":"<idea-id>"}` 执行 `silvermoon-idea`
  Check：

```sh
echo '{"repoRoot":"/path/to/repo","idea":"202612022200abcd"}' | \
  ipab exec ipab:///apps/check run <silvermoon-idea-check>
```

- 如需阅读完整的 Check Spec 与各阶段规则指引，可使用 `ipab open` 打开对应
  Check：

```sh
ipab open <silvermoon-idea-check>
```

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

- 首行且唯一一条事件为 `created`，声明不可变的 `idea`、`at`、`eventSchemaCid`
  以及可选的 `language`。
- 后续事件必须以完整 canonical JCS UTF-8 JSON（UTF-16 键序、无多余空白、LF
  结尾）直接追加在原文件末尾，完整保留原有 UTF-8 字节前缀。
- 严禁改写、删除、重排或截断历史事件；事件不包含 `id` 或 `version` 字段，仅允许
  7 种类型：`created`、`submit`、`accept`、`setAlias`、`setLanguage`、`abandon`、
  `resume`。
- 追加前须核对当前前缀与 primary 状态，遇并发冲突按正常流程整合；单日志受 1 MiB
  / 4096 行上限约束。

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

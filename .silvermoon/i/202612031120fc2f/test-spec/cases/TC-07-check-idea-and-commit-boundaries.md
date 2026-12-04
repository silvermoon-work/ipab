# TC-07：`check-idea`、`check-commit` 边界与 Bundle 模板一致性

## 范围与代码映射

- **对应 `test-scope/Spec.md`**：
  - `实现测试 > describe: check-idea 与 check-commit > describe: check-idea 处理器检查边界与输出`
  - `实现测试 > describe: check-idea 与 check-commit > describe: check-commit 候选快照与历史校验`
  - `实现测试 > describe: check-idea 与 check-commit > describe: Check Bundle 打包与模板一致校验（bundle.test.ts）`
- **映射代码测试位置**：
  - `silvermoon/check-idea/test/handlers.test.ts`
  - `silvermoon/check-commit/test/handlers.test.ts`
  - `silvermoon/check-idea/test/bundle.test.ts`
  - `silvermoon/check-commit/test/bundle.test.ts`
- **目标执行命令**：
  `pnpm --filter @silvermoon-work/check-idea test` 与
  `pnpm --filter @silvermoon-work/check-commit test`

## 公共夹具与约定

- 临时 Git 仓库包含 `origin` bare 远端与本地工作树，初始化
  `.silvermoon/config.yaml`（`version: 2`）与
  `.silvermoon/i/<id>/`（含 7 阶段目录与 `events.jsonl`）。
- 已知 v1 CID：`bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`；v2
  CID：`eventSchemaCid`。

---

## TC-07.1：`check-idea` 仅检查已提交同步状态

- **前置条件**：
  - 仓库已提交并推送到 `origin`：`requirements` 已提交但仅存在 `consensus`
    下权限不足的 `delegate` 接受（或等待 `user` 接受）。
  - 在**未提交的工作区**同时修改：
    1. `.silvermoon/i/<id>/events.jsonl` 追加
       `setCheckpointAcceptance("requirements", "delegated")` 与新
       `accept("delegate")`；
    2. `.silvermoon/config.yaml` 增加
       `checkpointAcceptance: { requirements: delegated }`。
- **操作步骤**：
  1. 执行 `checkBranch`（或完整 `check-idea` 流程）及直接调用 `checkStage`
     读取已提交 `HEAD` 状态。
- **预期结果**：
  - `checkBranch` 因工作区脏而失败（拒绝在未提交状态下放行）。
  - `checkIdeaFolder` 与 `checkStage` 读取的 `observed.head`
    完全忽略未提交的工作区 `events.jsonl` 与 `.silvermoon/config.yaml`
    修改，`acceptanceModes.requirements` 与 `acceptanceSources.requirements`
    仍反映 `HEAD` 快照。

---

## TC-07.2：`check-idea` 输出结构化策略来源与可读诊断摘要

- **前置条件**：
  - 构造以下已提交且与 `primary` 同步的 Idea 场景：
    - 场景 1：`technical-spec` 等待接受，且存在 Idea 覆盖
      `delegated`（`accept-missing`）。
    - 场景 2：`technical-spec` 处于 D2 场景 B：先 `consensus (default)` 下
      `delegate` 接受，随后改为
      `delegated (idea)`（`accept-insufficient-authority`）。
    - 场景 3：`technical-spec` 目录修改后未重提（`submit-stale` /
      `revision-changed`）。
- **操作步骤**：
  1. 分别运行 `checkIdeaFolder` 与对应阶段的 `checkStage`。
- **预期结果**：
  - `checkIdeaFolder` 输出的 `IdeaBrief` 包含完整
    `acceptanceModes`、`acceptanceSources`、`diagnostic`、`idea`、`eventDigest`、`primary`、`subject`。
  - `checkStage` 返回 `pass: false`，`problems[0].context` 包含 `...brief`
    以及可读字符串 `message`：
    - 场景 1 包含阶段名、`delegated` 与 `source: idea`。
    - 场景 2 同时说明旧 `delegate` 接受在 `consensus (source: default)`
      下评估且不能追溯复活，以及当前模式为 `delegated (source: idea)`
      需评审后补新接受。
    - 场景 3 标明 `revision-changed` 并提示重新提交。

---

## TC-07.3：`check-idea` 旧 v1 Idea 回归与已升级 v1 推进

- **前置条件**：
  - 夹具 A（未升级旧 v1）：首行 `legacyEventSchemaCid`，全流程无
    `upgradeEventSchema` 与 `setCheckpointAcceptance`，按既有规则提交并由 `user`
    接受 `requirements`。
  - 夹具 B（已升级旧 v1）：在夹具 A 基础上纯追加 `upgradeEventSchema(v1 -> v2)`
    与 `setCheckpointAcceptance("research-scope", "delegated")`，再提交并以
    `authority: "delegate"` 接受 `research-scope`，提交并推送至 `origin`。
- **操作步骤**：
  1. 分别对夹具 A、B 运行 `checkIdeaFolder` 与对应 `checkStage`。
- **预期结果**：
  - 夹具 A 原有阶段全部通过，无回归。
  - 夹具 B `checkIdeaFolder`
    通过（`bootstrap.eventSchemaCid === legacyEventSchemaCid`、`activeEventSchemaCid === eventSchemaCid`），且
    `research-scope` 阶段凭 `delegate` 接受通过。

---

## TC-07.4：`check-idea` `deployment` 委托接受与收紧阻断

- **前置条件**：
  - 前 6 阶段均已通过并同步至 `origin`。
  - 夹具 A：追加 `setCheckpointAcceptance("deployment", "delegated")` →
    `submit("deployment", ...)` →
    `accept("deployment", ..., "delegate")`，提交并推送。
  - 夹具 B：未放宽（默认 `consensus`）或先放宽后收紧为 `consensus`
    再提交，仅追加 `accept("deployment", ..., "delegate")`，提交并推送。
- **操作步骤**：
  1. 对夹具 A、B 依次运行 `checkStage("deployment")`。
- **预期结果**：
  - 夹具 A：`checkStage("deployment")` 返回
    `pass: true`，`state.level === "completed"`。
  - 夹具 B：`checkStage("deployment")` 返回 `pass: false`，问题码
    `deployment-acceptance-valid`，`diagnostic.kind === "accept-insufficient-authority"`。

---

## TC-07.5：`check-idea` 异常与历史违规错误码映射

- **前置条件**：
  - 构造 5 组异常仓库提交并推送（或对比较旧 `primary`）：
    1. 未知 `eventSchemaCid`（`schema-trust`）
    2. 未升级 v1 追加 `setCheckpointAcceptance`（`events`）
    3. 相对 `primary` 篡改 `created.eventSchemaCid`（`identity`）
    4. 相对 `primary` 改写/截断 `events.jsonl` 前缀（`history`）
    5. `.silvermoon/config.yaml` 中 `checkpointAcceptance` 含 `null`（`config`）
- **操作步骤**：
  1. 分别运行 `checkSilvermoonFolder`（针对 5）与
     `checkIdeaFolder`（针对 1–4）。
- **预期结果**：
  - 1 与 2 映射为 `idea-folder-data-valid`。
  - 3 映射为 `idea-folder-identity-immutable`。
  - 4 映射为 `idea-folder-event-history-append-only`。
  - 5 映射为 `silvermoon-folder-config-valid`。

---

## TC-07.6：`check-commit` 校验 `worktree`、`staged` 与 commit 候选策略变更

- **前置条件**：
  - 合法仓库已有初始提交（含 v1 Idea 与 v2 Idea）。
  - 分别在三类目标模式下引入合法变更：
    - `worktree`：v2 Idea 追加 `setCheckpointAcceptance`，v1 Idea 追加
      `upgradeEventSchema` + `setCheckpointAcceptance`。
    - `staged`：索引中暂存合法的
      `setCheckpointAcceptance`，但**工作区**同一文件被故意写入非法 JSON 行（验证
      `staged` 仅读索引）。
    - `commit`：提交合法策略与升级变更后检查指定 commit SHA。
- **操作步骤**：
  1. 分别以 `worktree`、`staged` 与 commit 目标运行 `checkCommitSnapshot` 与
     `checkCommitHistory`。
- **预期结果**：
  - 三类模式下均返回 `pass: true`。
  - `staged` 模式忽略工作区未暂存的破坏内容，仅校验 Git 索引快照。

---

## TC-07.7：`check-commit` 拒绝非法候选策略与历史破坏

- **前置条件**：
  - 在 `worktree` 候选快照中分别构造 5 类违规：
    1. 未升级 v1 Idea 直接追加 `setCheckpointAcceptance`。
    2. 首行或 `upgradeEventSchema` 携带未知 `eventSchemaCid`。
    3. 篡改既有 Idea 的 `created.eventSchemaCid`。
    4. 改写或截断既有 `events.jsonl` 字节前缀。
    5. `.silvermoon/config.yaml` 的 `checkpointAcceptance` 写入 `null`
       或未知阶段。
- **操作步骤**：
  1. 分别运行 `checkCommitSnapshot` 与 `checkCommitHistory`。
- **预期结果**：
  - 1、2、5 均在 `commit-snapshot` 失败，问题码 `commit-snapshot-valid`。
  - 3 在 `commit-history` 失败，问题码
    `commit-history-idea-identity-immutable`。
  - 4 在 `commit-history` 失败，问题码
    `commit-history-event-history-append-only`。

---

## TC-07.8：确认 `check-commit` 通过不等同阶段接受

- **前置条件**：
  - 候选快照中对 `requirements` 仅追加
    `setCheckpointAcceptance("requirements", "delegated")`，或追加 `submit` 与
    `consensus` 下权限不足的 `accept("delegate")`。
- **操作步骤**：
  1. 运行 `check-commit` 全套 handler（`commit-snapshot` + `commit-history`）。
  2. 提交并推送后，对同一 Idea 运行 `check-idea` 的 `requirements` 阶段检查。
- **预期结果**：
  - `check-commit` 返回
    `pass: true`（仅证明候选快照格式、Schema 信任与 append-only 历史合法）。
  - `check-idea` 返回 `pass: false`（`requirements-submission-current` 或
    `requirements-acceptance-valid`），明确区分提交合法性与阶段接受。

---

## TC-07.9：验证 `check-idea` 与 `check-commit` 打包内置 v1/v2 CID

- **前置条件**：
  - 已构建 `silvermoon/check-idea` 与 `silvermoon/check-commit`（产出
    `dist/bundle.car`）。
- **操作步骤**：
  1. 运行 `silvermoon/check-idea/test/bundle.test.ts` 与
     `silvermoon/check-commit/test/bundle.test.ts`。
- **预期结果**：
  - 两者均断言
    `legacyEventSchemaCid === "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4"`
    且 `eventSchemaCid` 等于 v2 raw CIDv1（非旧 CID）。
  - `check.yaml` handler 绑定与 `dist/bundle.car` 打包完整性校验通过。

---

## TC-07.10：验证 `template-idea` 默认 CID 与 `core` 一致

- **前置条件**：
  - 读取 `silvermoon/template-idea/template.yaml` 与
    `@silvermoon-work/silvermoon-core` 导出的 `eventSchemaCid`。
- **操作步骤**：
  1. 解析 `silvermoon/template-idea/template.yaml` 中的
     `parameters.eventSchemaCid.default`。
  2. 与 `eventSchemaCid` 做严格等值断言。
- **预期结果**：
  - `parameters.eventSchemaCid.default === eventSchemaCid`（v2
    CID），无手工漂移。

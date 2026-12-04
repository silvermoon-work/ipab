# TC-12：真实旧 v1 Idea 兼容回归、显式升级与 CLI 诊断端到端实测

## 范围与代码映射

- **对应 `test-scope/Spec.md`**：
  - `部署测试 > describe: 独立临时 Git 仓库与独立 --state-dir 端到端实测 > describe: 真实旧 v1 Idea 兼容回归与显式升级实测`
  - `部署测试 > describe: 独立临时 Git 仓库与独立 --state-dir 端到端实测 > describe: 真实 CLI 终端与 --json 可观察诊断实测`
- **验证形态**：部署阶段使用真实构建产物
  `node silvermoon\cli\dist\main.js`，在独立临时 Git 仓库（含 bare
  `origin`）与独立 `--state-dir` 下实测，测毕清理临时目录。

---

## TC-12.1：旧 v1 Idea 兼容回归与未升级拦截

- **前置条件**：
  - 在独立临时 Git 仓库中手工构造真实旧 v1 Idea（首行 `created.eventSchemaCid`
    为冻结的
    `bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`），提交并推送至
    `origin`。
- **操作步骤**：
  1. **兼容回归**：仅追加 v1 事件（`submit("requirements")` 与
     `accept("requirements", authority: "user")`），运行
     `silvermoon check-changes --worktree --json`，提交推送后运行
     `silvermoon check-idea <v1-id> --json`。
  2. **未升级拦截**：在工作区直接向该旧 v1 Idea 的 `events.jsonl` 追加一条
     `setCheckpointAcceptance("research-scope", "delegated")`（不追加
     `upgradeEventSchema`），运行 `silvermoon check-changes --worktree --json`。
  3. 恢复工作区该未升级测试行。
- **预期结果**：
  - 步骤 1：`check-changes` 通过，`check-idea` 正常通过 `requirements`
    阶段，无任何兼容性回归。
  - 步骤 2：`check-changes --worktree` 返回非零退出码并在 `commit-snapshot` 报
    `commit-snapshot-valid` 失败，明确拒绝未升级 v1 日志写入新策略事件。

---

## TC-12.2：旧 v1 Idea 显式 `upgradeEventSchema` 后启用策略覆盖

- **前置条件**：
  - 承接 TC-12.1 步骤 1 的真实旧 v1 Idea，记录升级前 `events.jsonl`
    的原始字节内容 `prevBytes`。
- **操作步骤**：
  1. 纯追加合法 canonical JCS 的
     `upgradeEventSchema`（`fromEventSchemaCid: V1_CID` →
     `eventSchemaCid: V2_CID`）与
     `setCheckpointAcceptance("research-scope", "delegated")`。
  2. 编写 `research-scope/Spec.md`，追加 `submit("research-scope")` 与
     `accept("research-scope", authority: "delegate")`。
  3. 运行 `silvermoon check-changes --worktree --json`。
  4. 提交并推送至 `origin`，运行 `silvermoon check-idea <v1-id> --json`。
  5. 核对升级后 `events.jsonl` 的字节前缀与 `bootstrap.eventSchemaCid`。
- **预期结果**：
  - `check-changes --worktree` 与 `check-idea <v1-id>` 均通过，`research-scope`
    凭 `delegate` 接受推进至 `technical-spec`。
  - 升级后 `events.jsonl` 精确以 `prevBytes`
    为 UTF-8 字节前缀，`created.eventSchemaCid` 保持 `V1_CID`
    不变，`activeEventSchemaCid` 为 `V2_CID`。

---

## TC-12.3：核验失败与阻塞场景的真实终端摘要与 `--json` 诊断

- **前置条件**：
  - 在独立临时 Git 仓库中依次制造 4 类典型阻塞场景：
    1. **未提交（`submit-missing`）**：新建阶段目录未追加 `submit`。
    2. **提交过期（`submit-stale` /
       `revision-changed`）**：修改已提交阶段目录内容并提交推送但未重新
       `submit`。
    3. **权限不足 / D2 场景 B（`accept-insufficient-authority`）**：先
       `consensus (default)` 下记录 `delegate` 接受，随后追加
       `setCheckpointAcceptance(stage, "delegated")` 并提交推送。
    4. **未同步（`synchronization-pending`）**：本地已提交获准 `accept`
       但未推送到 `origin`（或 `origin` 落后）。
- **操作步骤**：
  1. 对每个场景分别执行：
     - 默认终端模式：`silvermoon check-idea <id>`
     - JSON 模式：`silvermoon check-idea <id> --json`
     - 产物检视：`silvermoon inspect <outputCid> result.json`
- **预期结果**：
  - **默认终端模式**：
    - 人类可读摘要优先显示 `problem.context.message`，不倾倒整段原始 JSON；
    - 问题行下方输出紧凑 `Policy: <stage> = <mode> (source: <source>)` 行；
    - 输出有效的 `Output CID` 与 `Inspect details:` 指引。
  - **JSON 模式与 `result.json`**：
    - 完整包含 `acceptanceModes`、`acceptanceSources`、`diagnostic`（4 类场景的
      `kind`、`reason`、`currentMode`、`currentSource`、`latestRejectedAccept`
      均精确匹配）。

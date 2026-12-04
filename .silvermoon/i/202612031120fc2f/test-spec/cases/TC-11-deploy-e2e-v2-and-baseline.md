# TC-11：独立临时 Git 仓库冷启动注入、v2 全流程与项目快照基线端到端实测

## 范围与代码映射

- **对应 `test-scope/Spec.md`**：
  - `部署测试 > describe: 独立临时 Git 仓库与独立 --state-dir 端到端实测 > describe: 冷启动 ensureBuiltins 与离线 Schema 解引用`
  - `部署测试 > describe: 独立临时 Git 仓库与独立 --state-dir 端到端实测 > describe: 真实 v2 Idea 全流程与 D2 / D3 策略演练`
- **验证形态**：部署阶段使用真实构建产物
  `node silvermoon\cli\dist\main.js`（或隔离安装的
  `silvermoon`），在**独立临时 Git 仓库（含 bare `origin`）+ 独立
  `--state-dir`** 下端到端实测，测毕清理临时目录。

---

## TC-11.1：冷启动直接执行 `silvermoon inspect <v1/v2-eventSchemaCid>`

- **前置条件**：
  - 创建全新空目录 `<cold-state-dir>`，未执行过任何 `silvermoon` 或 `ipab`
    命令。
- **具体输入数据／夹具**：
  - `V1_CID = "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4"`
  - `V2_CID` = `silvermoon/cli/dist/builtins/manifest.json` 中的 `v2` CID。
- **操作步骤**：
  1. 执行 `silvermoon --state-dir <cold-state-dir> inspect <V1_CID>`。
  2. 执行 `silvermoon --state-dir <cold-state-dir> inspect <V2_CID>`。
  3. 核对两次标准输出与
     `dist/builtins/schema.events.v1.json`、`schema.events.v2.json`。
- **预期结果**：
  - 两次命令退出码均为 `0`，无需先运行 `create-idea` 或
    `check-*`，离线输出与内置 v1/v2 Schema 字节完全一致。

---

## TC-11.2：冷启动自动注入内置 Schema 与 Check Bundles

- **前置条件**：
  - 全新空 `<fresh-state-dir>` 与初始化好的独立临时 Git 仓库（已配置
    `.silvermoon/config.yaml` 与 `origin`）。
- **操作步骤**：
  1. 首次执行
     `silvermoon --state-dir <fresh-state-dir> create-idea --alias e2e-v2-idea`。
  2. 执行
     `silvermoon --state-dir <fresh-state-dir> check-changes --worktree --json`。
  3. 检查 `<fresh-state-dir>` 中的 `silvermoon-injected.json`、本机 IPAB
     Store 以及本地 Swarm 路径
     `.silvermoon/schemas/events/v1`、`.silvermoon/schemas/events/v2`、`.silvermoon/schemas/events/current`
     与内置 Check Bundles。
- **预期结果**：
  - `create-idea` 与 `check-changes` 均成功退出（`0`）。
  - 本机 Store 包含 v1/v2 raw
    block 及防 GC 保留记录，本地 Swarm 三条 Schema 路径与全部内置 Check
    Bundles 均已就绪。

---

## TC-11.3：新建 v2 Idea 并演练动态策略调整（D2 场景 A/B、`null` 清除与 D3 `deployment` 委托）

- **前置条件**：
  - 基于 TC-11.2 创建的真实 v2 Idea（确认首行
    `created.eventSchemaCid === V2_CID`），初始状态已提交并推送至 `origin`。
- **操作步骤**：
  1. **D2 场景 B 演练（`requirements`）**：
     - 编写 `requirements/Spec.md` → 追加 `submit("requirements")` → 追加
       `accept("requirements", authority: "delegate")` → 提交推送 → 运行
       `check-idea`（预期停在 `requirements-acceptance-valid`）。
     - 追加 `setCheckpointAcceptance("requirements", "delegated")`
       → 提交推送 → 运行 `check-idea`（预期仍停在
       `requirements-acceptance-valid`，旧 `delegate` 接受未复活）。
     - 追加新的 `accept("requirements", authority: "delegate")`
       → 提交推送 → 运行 `check-idea`（预期通过 `requirements`）。
  2. **D2 场景 A 演练（`research-scope`）**：
     - 追加 `setCheckpointAcceptance("research-scope", "delegated")` → `submit`
       → `accept(authority: "delegate")` → 再追加
       `setCheckpointAcceptance("research-scope", "consensus")`
       → 提交推送 → 运行 `check-idea`（预期保留旧接受并推进至
       `technical-spec`，同时当前 `research-scope` 策略显示
       `consensus (source: idea)`）。
  3. **`null` 清除覆盖演练（`technical-spec`）**：
     - 追加 `setCheckpointAcceptance("technical-spec", "delegated")` → 再追加
       `setCheckpointAcceptance("technical-spec", null)` → `submit` → 追加
       `accept(authority: "delegate")` → 提交推送 → 运行
       `check-idea`（预期因清除后回退默认 `consensus` 而拒绝 `delegate`）。
     - 追加 `accept(authority: "user")` → 提交推送 → 运行
       `check-idea`（预期通过）。
  4. **D3 `deployment` 委托推进至 `completed`**：
     - 依次推进 `test-scope`（`user` 或放宽后 `delegate`）、`test-spec`（默认
       `delegated`）、`implementation`（默认 `delegated`）。
     - 对 `deployment` 追加 `setCheckpointAcceptance("deployment", "delegated")`
       → 编写 `deployment/Spec.md` → `submit("deployment")` →
       `accept("deployment", authority: "delegate")` → 运行
       `check-changes --worktree` → 提交并推送 → 运行 `check-idea <id>`。
- **预期结果**：
  - 每次 `check-changes --worktree` 均通过。
  - D2 场景 A、场景 B、`null` 清除与补签行为均与理论状态机完全一致。
  - 最终 `check-idea <id>` 返回 `pass: true`，`level === "completed"`。

---

## TC-11.4：项目配置快照基线端到端联动

- **前置条件**：
  - 独立临时 Git 仓库中 `.silvermoon/config.yaml` 初始配置
    `checkpointAcceptance: { requirements: delegated }`。
  - 同仓创建两个 v2 Idea 并提交推送：
    - Idea X（无 Idea 覆盖）：`submit("requirements")` →
      `accept("requirements", authority: "delegate")`（继承项目 `delegated`）。
    - Idea
      Y（有显式 Idea 覆盖）：`setCheckpointAcceptance("requirements", "delegated")`
      → `submit("requirements")` →
      `accept("requirements", authority: "delegate")` →
      `setCheckpointAcceptance("requirements", null)`。
- **操作步骤**：
  1. 在初始项目配置下分别运行 `check-idea <Idea X>` 与 `check-idea <Idea Y>`。
  2. 修改 `.silvermoon/config.yaml` 将 `checkpointAcceptance.requirements` 改为
     `consensus`，提交并推送至 `origin`。
  3. 再次分别运行 `check-idea <Idea X>` 与 `check-idea <Idea Y>`。
- **预期结果**：
  - 步骤 1：Idea X 与 Idea Y 均通过 `requirements`。
  - 步骤 3：
    - Idea X 因无覆盖继承项目基线重评，退回 `requirements-acceptance-valid`
      失败；
    - Idea Y 因历史 `accept` 位置存在显式 Idea `delegated` 覆盖，仍通过
      `requirements`（即使末尾已 `null` 清除覆盖）。

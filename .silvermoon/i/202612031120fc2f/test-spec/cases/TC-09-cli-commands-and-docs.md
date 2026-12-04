# TC-09：CLI 子命令、输出呈现与文档规则一致性

## 范围与代码映射

- **对应 `test-scope/Spec.md`**：
  - `实现测试 > describe: silvermoon CLI、内置资产注入与文档一致性 > describe: CLI 子命令与输出呈现`
  - `实现测试 > describe: silvermoon CLI、内置资产注入与文档一致性 > describe: 文档与规则一致性`
- **映射代码测试位置**：`silvermoon/cli/test/cli.test.ts`（`describe("CLI commands, inspect, report & docs consistency")`）
- **目标执行命令**：`pnpm --filter silvermoon test`

---

## TC-09.1：`silvermoon create-idea` 生成 v2 首行

- **前置条件**：
  - 独立临时 Git 仓库（含 `.silvermoon/config.yaml`）与独立 `--state-dir`。
- **具体输入数据／夹具**：
  - 命令参数：`create-idea --alias demo-policy-idea`（使用已构建
    `dist/builtins/template.idea.car`）。
- **操作步骤**：
  1. 执行 `silvermoon create-idea`。
  2. 读取新生成的 `.silvermoon/i/<id>/events.jsonl` 第 0 行。
  3. 调用 `parseFlatEvents` 校验该文件。
- **预期结果**：
  - 第 0 行满足 canonical JCS，`type === "created"`，且
    `eventSchemaCid === eventSchemaCid`（v2 CID，非 `legacyEventSchemaCid`）。
  - `parseFlatEvents` 解析通过，`activeEventSchemaCid === eventSchemaCid`。

---

## TC-09.2：`silvermoon inspect <eventSchemaCid>` 离线冷启动与热启动读取

- **前置条件**：
  - 环境 A（冷启动）：全新空 `--state-dir`，**未运行过**任何
    `check-*`、`create-idea` 或 `ensureBuiltins`。
  - 环境 B（热启动）：已执行过 `ensureBuiltins` 的 `--state-dir`。
- **具体输入数据／夹具**：
  - `V1_CID = "bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4"`
  - `V2_CID = eventSchemaCid`
- **操作步骤**：
  1. 在环境 A 中直接执行 `silvermoon --state-dir <coldDir> inspect <V1_CID>` 与
     `silvermoon --state-dir <coldDir> inspect <V2_CID>`（离线无网络）。
  2. 在环境 B 中同样执行两次 `inspect`。
  3. 将四次输出字节分别与 `core` 导出的 `v1`、`v2` canonical JCS JSON
     Schema 字节比对。
- **预期结果**：
  - 冷启动与热启动下命令退出码均为 `0`。
  - 输出均为完整、无截断的 canonical JSON Schema，且与 `core` 对应版本的 `bytes`
    字节级完全一致。

---

## TC-09.3：`formatProgressiveReport` 可读摘要与策略行输出

- **前置条件**：
  - 构造包含 `check-idea` 失败问题的 `CheckResult` 夹具：
    - 夹具 A：`technical-spec-acceptance-valid`，`context` 含
      `message`（可读诊断）、`acceptanceModes`、`acceptanceSources`（`technical-spec: "idea"`）与
      `diagnostic.kind = "accept-insufficient-authority"`。
    - 夹具 B：不含 `message` 的旧格式 `context`（验证向后兼容回退
      `JSON.stringify`）。
- **操作步骤**：
  1. 调用 `formatProgressiveReport(result, outputCid)`。
- **预期结果**：
  - 夹具 A：终端输出优先显示
    `problem.context.message`（而非倾倒整段 JSON 对象），在问题行下方输出紧凑策略行
    `  Policy: technical-spec = delegated (source: idea)`，并保留 `Output CID`
    与 `Inspect details:` 提示。
  - 夹具 B：安全回退显示 `JSON.stringify(context)`，不抛异常。

---

## TC-09.4：`--json` 完整诊断输出

- **前置条件**：
  - 在包含 D2 场景 B 阻塞 Idea 的临时仓库上执行 `check-idea <id> --json`。
- **操作步骤**：
  1. 解析 stdout JSON 输出，并定位对应的 `problems[0].context`（以及产物
     `result.json`）。
- **预期结果**：
  - JSON 解析成功，完整保留结构化字段：
    - `acceptanceModes`（7 阶段）
    - `acceptanceSources`（7 阶段，值域 `idea` / `project` / `default`）
    - `diagnostic`（含
      `kind: "accept-insufficient-authority"`、`currentMode`、`currentSource`、`latestRejectedAccept`）
    - `submitted`、`accepted`、`revisions`、`message`。

---

## TC-09.5：核验 Skill、Check 指引与 README 规则一致性

- **前置条件**：
  - 读取以下 14 个文档／声明文件：
    - `silvermoon/skill/SKILL.md`
    - `silvermoon/check-idea/check.yaml`
    - `silvermoon/check-commit/check.yaml`
    - `silvermoon/check-idea/instructions/idea-folder.md`
    - `silvermoon/check-idea/instructions/deployment.md`
    - `silvermoon/check-idea/instructions/requirements.md`
    - `silvermoon/check-idea/instructions/research-scope.md`
    - `silvermoon/check-idea/instructions/technical-spec.md`
    - `silvermoon/check-idea/instructions/test-scope.md`
    - `silvermoon/check-idea/instructions/test-spec.md`
    - `silvermoon/check-idea/instructions/implementation.md`
    - `silvermoon/check-idea/instructions/silvermoon-folder.md`
    - `silvermoon/check-project/instructions/silvermoon-folder.md`
    - `silvermoon/template-idea/README.md`、`silvermoon/cli/README.md`、`silvermoon/cli/README.zh-CN.md`
- **操作步骤**：
  1. 扫描各文件，验证不存在遗留的矛盾旧规则表述（如“收紧策略会自然使旧的
     `delegate` 接受失效”、“`deployment` 强制仅允许 `authority: "user"`
     接受”）。
  2. 核对关键新规则均已准确覆盖：
     - D1 显式 `upgradeEventSchema`
       与旧版 CLI 需用户显式升级提示（不自动安装/改写）。
     - D2 逐事件时序判定不追溯 + 项目配置快照基线（且项目级禁止 `null`）。
     - D3 `deployment` 默认 `consensus`、授权 `delegated`
       后允许真实验证并保留证据后以 `delegate` 接受，独立运维授权边界不变。
     - 逐项显式授权纪律与 `mode: null` 清除覆盖前置影响预览说明。
     - `template-idea/README.md` 默认 CID 等于 `eventSchemaCid`（v2）。
- **预期结果**：
  - 全部文件无旧规则矛盾，所有新增契约、边界与默认 CID 均与 `core`
    实现保持严格一致。

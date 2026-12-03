# Check 框架与 Silvermoon 迁移待讨论问题记录

本文记录 2026-12-02 在统一 Check Bundle 契约、升级 Check Runner
App（`bundles/check-viewer`）并完成 Silvermoon
Check 套件初次迁移与本项目 onboarding 实操后，暴露出的 6 个核心规则与设计问题，以及对应的初步建议方案，供后续逐条拍板与落地。

## 背景与当前进度

- **统一 Check Bundle 契约**：已在 `packages/check-spec` 移除冗余的 `$schema` 与
  `specVersion`（由 `.bundle-type.yaml` 计算出的 Type
  CID 直接标识 Schema 版本），新增顶层可选
  `implementation: { entry: "impl/index.mjs" }` 与 checkpoint 级可选
  `handler: "<exportName>"`。
- **统一 Check Runner App**：`bundles/check-viewer`
  已支持默认 Web 界面（只读查看 Spec + 按 `parameter.schema`
  填表主动试跑）与无界面 `run` 子命令（STDIN / `--input`）。
- **Silvermoon 套件初版**：
  - `bundles/silvermoon-check`（11 个 Checkpoints，输入 `{ repoRoot, idea }`）
  - `bundles/silvermoon-project-check`（4 个 Checkpoints，输入 `{ repoRoot }`）
  - `bundles/silvermoon-commit-check`（2 个 Checkpoints，输入
    `{ repoRoot, snapshot, allowDelete? }`）
  - `templates/silvermoon-idea`（Project Template Bundle，通过
    `ipab templates render` 渲染新 Idea）
  - `skills/silvermoon`（IPAB Agent Skill Bundle）
  - `templates/check`（新版统一 Check Bundle 源码工程模板）

---

## 问题清单与建议方案

### 1. [高危 / 架构断裂] `pre-commit` 规则仍硬编码旧版 `silvermoon` CLI 命令

- **现象**：`bundles/silvermoon-project-check` 的
  `check.yaml`、`instructions/pre-commit.md` 与 `src/handlers.ts`
  均强制字面匹配旧命令：
  ```sh
  silvermoon check-changes --staged --audience agent || exit $?
  ```
- **原因**：迁移到 IPAB Check Runner 后，pre-commit
  hook 协议尚未同步更新。纯新版环境下不存在旧版 `silvermoon` 命令，会导致所有
  `git commit` 失败；即使宿主机残留旧版 `silvermoon`，执行的也是旧逻辑而非新版
  `silvermoon-commit-check`。
- **建议**：
  - 改为通过 `ipab exec` 直接调用 Check Runner + Commit
    Check（或经薄壳转发至同一命令），例如：
    ```sh
    #!/bin/sh
    # BEGIN Silvermoon check-changes
    printf '{"repoRoot":"%s","snapshot":"staged"}\n' "$(git rev-parse --show-toplevel)" | \
      ipab exec ipab:///apps/check run ipab:///checks/silvermoon-commit --fail-on-problems || exit $?
    # END Silvermoon check-changes
    ```
  - 更新 `pre-commit-hook-configured` 规则校验逻辑与文档，允许显式指定 `--swarm`
    或自定义引用，保持 fail-closed 并保留仓库原有 hook 逻辑。

### 2. [高危 / 门禁失效] Check Runner 在 `pass: false` 时仍返回退出码 `0`

- **现象**：`bundles/check-viewer` 的 `run`
  模式在业务检查未通过（`pass: false`）时仍以退出码 `0` 退出。
- **原因**：沿用了旧 `@ipab/check-sdk` 的约定——IPAB 只有在 App 退出码为 `0`
  时才会提交 `output` 目录中的 Result Bundle，因此业务不通过必须返回 `0`
  才能落盘报告。但这导致无法在 `pre-commit` 或 CI 中直接通过 `|| exit $?`
  阻断流程。
- **建议**：
  - 默认保持 `exit 0`（兼容 IPAB 提交 Result Bundle 的正常落盘语义）。
  - 为 `run` 子命令新增 `--fail-on-problems` 参数：在 `pass: false`
    时返回专用非零退出码（例如 `exit 2`），与执行期异常（`exit 1`）明确区分，供
    `pre-commit` hook 与 CI 门禁使用。

### 3. [中 / 信息呈现] CLI `run` 报告缺少 Check 标识与指引上下文

- **现象**：
  - `run` 模式 stdout 目前仅打印裸 Result
    JSON：`{"check":"check","checkpoint":"...","pass":false,"problems":[...]}`。
  - `"check"` 字段为固定字面量 `"check"`，无法区分运行的是 project / commit /
    idea check。
  - 失败时仅给出 `code` 和原始异常 `message`，未附带对应 checkpoint 的
    `title`、命中 `rules` 描述与 `instructions/*.md`
    正文，导致 Agent 拿不到直接可执行的修复指引。
- **建议**：
  - Result Bundle（`result.json`）保持精简（因其已通过 `check/`
    链接完整原始 Check Bundle）。
  - CLI `run`
    模式的 stdout 默认输出面向人/Agent 的可读报告（包含 Check 名称、停在的 checkpoint、命中 rule 描述、对应
    `instructions/*.md` 正文及 `problems` 上下文）。
  - 保留 `--json` 输出纯机器 JSON，并在 JSON 中补充 `checkName`（或
    `checkCid`）以便调用方识别。

### 4. [中高 / 文档与报错缺口] `.silvermoon/config.yaml` 缺少完整示例且报错文案误导

- **现象**：
  - `skills/silvermoon/SKILL.md`、`silvermoon-project-check/check.yaml` 与
    `instructions/branch.md` 均未提供 `.silvermoon/config.yaml`
    的完整示例，首次配置容易漏写 `version: 2`。
  - 缺失目录时直接暴露底层 `ENOENT: lstat '.silvermoon'`；漏写 `version: 2`
    时报错
    `"Expected v2 config with primaryRepository, primaryBranch and optional preferredLanguage only."`，既未明确指明缺失
    `version: 2`，又遗漏了实际支持的 `checkpointAcceptance` 字段。
- **建议**：
  - 在 `skills/silvermoon/SKILL.md` 与 `instructions/branch.md` 中补齐完整
    `.silvermoon/config.yaml` 示例及各字段说明。
  - 修正配置校验错误文案，精确指明缺失或非法的具体字段名（包括 `version: 2`
    与可选 `checkpointAcceptance`）。

### 5. [中 / Onboarding 体验] `silvermoon-project-check` 过早短路导致 onboarding 难以预检

- **现象**：`repository-worktree-clean` 位于第一个 checkpoint，刚创建
  `.silvermoon/config.yaml` 尚未提交时就会立刻短路，无法提前验证后续
  `branch`、`silvermoon-folder` 和 `pre-commit` 的配置是否正确。
- **建议**：
  - 保持 Check 框架“有序执行、首错即停”的核心语义不变，不引入复杂的“忽略错误继续跑”模式。
  - 调整 `silvermoon-project-check` 中只读配置项与洁净/同步检查的相对顺序（将
    `silvermoon-folder`、`pre-commit` 等纯本地配置检查前置，将 `worktree-clean`
    / `primary-synchronized` 后置），并在 `SKILL.md` 写明 onboarding 阶段先用
    `silvermoon-commit-check (worktree)` 校验配置。

### 6. [低 / 维护隐患] 三个 Silvermoon Check Bundle 存在重复实现与旧命令文案残留

- **现象**：
  - `domain.ts`、`repository.ts`、`git-context.ts` 等核心解析与 Git 观察逻辑在
    `silvermoon-check`、`silvermoon-project-check`、`silvermoon-commit-check`
    三个目录下复制了三份，修改一处规则或报错文案需要同步改三处。
  - `check.yaml` 与 `instructions/*.md` 中仍残留
    `silvermoon check-project`、`silvermoon create-idea`、`silvermoon check-changes`
    等旧 CLI 命令名。

---

## 2026-12-03 最终决议与落地状态

六项问题已全部拍板并在本仓库 `silvermoon/`
独立孵化目录下完成落地（待成熟后迁回 Silvermoon 仓库）：

1. **问题 1（pre-commit 与运行时保障）**：`silvermoon`
   CLI（`silvermoon/cli`，裸包名 `silvermoon`）作为自包含壳层直接依赖
   `@ipab/cli` 并内置全部 CAR；`pre-commit` 继续调用
   `silvermoon check-changes --staged || exit $?`；内置资产按需幂等同步到
   `ipab://local/.silvermoon/...`（执行锚定准确内置 CID，写入按归属记录 CAS 更新、不静默覆盖用户修改）。
2. **问题 2（Check Runner 退出码）**：采用方案 B——`bundles/check-viewer`
   严格遵守 IPAB App 契约，业务检查跑完始终 `exit 0` 确保 Result
   Bundle 完整落盘；门禁退出码由 `silvermoon` 壳层读取 `result.json` 的 `pass`
   决定。
3. **问题 3（输出与渐进式暴露）**：在 IPAB Host 下 `bundles/check-viewer`
   不再向 stdout 重复输出裸 JSON，Result Bundle（`result.json` +
   `check/`）作为唯一结构化真相；`silvermoon` 壳层默认渲染紧凑摘要与 `outputCid`
   展开指针，并提供轻量无状态 `silvermoon inspect <cid> [relativePath]`
   按 UnixFS 相对路径按需读取。
4. **问题 4（配置示例与报错）**：在 `@silvermoon-work/silvermoon-core` 中细化
   `projectConfig` 字段级错误文案及 `.silvermoon` 缺失提示，并在
   `instructions/silvermoon-folder.md` 与 `silvermoon/skill/SKILL.md` 补齐
   `.silvermoon/config.yaml` 完整示例。
5. **问题 5（Checkpoint 顺序）**：不放宽最终门禁，调整为本地配置前置、洁净与同步后置（`repository`
   → `silvermoon-folder` → `pre-commit` → `branch`），并同步对齐
   `silvermoon/check-idea` 的前置顺序。
6. **问题 6（共享抽取与仓库布局）**：抽取私有共享包
   `silvermoon/core`（`@silvermoon-work/silvermoon-core`）；将三个 Check
   Bundle（`@silvermoon-work/check.silvermoon-project`、`@silvermoon-work/check.silvermoon-idea`、`@silvermoon-work/check.silvermoon-commit`）、`silvermoon/template-idea`、`silvermoon/skill`
   与 `silvermoon/cli`（`silvermoon`）统一收敛至 `silvermoon/` 目录下并保持
   `private: true`。

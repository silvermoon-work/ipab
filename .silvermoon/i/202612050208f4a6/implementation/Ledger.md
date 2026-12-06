# 实现记录（Ledger）

> 本文件是 `implementation`
> 阶段的主入口台账模板（非机器强制），用于记录“做了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `delegated`：在记录接受前，Agent 必须实际验证包含相关 commit 的本地测试或
> CI 通过；Check 不会校验测试执行结果或提交绑定。

## 当前检查点与提交基线（2026-12-06）

- 本台账记录 Idea `202612050208f4a6` 已提交并推送至 `origin/main` 的最终实现、
  测试映射与可核查验证结果，用于 `implementation` 阶段提交与委托接受。
- 关联实现提交（均位于 `origin/main` 历史中）：
  - `9431982300877774b452723dff11518c8fa3def8`：
    `feat(cli)!: separate FS bindings from Artifact publication`（主实现、测试、
    Silvermoon 迁移、依赖调用方、文档与 Skill）。
  - `3a4961a26587fb642b43e22cf342bad38ffcd47b`：
    `chore: merge origin/main into CLI semantics refinement`（合并上游自签 Pivot
    回执及 Windows daemon 测试修复，保留 CLI 语义整理改动）。
  - `42120ac7a7a3f7844a8b77eecb7e6afb8e7f0291`：
    `test(cli): update release-e2e publish retention assertion and Windows timeouts`
    （修复 `swarm-workflow.test.ts` 中 `publish` 返回 Artifact target CID
    的过期断言，修复 D01 Windows `AppData` 隔离检查，并为 `I13/I14/I15` 与
    `D02` 补充显式 timeout）。
- `events.jsonl` 已有 `requirements` → `test-spec` 五阶段的匹配
  `submit`/`accept`，
  `test-spec` revision 为 `1f900ca4d5acba0423796e658435339715e86091`。
  七个阶段均已通过 Idea 级 `setCheckpointAcceptance` 设为 `delegated`。

## 实现内容（已提交改动）

以下路径均相对仓库根，对应提交 `9431982300877774b452723dff11518c8fa3def8`、
`3a4961a26587fb642b43e22cf342bad38ffcd47b` 与
`42120ac7a7a3f7844a8b77eecb7e6afb8e7f0291`：

| 实际改动路径                                      | 已提交内容                                                                                                                                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/cli.ts`                             | 根 help 以六类对象组织既有 20 个入口，补 daemon；拒绝单域累计重复 `--swarm`，保留 register 多目标与 exec opaque 尾部；`fs set` 增加互斥 source 形式；publish snapshot 提前报迁移错误。                                                 |
| `apps/cli/src/daemon-api.ts`、`daemon-client.ts`  | FS raw/source 与 publish/template/register/skill 请求分支及结果类型；FS／publish 在解析来源前检查无效模式与准确基线；source/version 写入传递取消信号，CLI 去除相关结果强制转换。                                                       |
| `apps/cli/src/publish-source.ts`、`authoring.ts`  | CID、CAR、显式 Bundle 目录、项目源码快照及支持后缀文件的来源准备接入 operation/session；传递取消、检测源码变化、导入失败保留恢复意图；显式非法 Bundle 不降级为项目快照。                                                               |
| `apps/cli/src/swarm.ts`                           | 新增 publication operation 与 `bindPublicationSource`；所有有效 Bundle（含 App／Meta）生成 Artifact，准确旧 target 原样为 previous；准备来源、候选 Artifact 和路径块的临时归属／持久接管；报告恢复意图、已提交后的清理失败与迁移提示。 |
| `apps/cli/src/swarm-fs-core.ts`、`unixfs-tree.ts` | 路径写入支持 operation stage/cancel；local publication 独立保留 previous 闭包；source 依赖与 raw target 的保留策略区分；保护 v7 根 metadata 的首段路径。                                                                               |
| `apps/cli/src/templates.ts`                       | Template 来源准备接入同一 publication operation；Template set 继续版本化。                                                                                                                                                             |
| `silvermoon/cli/src/ipab-bridge.ts`               | 托管资产改用 `fs set --source CAR`；raw stat 基线与已解包内容分离，准确旧 raw／Artifact target 用于 expect；保留用户冲突时只导入固定资产；显式输出目录及所属读取目录清理。                                                             |

直接相关文档与 Skill 已同步提交：
`README.md`、`docs/{agent-project,design-overview,local-swarm,mvp-implementation,onboarding,reference,swarm-meta}.md`、
`skills/ipab/SKILL.md`、`skills/ipab/references/USAGE.md`，
以及 `bundles/{bug-app,office-opener}/README.md` 和受影响测试配方 README。

### 明确的 breaking 行为

- **`publish --snapshot` 移除**：CLI／API 提前拒绝，迁移到
  `fs set PATH --source SOURCE`；FS same-target no-op 不等同于旧 initial-only
  snapshot。
- **App／Meta 的 publish target 改为 Artifact
  CID**，不再返回 direct 内容 target。
  需要 direct 时用 FS；迭代 expect 必须是准确旧 target，不能用解包后的 payload
  CID。
  有效旧 direct Bundle 原样作为 previous 链尾，不额外制造基线版本。
- **单域重复 `--swarm` 是语法错误**，即使重复相同值；
  register set/remove 多目标和 exec App 尾部不改变。
- 旧 direct Meta 消费不能通过新版 Artifact Publish 原地维护；
  文档／错误指引为显式新建 v7 Swarm、审查后转移路径，不自动改写旧协议／数据。
- 当前 payload 普通 pin 与 previous 独立历史归属分离；
  `unpin`／`fs rm` 不隐含释放其他 owners 或执行 GC。

## 测试用例变更与规格映射

提交范围覆盖 `9431982300877774b452723dff11518c8fa3def8` 与
`42120ac7a7a3f7844a8b77eecb7e6afb8e7f0291`；未删除测试文件，旧 snapshot 成功及
App／Meta direct publish 预期已按新契约替换。

| 规格 ID     | 测试文件                                                                       | 对应可核查用例                                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| I01         | `apps/cli/test/management.test.ts`                                             | `I01: discovers all twenty roots once in operational object sections`                                                                             |
| I02         | `apps/cli/test/fs-cli.test.ts`                                                 | `I02: accepts exactly one raw CID or explicit source and preserves overwrite options`                                                             |
| I03         | `apps/cli/test/management.test.ts`                                             | `I03: rejects snapshot at every publish position before execution`                                                                                |
| I04、I06    | `apps/cli/test/management.test.ts`                                             | `I04/I06: rejects repeated single-domain selection but preserves registry batches and opaque App tails`                                           |
| I05         | `apps/cli/test/swarm-workflow.test.ts`                                         | `I05: resolves explicit URI authority before selected Swarm and never falls back from null/unknown selection`                                     |
| I07–I09     | `apps/cli/test/sources-unit.test.ts`                                           | `I07/I08/I09: stages selected sources with their exact identity and rejects malformed explicit Bundles without fallback` 及既有来源检查           |
| I07、I10    | `apps/cli/test/swarm-fs.test.ts`                                               | `I07/I10: provides explicit source dependencies without adding them to history or changing raw target identity`                                   |
| I11         | `apps/cli/test/swarm-fs.test.ts`                                               | `setSwarmFsPath validates local block presence and enforces expect/replace/idempotency matrix`、`removeSwarmFsPath enforces conflict matrix...`   |
| I12         | `apps/cli/test/swarm-fs.test.ts`                                               | `I12: guards current v7 root metadata including nested first segments, without reserving ipab or legacy paths`                                    |
| I13–I15     | `apps/cli/test/commands-on-unixfs.test.ts`、`apps/cli/test/daemon-api.test.ts` | `I13/TC-P2`、`I14/I15/TC-P1`、`I13/I14/I15: versions every Bundle with exact direct or Artifact previous, including repeated payloads`            |
| I16、I17    | `apps/cli/test/swarm-workflow-catalog.test.ts`、`daemon-api.test.ts`           | `keeps legacy direct Meta readable...`、`manages nested templates...`、`shares exact associations...`、`TC-C1..C5`、`D01`                         |
| I18–I23     | `apps/cli/test/daemon-api.test.ts`、`apps/cli/test/swarm-workflow.test.ts`     | `I18`、`I19`、`I20`、`I21`、`I20/I21`、`I22/I23`（均标 `release-e2e`），以及 `publication pin retention` 中修复后的 `publish`/`register` 保留回归 |
| I24         | `silvermoon/cli/test/cli.test.ts`                                              | 两条 `I24` 资产注入／准确基线／用户冲突与竞态回归                                                                                                 |
| D01         | `apps/cli/test/daemon-api.test.ts`                                             | `D01: runs the built CLI through an isolated owned daemon, raw/payload reads and opaque App argv`（`release-e2e`）                                |
| D02         | `silvermoon/cli/test/cli.test.ts`                                              | `D02: injects exact direct assets, preserves old raw baselines and user changes, and runs a real offline Check`（`release-e2e`）                  |
| D03（迁移） | `bundles/variables-worker/test/mvp.test.ts` 及 7 个 `test/*` 包                | 源码、assertions 与受影响 case/README 已迁至 source FS／direct `cid`；实际远端/Docker 夹具验证归属 [部署台账](../deployment/Ledger.md)            |

## 验证记录（实测事实）

### 1. 远端准确 SHA CI 与完整 Release validation（Linux 三 Node 版本）

受测准确 commit：`42120ac7a7a3f7844a8b77eecb7e6afb8e7f0291`（位于
`origin/main`）：

- **Main CI**（GitHub Actions Run `47603785691`，push to `main`）：**全部通过**
  - `Quality default`（ID `145937705278`，6m17s）✓
  - `Node.js 24.11.1`（ID `145937704975`，4m47s）✓
  - `Node.js 22.20.0`（ID `145937705300`，5m33s）✓
  - `CI verification (v2)`（ID `145939359775`，4s）✓
- **Release validation**（GitHub Actions Run `47603804995`，`workflow_dispatch`
  on `main`，`sha=42120ac7a7a3f7844a8b77eecb7e6afb8e7f0291`）：**全部通过**
  - `Exact-SHA validation target`（ID `145937768200`，6s）✓
  - `Full release / default`（ID `145937802816`，11m17s）✓
  - `Full release / Node.js 24.11.1`（ID `145937802794`，12m22s）✓
  - `Full release / Node.js 22.20.0`（ID `145937802828`，11m6s）✓
  - `Release verification (v2)`（ID `145940984203`，2s）✓
  - 上述三个矩阵均完整执行 `pnpm check-release`（包含 `format-check`、`build`、
    `lint-package`、`typecheck`、`lint`、含全部 `release-e2e` 用例与四项 90%
    覆盖率门槛的 `test-coverage`，以及 `test-package-smoke`）。

### 2. 本地 Windows 工作区实测（`42120ac7a7a3f7844a8b77eecb7e6afb8e7f0291`）

- `pnpm check`：退出 0（`format-check`、`build`、`lint-package`、`typecheck`、
  `lint`、`test-ci` 全量通过）。
- `pnpm --dir apps/cli test test/daemon-api.test.ts`：包含 `D01` 及 `I13`–`I23`
  在内的全部用例通过（其中 1 例无关路由测试在首次并行运行时遇 Windows
  `retention.sqlite` 瞬态 `EBUSY`，单独重跑 2.72s 退出 0 通过）。
- `pnpm --dir silvermoon/cli test test/cli.test.ts`：14/14 通过（32.37s，含两条
  `I24` 与 `D02` built Silvermoon smoke）。
- `pnpm exec turbo run build typecheck test-ci` 覆盖 `@ipab/variables-worker`
  及 7 个受影响 `@ipab/test-*` 包：退出 0。
- `silvermoon check-changes --worktree` 与 `--staged`：均通过（`pass: true`）。

### 3. 遗留与后续阶段边界

- D03 远端 Kubo／Linux Docker 真实夹具验证、npm RC 发布及 `tuanzi`
  设备部署测试归属 [部署台账](../deployment/Ledger.md)，不在 `implementation`
  阶段冒充完成。
- 既有 Windows 本机 `swarm-workflow.test.ts` 中 7 条既有 `release-e2e`
  用例的 `afterEach` 清理超时属与本次实现无关的本机 Windows 句柄/PowerShell
  环境现象；Linux Release validation（Run `47603804995`）三 Node 矩阵已完整通过
  全部 `swarm-workflow.test.ts` 用例。

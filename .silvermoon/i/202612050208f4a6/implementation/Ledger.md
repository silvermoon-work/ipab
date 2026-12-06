# 实现记录（Ledger）

> 本文件是 `implementation`
> 阶段的主入口台账模板（非机器强制），用于记录“做了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `delegated`：在记录接受前，Agent 必须实际验证包含相关 commit 的本地测试或
> CI 通过；Check 不会校验测试执行结果或提交绑定。

## 当前检查点与证据边界（2026-12-05）

- 本台账记录**已保存但未提交的实现进度**，不是最终代码评审、测试通过报告或阶段接受。
- 当前 `HEAD` 为
  `56bf63dacd60cae8e8bccf002555e395840f8c69`
  （`docs(silvermoon): accept reviewed CLI semantics test spec`），是设计／测试规格基线，
  **不是实现 commit**。本次读取时本地 `origin/main`
  指向同一 SHA；未联网重新确认远端。
- `events.jsonl` 已有 requirements → test-spec 五阶段的匹配 submit/accept，
  test-spec revision 为 `1f900ca4d5acba0423796e658435339715e86091`。
  当前归属 implementation，尚无 implementation 或 deployment submit/accept。
  已有 Idea 级策略事件将这两个阶段设为 delegated；本次不追加策略或生命周期事件。
- 台账编辑前实际 `git --no-pager diff --stat`：
  **65 files changed, 3869 insertions(+), 1085 deletions(-)**。
  源码、测试、文档改动均在工作区；尚未提交／推送，没有可绑定的实现 SHA。
- 两份 Ledger 已通过正常读取及写入；
  先前笼统的“组织策略阻止访问”报告不是当前观察到的阻塞，也不推断其他路径均可访问。

## 实现内容（实际工作区 diff）

以下以对应路径的 `git diff` 为证据，只盘点已保存改动，不宣称所有设计行为已验证。
路径均相对仓库根。

| 实际改动路径                                      | 已保存内容                                                                                                                                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/src/cli.ts`                             | 根 help 以六类对象组织既有 20 个入口，补 daemon；拒绝单域累计重复 `--swarm`，保留 register 多目标与 exec opaque 尾部；`fs set` 增加互斥 source 形式；publish snapshot 提前报迁移错误。                                                 |
| `apps/cli/src/daemon-api.ts`、`daemon-client.ts`  | FS raw/source 与 publish/template/register/skill 请求分支及结果类型；FS／publish 在解析来源前检查无效模式与准确基线；source/version 写入传递取消信号，CLI 去除相关结果强制转换。                                                       |
| `apps/cli/src/publish-source.ts`、`authoring.ts`  | CID、CAR、显式 Bundle 目录、项目源码快照及支持后缀文件的来源准备接入 operation/session；传递取消、检测源码变化、导入失败保留恢复意图；显式非法 Bundle 不降级为项目快照。                                                               |
| `apps/cli/src/swarm.ts`                           | 新增 publication operation 与 `bindPublicationSource`；所有有效 Bundle（含 App／Meta）生成 Artifact，准确旧 target 原样为 previous；准备来源、候选 Artifact 和路径块的临时归属／持久接管；报告恢复意图、已提交后的清理失败与迁移提示。 |
| `apps/cli/src/swarm-fs-core.ts`、`unixfs-tree.ts` | 路径写入支持 operation stage/cancel；local publication 独立保留 previous 闭包；source 依赖与 raw target 的保留策略区分；保护 v7 根 metadata 的首段路径。                                                                               |
| `apps/cli/src/templates.ts`                       | Template 来源准备接入同一 publication operation；Template set 继续版本化。                                                                                                                                                             |
| `silvermoon/cli/src/ipab-bridge.ts`               | 托管资产改用 `fs set --source CAR`；raw stat 基线与已解包内容分离，准确旧 raw／Artifact target 用于 expect；保留用户冲突时只导入固定资产；显式输出目录及所属读取目录清理。                                                             |

直接相关文档／Skill 已保存同步：
`README.md`、`docs/{agent-project,design-overview,local-swarm,mvp-implementation,onboarding,reference,swarm-meta}.md`、
`skills/ipab/SKILL.md`、`skills/ipab/references/USAGE.md`，
以及 `bundles/{bug-app,office-opener}/README.md` 和受影响测试配方 README。
这些说明本身不构成源码正确性或运行通过的证据。

### 明确的 breaking 行为（粗略提交说明素材）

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

## 测试用例变更记录

下列前缀来自**实际新增／修改的测试名称**，不是逐 ID 的 PASS 结论；
名称组合不证明已完整覆盖同 ID 的规格矩阵。

| 既有测试文件                                                                | 新增／修改的可核查范围                                                                                                                                                       |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/cli/test/management.test.ts`                                          | 新增 I01、I03、I04/I06：对象 help、snapshot 早期拒绝、重复选域与 opaque 尾部。                                                                                               |
| `apps/cli/test/fs-cli.test.ts`                                              | 新增 I02：CID/source 恰一及覆盖选项。                                                                                                                                        |
| `apps/cli/test/sources-unit.test.ts`                                        | 新增 I07/I08/I09 来源身份／stage／非法显式 Bundle 回归，并修改既有来源检查。                                                                                                 |
| `apps/cli/test/swarm-fs.test.ts`                                            | 修改 I12 根 metadata 保护；新增 I07/I10 来源依赖与 raw target 回归。                                                                                                         |
| `apps/cli/test/commands-on-unixfs.test.ts`                                  | TC-P1 改为 I14/I15/TC-P1；TC-P2 改为 I13/TC-P2，调整旧 direct App／Meta 与 snapshot 预期。                                                                                   |
| `apps/cli/test/daemon-api.test.ts`                                          | 新增 I18、I13/I14/I15、I19、I20/I21、I22/I23 及独立 I20、I21 回归；新增 D01 built CLI smoke。涉及真实 HTTP／Store／SQLite／GC 的新例声明 release-e2e；修改既有请求验证矩阵。 |
| `apps/cli/test/swarm-workflow.test.ts`                                      | 新增 I05；修改 direct source-bound payload 保留测试及调用。                                                                                                                  |
| `apps/cli/test/swarm-workflow-{catalog,membership}.test.ts`、`pins.test.ts` | 更新旧 direct／snapshot 断言，旧 Meta 迁移预期改为不把版本发布当作根迁移。                                                                                                   |
| `apps/cli/test/swarm-workflow-{harness,mocks}.ts`                           | 增加 direct source 夹具及 Ownership／hold 支持。                                                                                                                             |
| `silvermoon/cli/test/cli.test.ts`                                           | 修改并新增两个 I24 资产注入／准确基线／用户冲突与竞态回归；新增 D02 built Silvermoon 离线 smoke。                                                                            |

- 依赖调用迁移：`bundles/variables-worker/test/mvp.test.ts` 的五处 snapshot
  调用改为 source FS；七个
  `test/{bundle-app-roundtrip,daemon-sync-assets,member-role-and-exclude,pivot-bridge-overlap,pivot-search-incremental,publish-cas-conflict,swarm-onboarding-publish}`
  的 source、断言和部分 case/README 改为 source FS／direct `cid`，
  断言不再依赖 `contentCid`，CAS 配方改用 FS 冲突诊断。
- 删除／替换：上述旧 snapshot 成功及 App／Meta direct publish 预期被新契约替换；
  本次没有删除测试文件。台账不认定这是完整测试覆盖审查。
- I11／I16／I17 没有在本次读取的新增名称中单列；
  是否由既有／组合用例充分覆盖，须后续按规格逐项绑定证据。
- **对应实现 commit：尚无，全部未提交。** I01–I24 与 D01–D03 的已接受规格文件
  位于 `test-spec/cases/`；规格接受 commit 不冒充测试实现 commit。

## 验证记录（报告与实测分开）

### 实现 Agent 先前报告，当前台账记录尚未复验／完整执行记录待补

- 实现 Agent 先前报告：7 个集成测试、8 个来源测试、2 个 bridge 测试、
  36 个 case assertions 通过；较早 D01/D02 built smoke 通过。
- 当前可读 Idea 文件只有规格／事件／台账，没有本轮完整原始测试运行记录。
  原始完整命令、输出、受测源码快照及构建绑定未提供，
  因此不补造命令、不把 36 assertions 当作 36 个规格用例，
  不将 I01–I24／D01–D03 全部标 PASS。
- **最新源码对应 built
  CLI/Silvermoon、最终根 check、完整 coverage／E2E 尚未验证。**
  较早 smoke 或定向报告不能替代最终准确提交的本地／CI 证据。

### 本次台账盘点实际执行

- 正常读取项目指导、README、CONTRIBUTING、两份 Ledger、事件与测试规格；
  读取主源码、测试名称及依赖调用的有界实际 diff。
- `git --no-pager status --short`、`git --no-pager diff --stat`、
  `git --no-pager log -1 --format='%H %s'` 成功（退出 0），所得基线／统计如上。
- `node --version` 为 `v26.14.0`，根 `.node-version` 为 `26.14.0`，
  根 packageManager 为 `pnpm@11.28.12`；
  已安装 Prettier `3.10.1`、Silvermoon `0.5.0-rc.1`。
  这里只记录工具事实，不新增安装／升级或 Node 官方新鲜度验证主张。
- 本次仅编辑两份 Ledger，不运行根 check。
  直接使用已安装 Prettier，对两份台账执行 `--write` 后 `--check`，
  输出 `All matched files use Prettier code style!`，退出 0；
  对同两文件执行 `git --no-pager diff --check -- <两份 Ledger 路径>`，退出 0。
- Silvermoon 初次专属运行因 HOME 位于 state-dir 内而在就绪前退出 1，
  报专属状态布局不安全，未生成 endpoint；实际扫描没有引用该专属目录的进程。
  随后在**同一任务专属容器**内分离 `state`／`home`／Store，重试成功；
  未使用默认／共享 runtime。
- 补写本段验证记录前的候选工作区执行：

  ```sh
  silvermoon check-changes --worktree --repo . --state-dir ../../../.copilot/session-state/d21ca348-ed7c-496f-9a74-77af69fc5e59/files/silvermoon-cli-idea-progress-state/state --json
  ```

  HOME／USERPROFILE 指向专属容器的 `home`，
  TASK_CONTENT_CONFIG 指向其 `content.json`，Store 也在该容器内。
  结果退出 0，`checkpoint: commit-history`、`pass: true`、`problems: []`；
  Output CID 为 `bafybeiee6fyqftmhsvxneibxim74idcmbfkrw7bdjqlgrmh6rlfujbwpge`。
  这是工作区合法性，不是实现测试或 `check-idea` 阶段接受。

- `/health` Bearer 鉴权实际核对 `api: v1`、PID **42133**、
  `stateDir: /Users/weiwei/.copilot/session-state/d21ca348-ed7c-496f-9a74-77af69fc5e59/files/silvermoon-cli-idea-progress-state/state`。
  只对该实例请求 `/v1/daemon/shutdown`（HTTP 200），确认 PID 已退出、
  无进程引用该专属容器，随后仅删除本次创建的
  `silvermoon-cli-idea-progress-state` 目录并确认不存在。
  未保留该临时 Store／Result Bundle；上述结果以本次实际输出摘录记录。

### 运行状态隔离事件（先前报告，影响尚未确认）

父会话报告：三个 test-spec 提交的 hooks 曾错误使用默认 Silvermoon runtime。
此为隔离边界事件，**不能宣称没有副作用**；
默认／共享状态与进程是否改变仍待有授权的独立调查。
本次不读取、停止或清理该默认 runtime，不做未经授权的“修复”。
若执行台账工作区检查，只能用本任务专属 isolated state-dir，
核对其准确 stateDir/PID，并在结束后停止／清理自己创建的状态。

## 剩余工作与阻塞

1. 后续实施阶段进行最终评审和 I01–I24 逐规格映射，保存真实命令／输出及受测快照；
   复验受影响定向测试，不能只依据测试名或先前 Agent 报告接受。
2. 构建最新 CLI／Silvermoon，复验 D01/D02；执行最终根 `pnpm check`，
   以及适用 `pnpm check-release` 的完整测试、四项 90%
   coverage、包检查和安装 smoke。
   当前尚无覆盖最新实现 commit 的 CI，因为实现还没有提交。
3. D03 的 remote Kubo、Linux Docker、可信 TLS／Variables、准确本次源码 image
   与隔离 fixtures 未准备／未验证；目前 blocked/unverified，未执行真实远端场景。
4. 用户已明确授权各阶段在真实评审／检查通过后正常提交并推送 `origin/main`；
   最终实际评审、验证与证据、准确实现 commit 及 implementation submit/accept
   元组仍待完成；本次只记录进度，不推断强制操作或 npm 发布授权。
5. 新 RC／tuanzi 计划与 SSH 认证阻塞见 [部署台账](../deployment/Ledger.md)；
   本次没有 release、device 修改或部署接受。

# 测试规格：按 Idea 粒度动态调整 Checkpoint 接受策略（consensus / delegated）

本文为 Silvermoon Idea `202612031120fc2f`（alias
`per-idea-checkpoint-acceptance`）的 `test-spec` 阶段测试用例总索引，100% 映射
`test-scope/Spec.md`
中的全部**实现测试**与**部署测试**，并拆分为 12 个聚焦的独立用例文件存放于
`cases/` 目录。

## 通用测试基准与夹具约定

- **冻结 v1 Event Schema
  CID**：`bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`（`legacyEventSchemaCid`，永不重定义）。
- **当前 v2 Event Schema CID**：由 `@silvermoon-work/silvermoon-core` 导出的
  `eventSchemaCid`（`computeRawCidV1(Buffer.from(jcs(eventSchemaV2), "utf8"))`，各用例记为
  `<V2_CID>`）。
- **全部 7 个合法阶段 (`STAGE_IDS`)**：`requirements`、`research-scope`、`technical-spec`、`test-scope`、`test-spec`、`implementation`、`deployment`。
- **内置默认策略**：`test-spec`、`implementation` 为
  `delegated`，其余 5 阶段（含 `deployment`）为 `consensus`。
- **事件编码纪律**：所有合法 JSONL 行严格遵守 RFC 8785 canonical JCS
  UTF-8 编码、单行 LF 结尾、无 BOM，且 `at` 满足严格 UTC 毫秒格式
  `YYYY-MM-DDTHH:mm:ss.sssZ`。
- **隔离原则**：所有 CLI、IPAB
  Store 与端到端部署测试均使用独立临时 Git 仓库与独立 `--state-dir` /
  `TASK_CONTENT_CONFIG`，绝不污染宿主机全局状态，测毕清理临时目录。

---

## 实现测试索引

| 用例编号  | 用例文件                                                                                     | 对应 `test-scope/Spec.md` 分组与覆盖条目                                                                                                                                                                                                                                                               | 映射代码测试位置                                                                                                                                                                                 |
| --------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **TC-01** | [TC-01-schema-registry-and-trust.md](cases/TC-01-schema-registry-and-trust.md)               | `@silvermoon-work/silvermoon-core` — 多版本 Schema 信任与 `trustedEventSchemas()` 有序清单（TC-01.1 ~ TC-01.4：v1 冻结、v2 封闭分支、有序清单与单一真相源、未知 CID 拒绝）                                                                                                                             | `silvermoon/core/test/core-unit.test.ts`                                                                                                                                                         |
| **TC-02** | [TC-02-d1-legacy-upgrade-protocol.md](cases/TC-02-d1-legacy-upgrade-protocol.md)             | `@silvermoon-work/silvermoon-core` — D1 旧 Idea 显式升级协议 `upgradeEventSchema`（TC-02.1 ~ TC-02.7：未升级拦截、合法 `v1 -> v2`、升级前历史受 v1 约束、禁止降级/重复/不匹配、JCS/字段封闭、废弃态限制、历史前缀与身份不变）                                                                          | `silvermoon/core/test/core-unit.test.ts`<br>`silvermoon/core/test/repository.test.ts`                                                                                                            |
| **TC-03** | [TC-03-policy-event-validation.md](cases/TC-03-policy-event-validation.md)                   | `@silvermoon-work/silvermoon-core` — `setCheckpointAcceptance` 编码与参数校验（TC-03.1 ~ TC-03.4：canonical JCS 与时间戳、7 阶段×3 取值全覆盖、非法阶段/值/字段拒绝、`abandon`/`resume` 交互）                                                                                                         | `silvermoon/core/test/core-unit.test.ts`                                                                                                                                                         |
| **TC-04** | [TC-04-d2-temporal-reduction.md](cases/TC-04-d2-temporal-reduction.md)                       | `@silvermoon-work/silvermoon-core` — D2 逐事件时序归约与三级优先级（TC-04.1 ~ TC-04.13：三级优先级双向覆盖、场景 A/B、场景 B 后补接受、连续变更不追溯、跨阶段/Idea 隔离、7 阶段含 `deployment` 委托、不替代提交/接受、目录/前置链失效、前置阻断、同元组幂等 `submit`、按行序归约、`primary` 同步交互） | `silvermoon/core/test/core-unit.test.ts`                                                                                                                                                         |
| **TC-05** | [TC-05-project-policy-snapshot-baseline.md](cases/TC-05-project-policy-snapshot-baseline.md) | `@silvermoon-work/silvermoon-core` — 项目配置快照基线交互（TC-05.1 ~ TC-05.5：项目级 `null`/非法项拒绝、无覆盖继承随快照重评、接受位置显式 Idea 覆盖隔离、`null` 清除后回退继承、旧 v1 无新事件回归）                                                                                                  | `silvermoon/core/test/domain.test.ts`<br>`silvermoon/core/test/core-unit.test.ts`                                                                                                                |
| **TC-06** | [TC-06-observable-diagnostics.md](cases/TC-06-observable-diagnostics.md)                     | `@silvermoon-work/silvermoon-core` — `FlatState` 可观察诊断（TC-06.1 ~ TC-06.2：全阶段 `acceptanceSources`、精确区分 5 类 `StageDiagnostic` 及全部子原因与优先级）                                                                                                                                     | `silvermoon/core/test/core-unit.test.ts`                                                                                                                                                         |
| **TC-07** | [TC-07-check-idea-and-commit-boundaries.md](cases/TC-07-check-idea-and-commit-boundaries.md) | `check-idea` 与 `check-commit` — `check-idea` 边界与输出、`check-commit` 候选快照校验与 `bundle.test.ts` 模板一致性（TC-07.1 ~ TC-07.10）                                                                                                                                                              | `silvermoon/check-idea/test/handlers.test.ts`<br>`silvermoon/check-commit/test/handlers.test.ts`<br>`silvermoon/check-idea/test/bundle.test.ts`<br>`silvermoon/check-commit/test/bundle.test.ts` |
| **TC-08** | [TC-08-cli-build-and-schema-injection.md](cases/TC-08-cli-build-and-schema-injection.md)     | `silvermoon` CLI — `build.mjs` 内置资产构建与 `ensureBuiltins` 两阶段幂等注入（TC-08.1 ~ TC-08.4：v1/v2 文件与 `manifest.json`、阶段 A raw block + `retainDirect` 防 GC、阶段 B 本地 Swarm 绑定/CAS 升级、用户手改路径冲突保护）                                                                       | `silvermoon/cli/test/cli.test.ts`                                                                                                                                                                |
| **TC-09** | [TC-09-cli-commands-and-docs.md](cases/TC-09-cli-commands-and-docs.md)                       | `silvermoon` CLI — CLI 子命令、输出呈现与文档规则一致性（TC-09.1 ~ TC-09.5：`create-idea` v2 首行、`inspect <eventSchemaCid>` 冷/热启动、`formatProgressiveReport` 摘要与 `Policy:` 行、`--json` 诊断、Skill/Check/README 全量一致性）                                                                 | `silvermoon/cli/test/cli.test.ts`                                                                                                                                                                |

---

## 部署测试索引

| 用例编号  | 用例文件                                                                                             | 对应 `test-scope/Spec.md` 分组与覆盖条目                                                                                                                                          | 验证形态                                          |
| --------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| **TC-10** | [TC-10-deploy-build-publint-install.md](cases/TC-10-deploy-build-publint-install.md)                 | 全仓构建与发布产物合规验证（TC-10.1 ~ TC-10.3：按依赖序构建与内置资产同步、`publint` 与私有依赖隔离、隔离目录打包安装执行）                                                       | 真实构建 / `publint` / `pnpm pack` 隔离安装实测   |
| **TC-11** | [TC-11-deploy-e2e-v2-and-baseline.md](cases/TC-11-deploy-e2e-v2-and-baseline.md)                     | 独立临时 Git 仓库与独立 `--state-dir` 端到端实测 — 冷启动注入与 `inspect`、v2 全流程 D2/D3 演练与项目配置快照基线联动（TC-11.1 ~ TC-11.4）                                        | 独立仓库 + 独立 `--state-dir` 真实 CLI 端到端实测 |
| **TC-12** | [TC-12-deploy-e2e-legacy-v1-and-diagnostics.md](cases/TC-12-deploy-e2e-legacy-v1-and-diagnostics.md) | 独立临时 Git 仓库与独立 `--state-dir` 端到端实测 — 真实旧 v1 兼容回归与未升级拦截、显式 `upgradeEventSchema` 升级启用、真实 CLI 终端摘要与 `--json` 诊断实测（TC-12.1 ~ TC-12.3） | 独立仓库 + 独立 `--state-dir` 真实 CLI 端到端实测 |

---

## 覆盖度核对与执行入口

- **覆盖率**：12 份独立用例文件共 **64 条**细化可执行测试用例，100% 一一对应覆盖
  `test-scope/Spec.md`
  中全部 54 个实现测试条目与 10 个部署测试条目（无遗漏、无弱化）。
- **核心自动化测试执行入口**：
  - `pnpm --filter @silvermoon-work/silvermoon-core test`（TC-01 ~ TC-06）
  - `pnpm --filter @silvermoon-work/check-idea test` 与
    `pnpm --filter @silvermoon-work/check-commit test`（TC-07）
  - `pnpm --filter silvermoon test`（TC-08 ~ TC-09）
  - `pnpm run check`（全仓构建、类型检查、lint、格式检查、单测与包合规门禁，配合 TC-10
    ~ TC-12 部署实测）

# 实现交付物：按 Idea 粒度动态调整 Checkpoint 接受策略（consensus / delegated）

## 1. 实现提交与范围

- **实现提交 Commit**：`bdacd1f8791fc5a06dbf78bd5c92ecf011079796`（`feat(silvermoon): support per-idea checkpoint acceptance overrides and schema upgrades`）
- **核心 Schema CID**：
  - 冻结 v1（`legacyEventSchemaCid`）：`bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`
  - 新增 v2（`eventSchemaCid`）：`bafkreigevpzjuqsea7flnod4thcpkazyq26uzjurq6dxpj6jsotxpgw46e`

### 改动模块摘要

1. **`@silvermoon-work/silvermoon-core`**（`silvermoon/core/src/flat.ts`）：
   - 冻结 `eventSchemaV1` / `legacyEventSchemaCid`，新增 `eventSchemaV2`（含
     `setCheckpointAcceptance` 与 `upgradeEventSchema`
     封闭分支）及有序受信任清单 `TRUSTED_EVENT_SCHEMA_LIST` /
     `trustedEventSchemas()`、`TRUSTED_EVENT_SCHEMAS`、`ALLOWED_SCHEMA_UPGRADES`（仅
     `v1 -> v2` 单向）。
   - `parseFlatEvents` 实施按版本封闭校验与 D1 显式升级协议（`FlatIdea` 保留
     `bootstrap.eventSchemaCid` 并增 `activeEventSchemaCid`）；`flatHistory`
     保持纯结构校验并在 `abandoned` 态拒绝新事件。
   - 新增
     `defaultAcceptanceMode`、`resolveStageAcceptance`、`evaluateFlatHistory`；改造
     `reduceFlat`
     落实 D2 逐事件时序归约、项目配置快照基线、三级优先级（`idea > project > default`），并扩展
     `FlatState` 输出 `acceptanceSources` 与 5 类结构化 `StageDiagnostic`。
2. **`silvermoon/check-idea`、`silvermoon/check-commit`、`silvermoon/check-project`**：
   - `check-idea/src/handlers.ts` 新增 `formatStageDiagnosticMessage` 并在
     `checkStage` 失败上下文注入可读 `message`，`IdeaBrief` 完整携带
     `acceptanceSources` 与 `diagnostic`；`check-idea/src/index.ts` 与
     `check-commit/src/index.ts` 同步导出新符号。
   - 更新
     `check-idea/check.yaml`、`check-commit/check.yaml`、`check-idea/instructions/*.md`
     与
     `check-project/instructions/silvermoon-folder.md`，清理旧规则并落实 D1/D2/D3 与授权边界。
3. **`silvermoon/template-idea` & `silvermoon/skill`**：
   - 更新 `template-idea/template.yaml` 默认 `eventSchemaCid` 为 v2 CID 并同步
     `template-idea/README.md`。
   - 完整更新
     `silvermoon/skill/SKILL.md`（新事件契约与 JCS 示例、D1 显式升级与旧版 CLI 提示、D2 逐事件不追溯与项目快照基线、D3
     `deployment` 委托边界及逐项显式授权规则）。
4. **`silvermoon/cli`**：
   - `package.json` 仅在 `devDependencies` 添加
     `@silvermoon-work/silvermoon-core`（同步
     `pnpm-lock.yaml`），公开包运行时零私有依赖。
   - `scripts/build.mjs` 按版本升序打包
     `dist/builtins/schema.events.v1.json`、`schema.events.v2.json` 并写入
     `manifest.json`（`eventSchemas` 与 `currentEventSchemaLocalName`）。
   - `src/builtins.ts` & `src/ipab-bridge.ts`
     实现两阶段幂等注入：阶段 A（`ensureBuiltinEventSchemaBlocks` 写入 raw CIDv1
     block + `retainDirect` / `confirmDirectRetained`
     防 GC）与阶段 B（`ipab --swarm local fs stat/set --expect` 绑定
     `.silvermoon/schemas/events/v1|v2|current` 与用户手改冲突保护）。
   - `src/cli.ts` 支持 `silvermoon inspect <eventSchemaCid>`
     冷启动离线自动写入并解引用；`src/report.ts` 在 `formatProgressiveReport`
     输出可读摘要与紧凑 `Policy:` 行；同步更新 `README.md` 与
     `README.zh-CN.md`。

---

## 2. 测试用例变更清单（对应 `test-spec` TC-01 ~ TC-09）

- **新增／更新测试文件（无删减既有测试）**：
  - `silvermoon/core/test/core-unit.test.ts`：新增 TC-01（多版本 Schema 与
    `trustedEventSchemas()`）、TC-02（D1 `upgradeEventSchema`
    合法/非法路径与废弃态）、TC-03（`setCheckpointAcceptance` 编码与
    `abandon`/`resume`）、TC-04（D2 场景 A/B、场景 B 后补接受、连续变更、行序归约、跨阶段/Idea 隔离、7 阶段含
    `deployment` 委托、目录/前置链失效、幂等 `submit`、`primary`
    同步）、TC-05（项目配置快照基线交互与旧 v1 回归）、TC-06（`acceptanceSources`
    与 5 类 `StageDiagnostic`）。
  - `silvermoon/core/test/domain.test.ts`：新增 TC-05.1（项目级
    `checkpointAcceptance` 拒绝 `null` 与非法项）。
  - `silvermoon/core/test/repository.test.ts`：新增 TC-02.7（升级后
    `bootstrap.eventSchemaCid` 不可变与原始 UTF-8 字节前缀通过
    `verifyIdeaHistory`）。
  - `silvermoon/check-idea/test/handlers.test.ts`：新增 TC-07.1 ~
    TC-07.5（不读未提交工作区策略、结构化诊断与可读
    `message`、旧 v1 回归与已升级 v1 推进、`deployment: delegated` 通过
    `delegate` 完成、错误码映射）。
  - `silvermoon/check-idea/test/bundle.test.ts` &
    `silvermoon/check-commit/test/bundle.test.ts`：更新并新增 TC-07.9 ~
    TC-07.10（断言冻结 `legacyEventSchemaCid`、新 `eventSchemaCid` 及与
    `template-idea/template.yaml` 默认 CID 严格一致）。
  - `silvermoon/check-commit/test/handlers.test.ts`：新增 TC-07.6 ~
    TC-07.8（`worktree`/`staged`/commit 校验合法策略与升级事件、拒绝非法候选与前缀破坏、确认检查通过不代表阶段接受）。
  - `silvermoon/cli/test/cli.test.ts`：适配 `fakeManifest`
    并新增 TC-08（`dist/builtins`
    有序 Schema 清单与字节哈希、`ensureBuiltinEventSchemaBlocks`
    防 GC、`ensureBuiltins`
    本地 Swarm 绑定/CAS 升级/冲突保护）与 TC-09（`inspect <eventSchemaCid>`
    冷启动离线读取、`formatProgressiveReport` 摘要与 `Policy:` 行、`--json`
    诊断保留及文档一致性回归）。

---

## 3. 实测验证结果（包含 Commit `bdacd1f`）

以下检查均在实现提交前针对最终源码真实执行并通过（exit code 0）：

- **按依赖序构建**：`silvermoon/core` → `check-project` / `check-idea` /
  `check-commit` → `silvermoon/cli` — **PASS**
- **类型检查 (`typecheck`)**：`silvermoon-core`、`check-idea`、`check-commit`、`silvermoon`
  — **全部 PASS**
- **单元测试与四项 90% 覆盖率门禁 (`test-coverage`)**：
  - `@silvermoon-work/silvermoon-core`：3 files / 44 tests PASS（Stmts 97.99% /
    Branch 93.94% / Funcs 98.24% / Lines 98.03%）
  - `@silvermoon-work/check.silvermoon-idea`：2 files / 12 tests PASS（Stmts
    98.00% / Branch 93.10% / Funcs 100% / Lines 97.95%）
  - `@silvermoon-work/check.silvermoon-commit`：2 files / 10 tests PASS（Stmts
    94.91% / Branch 90.32% / Funcs 100% / Lines 96.29%）
  - `silvermoon`：1 file / 12 tests PASS（Stmts 97.84% / Branch 91.47% / Funcs
    92.30% / Lines 98.03%）
- **包合规校验 (`pnpm --filter silvermoon lint-package`)**：`publint --strict` —
  **All good!**
- **代码规范与格式**：全部修改 TS 文件 `eslint` 0 errors / 0 warnings；全仓
  `pnpm format-check` — **PASS**
- **真实 CLI 隔离冒烟**：使用新构建的 `silvermoon/cli/dist/main.js` 在独立
  `--state-dir` 与独立 `TASK_CONTENT_CONFIG` 下运行 `check-changes --staged` —
  **PASS**（自动完成 6 项 CAR 与 v1/v2 Event Schema 注入并校验通过）。

# 测试范围：按 Idea 粒度动态调整 Checkpoint 接受策略（consensus / delegated）

本文界定 Silvermoon Idea `202612031120fc2f`（alias
`per-idea-checkpoint-acceptance`）的计划测试范围，覆盖 `requirements/Spec.md`
的全部验收标准及 `technical-spec/Spec.md`、`technical-spec/Supplemental.md`
定义的所有协议与模块；具体前置条件、步骤、输入数据与断言留待 `test-spec`
阶段细化。

## 实现测试

### describe: `@silvermoon-work/silvermoon-core`

- **describe: 多版本 Schema 信任与 `trustedEventSchemas()` 有序清单**
  - `test`: 校验冻结的 `eventSchemaV1` 与 `legacyEventSchemaCid` — 验证 v1
    Schema 仅允许既有 7 种事件且 CID 恒等于
    `bafkreifsmqusgnamugmhqv3punjof5qmgdtz6bz26pp6ahzl25sijeukd4`。
  - `test`: 校验 `eventSchemaV2` 与 `eventSchemaCid` — 验证 v2 Schema
    包含 `setCheckpointAcceptance` 与 `upgradeEventSchema` 封闭分支并导出一致的
    raw CIDv1。
  - `test`: 校验 `TRUSTED_EVENT_SCHEMA_LIST` 与 `trustedEventSchemas()` —
    验证按 `v1`、`v2` 升序排列、每项 `bytes` 哈希与 `cid` 一致、`localName`
    规范、返回字节副本且与 `TRUSTED_EVENT_SCHEMAS` 保持单一真相源一致。
  - `test`: 拒绝未知 `eventSchemaCid` — 验证 `created.eventSchemaCid` 或
    `upgradeEventSchema.eventSchemaCid` 为未注册 CID 时均抛出 `schema-trust`
    错误。
- **describe: D1 旧 Idea 显式升级协议 `upgradeEventSchema`**
  - `test`: 拒绝未升级 v1 日志直接写入新策略事件 — 验证 v1 Idea
    在未追加合法 `upgradeEventSchema` 前写入 `setCheckpointAcceptance` 时报
    `events` 失败。
  - `test`: 合法 `v1 -> v2` 升级并启用新策略事件 — 验证追加合法
    `upgradeEventSchema` 后可写入 `setCheckpointAcceptance` 且
    `activeEventSchemaCid` 切换为 v2 CID。
  - `test`: 校验升级前历史行仍受 v1 封闭约束 — 验证升级记录之前出现 v2
    事件时被明确拒绝。
  - `test`: 拒绝非法升级方向与重复升级 — 验证禁止降级（`v2 -> v1`）、同版本升级（`v1 -> v1`、`v2 -> v2`）及
    `fromEventSchemaCid` 与当前活跃 CID 不匹配。
  - `test`: 校验升级记录格式与字段封闭 — 验证非 canonical JCS、非法 `at`
    时间戳、缺失字段或含未知字段的 `upgradeEventSchema` 被拒绝。
  - `test`: 校验废弃态下的升级限制 — 验证 `abandoned` 状态下拒绝追加
    `upgradeEventSchema`，追加 `resume` 后恢复允许。
  - `test`: 校验历史不可变与身份保留 — 验证升级后 `bootstrap.eventSchemaCid`
    保持 v1 CID 不变且原始 UTF-8 字节前缀通过 `verifyIdeaHistory`。
- **describe: `setCheckpointAcceptance` 编码与参数校验**
  - `test`: 校验规范 canonical JCS 编码与严格时间戳 — 验证 UTF-16
    键序、单行 LF、无 BOM 与严格 UTC 毫秒时间格式。
  - `test`: 校验全部 7 个合法阶段与三种合法取值 — 验证 `STAGE_IDS` 全量阶段支持
    `consensus`、`delegated` 与 `null`。
  - `test`: 拒绝非法阶段、非法值与未知字段 — 验证非法阶段名、非法的 `mode`
    值、缺失必填字段或未知字段直接报错而不静默回退继承。
  - `test`: 校验 `abandon` / `resume` 生命周期交互 — 验证 `abandoned`
    状态下拒绝 `setCheckpointAcceptance`，且 `abandon` 后再 `resume` 保留既有
    `ideaOverrides`。
- **describe: D2 逐事件时序归约与三级优先级（`evaluateFlatHistory` /
  `reduceFlat`）**
  - `test`: 校验三级优先级与双向覆盖 — 验证 7 阶段均遵循 Idea 覆盖 > 项目配置 >
    内置默认，且 Idea `consensus` 可覆盖项目/默认 `delegated`，反之亦然。
  - `test`: D2 场景 A（先放宽后收紧保留旧接受） — 验证 `delegated`
    下已有效的 `delegate` 接受在后续改为 `consensus` 后仍保留，后续新提交须
    `user` 接受。
  - `test`: D2 场景 B（先拒绝后放宽不复活旧接受） — 验证 `consensus`
    下权限不足的 `delegate` 接受不会因后续改为 `delegated` 而复活。
  - `test`: 场景 B 后补合法接受推进 — 验证放宽策略后追加满足当时权限的新
    `accept` 可正常通过门禁。
  - `test`: 连续变更不追溯既有接受资格 — 验证收紧再放宽、重复设置同值与
    `null` 清除覆盖均不撤销、补认或重置已判定的接受资格。
  - `test`: 跨阶段与跨 Idea 隔离 — 验证调整单阶段不影响同 Idea 其他阶段，且单
    Idea 覆盖不影响同仓其他 Idea。
  - `test`: 全 7 阶段双模式与 `deployment` 委托 — 验证含 `deployment` 在内的 7
    阶段均支持双模式，`deployment: delegated` 下认可 `authority: "delegate"`，
    `consensus` 下仅认可 `user`。
  - `test`: 策略事件不替代提交或接受 — 验证仅追加 `setCheckpointAcceptance`
    不产生 `submit` 或 `accept`，且不修改目录 tree。
  - `test`: 目录与提交链失效不因放宽恢复 — 验证目录 `revision`、直接前置
    `upstream` 或 `predecessor` 链变化后，策略放宽无法恢复旧元组接受。
  - `test`: 前置阶段失效阻断后续阶段 — 验证前置阶段提交过期或权限不足时，不凭后续阶段旧接受继续推进。
  - `test`: 策略调整后的同元组幂等 `submit` — 验证策略变更后重复追加同元组同前置
    `submit` 保持幂等且不清空已有 `acceptances`。
  - `test`: 按日志追加行序归约 — 验证归约严格遵循日志行序而非按 `at`
    时间戳重排。
  - `test`: 与 `primary` 同步检查交互 — 验证获准 `accept` 及前置策略事件未同步到
    `primary` 时停留在 `synchronization` 步骤。
- **describe: 项目配置快照基线交互**
  - `test`: 拒绝项目级 `checkpointAcceptance` 含 `null` 或非法项 — 验证
    `.silvermoon/config.yaml` 中出现 `null`、未知阶段或非法模式时报 `config`
    错误。
  - `test`: 无覆盖继承随项目配置快照变化重评 — 验证未设置 Idea 覆盖时，项目快照从
    `delegated` 改为 `consensus` 会使历史继承的 `delegate` 接受重新评估为无效。
  - `test`: 接受位置显式 Idea 覆盖不受项目变化影响 — 验证历史 `accept`
    发生位置存在显式 Idea `delegated` 覆盖时，项目配置改为 `consensus`
    （即便日志末尾后来清除覆盖）仍保留该接受。
  - `test`: `null` 清除覆盖后回退继承项目配置或默认 — 验证清除覆盖后后续操作与新
    `accept` 按当前快照项目配置或内置默认求值（含清除后实际放宽的情形）。
  - `test`: 旧 v1 Idea 无新策略事件行为回归 — 验证无策略事件的旧 v1 Idea
    在各类项目配置下结果与升级前完全一致。
- **describe: `FlatState` 可观察诊断**
  - `test`: 输出全阶段 `acceptanceSources` — 验证 `FlatState.acceptanceSources`
    精确区分 `idea`、`project`、`default` 三类来源。
  - `test`: 精确区分 5 类 `StageDiagnostic` — 验证 `submit-missing`、
    `submit-stale`（含 `predecessor-changed` / `upstream-changed` /
    `revision-changed` 优先级）、`accept-missing`、
    `accept-insufficient-authority`（含 `latestRejectedAccept`
    当刻模式/来源与当前模式/来源）与
    `synchronization-pending`（4 类原因）分别准确上报。

### describe: `check-idea` 与 `check-commit`

- **describe: `check-idea` 处理器检查边界与输出**
  - `test`: 仅检查已提交同步状态 — 验证 `check-idea` 忽略未提交工作区的
    `events.jsonl` 与 `.silvermoon/config.yaml` 策略修改。
  - `test`: 输出结构化策略来源与可读诊断摘要 — 验证 `IdeaBrief`
    与失败问题上下文包含
    `acceptanceModes`、`acceptanceSources`、`diagnostic` 及可读 `message`。
  - `test`: 旧 v1 Idea 回归与已升级 v1 推进 — 验证未升级旧 v1
    Idea 保持原有通过行为，已追加
    `upgradeEventSchema` 的旧 Idea 可按新覆盖策略推进阶段。
  - `test`: `deployment` 委托接受与收紧阻断 — 验证 `deployment` 在 `delegated`
    下凭 `authority: "delegate"` 推进至 `completed`，在 `consensus` 下拒绝
    `delegate`。
  - `test`: 异常与历史违规错误码映射 — 验证未知 CID、未升级新事件、篡改
    `created.eventSchemaCid`、破坏前缀与非法项目配置映射至预期 `check-idea`
    错误码。
- **describe: `check-commit` 候选快照与历史校验**
  - `test`: 校验 `worktree`、`staged` 与 commit 候选策略变更 — 验证合法的
    `setCheckpointAcceptance` 与 `upgradeEventSchema`
    在三类快照模式下均校验通过，且
    `staged` 模式仅读索引。
  - `test`: 拒绝非法候选策略与历史破坏 — 验证未升级 v1 追加新事件、未知 CID、篡改
    `created.eventSchemaCid`、改写/截断历史前缀与非法项目配置（含
    `null`）均按预期错误码拒绝。
  - `test`: 确认 `check-commit`
    通过不等同阶段接受 — 验证候选日志仅包含策略调整或权限不足接受时，快照合法性通过但不表示阶段已获接受。
- **describe: Check Bundle 打包与模板一致校验（`bundle.test.ts`）**
  - `test`: 验证 `check-idea` 与 `check-commit` 打包内置 v1/v2 CID — 验证两者
    `bundle.test.ts` 断言 `legacyEventSchemaCid` 与 `eventSchemaCid` 正确且
    `dist/bundle.car` 打包完整。
  - `test`: 验证 `template-idea` 默认 CID 与 `core` 一致 — 验证
    `silvermoon/template-idea/template.yaml` 的默认 `eventSchemaCid` 等于 v2
    `eventSchemaCid`。

### describe: `silvermoon` CLI、内置资产注入与文档一致性

- **describe: `silvermoon/cli/scripts/build.mjs` 内置资产构建**
  - `test`: 生成受信任 Event Schema 文件与 `manifest.json` — 验证构建产出
    `dist/builtins/schema.events.v1.json`、`schema.events.v2.json` 及
    `manifest.json.eventSchemas`（升序、`currentEventSchemaLocalName` 及 raw
    CIDv1 与 `core` 一致）。
- **describe: `ensureBuiltins` 两阶段幂等注入**
  - `test`: 阶段 A raw block 写入与防 GC 保护 — 验证按版本顺序幂等写入 v1/v2 raw
    block 至 `IpfsStore`，并经 `retainDirect` / `confirmDirectRetained`
    在 `store.gc()` 后仍可读取。
  - `test`: 阶段 B 本地 Swarm 路径绑定与 CAS 升级 — 验证绑定
    `.silvermoon/schemas/events/v1`、`v2` 与
    `current`，重复执行幂等跳过，托管路径支持
    `--expect` CAS 从旧 CID 升级到新 CID 并更新 `silvermoon-injected.json`。
  - `test`: 用户手改本地路径冲突保护 — 验证本地 Swarm 路径被用户手动修改时不覆盖用户绑定并输出
    Warning，同时本机 Store 中精确 CID block 仍可读。
- **describe: CLI 子命令与输出呈现**
  - `test`: `silvermoon create-idea` 生成 v2 首行 — 验证新建 Idea 的
    `events.jsonl` 首行自动写入 v2 `eventSchemaCid`。
  - `test`: `silvermoon inspect <eventSchemaCid>` 离线冷启动与热启动读取 —
    验证在未运行过 `check-*` / `create-idea`
    的冷启动环境及已初始化热启动环境下，均可离线返回
    v1 与 v2 完整 canonical JSON Schema。
  - `test`: `formatProgressiveReport`
    可读摘要与策略行输出 — 验证终端报告优先显示
    `problem.context.message` 并附带紧凑 `Policy:` 行展示有效模式与来源。
  - `test`: `--json` 完整诊断输出 — 验证 JSON 输出与检查产物完整保留
    `acceptanceModes`、`acceptanceSources`、`diagnostic` 等结构化字段。
- **describe: 文档与规则一致性**
  - `test`: 核验 Skill、Check 指引与 README 规则一致 — 验证
    `silvermoon/skill/SKILL.md`、`check-idea/check.yaml`、`check-commit/check.yaml`、`check-idea/instructions/*.md`、`check-project/instructions/silvermoon-folder.md`、`template-idea/README.md`
    与 `cli/README*.md`
    无遗留旧规则矛盾（含 D1 升级与旧版 CLI 提示、D2 历史不追溯与快照基线、D3
    `deployment` 委托边界、逐项显式授权及 `null` 清除前置影响说明）。

## 部署测试

### describe: 全仓构建与发布产物合规验证

- **describe: 构建链路与 `publint` / 隔离安装校验**
  - `test`: 全仓按依赖序构建与内置资产同步 — 验证按 `core` → `check-*` → `cli`
    完成真实构建后，`dist/builtins/` 内全部 Check CAR、Template、Skill 与 v1/v2
    Event Schema 资产版本一致。
  - `test`: `silvermoon` npm 包 `publint` 与依赖边界验证 — 验证公开包通过
    `publint` 且私有包 `@silvermoon-work/silvermoon-core` 未泄露至运行时
    `dependencies`。
  - `test`: 隔离目录安装打包产物 — 验证打包后的 `silvermoon`
    在独立临时目录安装并可执行核心子命令。

### describe: 独立临时 Git 仓库与独立 `--state-dir` 端到端实测

- **describe: 冷启动 `ensureBuiltins` 与离线 Schema 解引用**
  - `test`: 冷启动直接执行 `silvermoon inspect <v1/v2-eventSchemaCid>` —
    验证全新独立 `--state-dir` 下无需先运行其他命令即可离线读出 v1 与 v2 完整
    JSON Schema。
  - `test`: 冷启动自动注入内置 Schema 与 Check Bundles — 验证首次执行
    `create-idea` / `check-changes` 后，本机 Store、防 GC 保留与本地 Swarm
    `.silvermoon/schemas/events/v1|v2|current` 及内置 Bundles 均就绪。
- **describe: 真实 v2 Idea 全流程与 D2 / D3 策略演练**
  - `test`: 新建 v2 Idea 并演练动态策略调整 — 验证真实 `silvermoon create-idea`
    创建 v2 Idea，依次验证 `setCheckpointAcceptance` 放宽、收紧、D2 场景
    A/B、`null` 清除覆盖及 `deployment: delegated` 下以 `delegate` 接受并经
    `check-changes` 与 `check-idea` 推进至 `completed`。
  - `test`: 项目配置快照基线端到端联动 — 验证提交修改 `.silvermoon/config.yaml`
    后，无覆盖继承接受的重评行为与接受位置显式 Idea 覆盖的隔离行为在真实
    `check-idea` 中表现一致。
- **describe: 真实旧 v1 Idea 兼容回归与显式升级实测**
  - `test`: 旧 v1 Idea 兼容回归与未升级拦截 — 验证真实 v1 `eventSchemaCid`
    Idea 在无新事件时通过 `check-changes` / `check-idea`，未升级直接追加
    `setCheckpointAcceptance` 时被 `check-changes` 拒绝。
  - `test`: 旧 v1 Idea 显式 `upgradeEventSchema` 后启用策略覆盖 — 验证追加合法
    `upgradeEventSchema` 与 `setCheckpointAcceptance` 后，真实 `check-changes`
    与 `check-idea` 均通过，且历史前缀与 `created.eventSchemaCid` 保持不变。
- **describe: 真实 CLI 终端与 `--json` 可观察诊断实测**
  - `test`: 核验失败与阻塞场景的终端摘要与 JSON 诊断 — 验证真实 CLI
    在未提交、过期、权限不足（含 D2 场景 B）与未同步场景下输出准确的可读摘要、
    `Policy:` 行及 `--json` / `inspect` 完整诊断字段。

# 实现记录（Ledger）：单父会话并发嵌入上限可配置且支持关闭

> Idea：`2026121615396e89`；alias：`configurable-embed-limit`。

## 实现内容（做了哪些东西）

- 实现提交：`b30ac9c4ffe2ba5ab2aa4c3d929c1484669c92b5`（`feat(cli): make embed.maxPerParent configurable and disableable live`）
- 代码与文档改动：
  - `apps/cli/src/config.ts`：新增配置键 `embed.maxPerParent`（默认
    `4`）、环境变量 `IPAB_EMBED_MAX_PER_PARENT`，在 `parseValue` 支持
    `"default"`（→ `4`）、`"unlimited"`（→
    `0`）、非负安全整数，并严格拒绝负数、小数、前导零、空/含空白字符串、`null`、布尔值与超安全整数范围。
  - `apps/cli/src/daemon-embed-session.ts`：在 `EmbedRegistryHost` 新增可选
    `getMaxEmbedsPerParent?(): number`；`resolveEmbedLimitsConfig` 将
    `maxEmbedsPerParent` 校验由正整数放宽为非负整数（`0`
    = 无上限）；`EmbedSessionManager.assertParentCanEmbed` 实时读取生效上限，`0`
    跳过数量上限，`> 0` 在超限时携带实际生效 `maxEmbedsPerParent` 抛出
    `EMBED_QUOTA_EXCEEDED`。
  - `apps/cli/src/daemon-session-registry.ts`：`SessionRegistryOptions` 新增
    `getMaxEmbedsPerParent?: () => number`，保留显式
    `embedLimits.maxEmbedsPerParent` 测试覆盖优先级。
  - `apps/cli/src/daemon-api.ts`：新增 `configuredMaxEmbedsPerParent()` 动态读取
    `embed.maxPerParent`（`env > state.sqlite > default`）并注入
    `SessionRegistry`，实现免重启生效。
  - `docs/reference.md`、`docs/open-app.md`：补充 `embed.maxPerParent` /
    `IPAB_EMBED_MAX_PER_PARENT` 文档说明与 `EMBED_QUOTA_EXCEEDED` 排障指引。

## 测试用例变更记录

- 新增：
  - `apps/cli/test/management.test.ts`：**TC-01**（`embed.maxPerParent`
    默认值、别名、`IPAB_EMBED_MAX_PER_PARENT` 优先级与非法输入拒绝）。
  - `apps/cli/test/daemon-embed-session.test.ts`：**TC-02**（`resolveEmbedLimitsConfig`
    支持 `0` 与非法值拒绝）、**TC-03**（自定义正整数上限 `N` 精确拦截第 `N + 1`
    个并报告实际值）、**TC-04**（`0` 无上限支持 `>= 5` 并发挂载且防环、`detach`
    与父关闭清理生效）。
  - `apps/cli/test/daemon-api.test.ts`：**TC-05**（运行中 `DaemonService` 经
    `PUT`/`DELETE /v1/host/config/embed.maxPerParent`
    免重启实时生效、调低不驱逐已挂载子会话、非法写入拒绝与 reset 恢复）。
- 修改：
  - `apps/cli/test/daemon-embed-session.test.ts`：更新既有
    `resolveEmbedLimitsConfig({ maxEmbedsPerParent: 0 })` 断言以匹配新语义（`0`
    合法，`-1` 等非法值仍抛 `VALIDATION_ERROR`）。
- 删除：无。
- 提交 commit：`b30ac9c4ffe2ba5ab2aa4c3d929c1484669c92b5`

## 验证记录（验了哪些东西）

- 针对性单测：
  - `pnpm --filter @ipab/cli exec vitest run --root . --config ../../vitest.config.ts test/management.test.ts test/daemon-embed-session.test.ts test/daemon-api.test.ts test/daemon-embed-session-boundaries.test.ts test/qa-round2-contracts.test.ts`
  - 结果：**5 test files passed, 251 tests passed**（exit 0）。
- 仓库根级检查（包含提交 `b30ac9c4ffe2ba5ab2aa4c3d929c1484669c92b5`）：
  - `VITEST_MAX_WORKERS=1 pnpm check`（格式检查、7 包 build、`publint --strict`、全仓
    `typecheck`、全仓 `eslint --max-warnings=0`、7 包 `test-ci`）
  - 结果：**exit 0**，全部 14/14 tasks 成功（`@ipab/cli:test-ci` 92 passed | 15
    skipped / 1024 passed）。

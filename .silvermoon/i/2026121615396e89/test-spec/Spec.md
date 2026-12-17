# 测试规格（索引）：单父会话并发嵌入上限

> Idea：`2026121615396e89`；alias：`configurable-embed-limit`。

## 公共测试环境与前置条件

- 使用仓库 `.node-version` 与 `pnpm` 环境执行 `apps/cli` Vitest 单元测试与根级
  `pnpm check`。
- 部署自测使用隔离 `--state-dir` 与本地构建产物，不影响用户默认状态目录。

## 实现测试（自动化）

- **配置解析与优先级（`config.ts`）**
  - [TC-01：`embed.maxPerParent` 默认值、合法值、环境变量优先级与非法输入拒绝](./cases/TC-01.md)
- **嵌入配额引擎（`daemon-embed-session.ts`）**
  - [TC-02：`resolveEmbedLimitsConfig` 支持 `0`（无上限）并拒绝非法值](./cases/TC-02.md)
  - [TC-03：自定义有限上限 `N` 精确拦截第 `N + 1` 个并报告实际值](./cases/TC-03.md)
  - [TC-04：关闭上限（`0`）支持并发挂载超过默认值且清理与安全边界完整生效](./cases/TC-04.md)
- **Daemon 动态配置免重启闭环（`daemon-api.ts` / `SessionRegistry`）**
  - [TC-05：运行中 Daemon 通过宿主配置接口动态调整/关闭/恢复上限（免重启）](./cases/TC-05.md)

## 部署测试（端到端／手工）

- **本机构建 CLI 与 Daemon 实测**
  - [D-01：隔离 state-dir 下 `ipab config get/set/reset embed.maxPerParent` 与运行中 Daemon 实测](./cases/D-01.md)

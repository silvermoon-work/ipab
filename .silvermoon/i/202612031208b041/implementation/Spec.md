# 实现交付物：Bundle 类型关联 Skill

## 关联提交

- 主实现提交：`9f6a9d03e7990674839c5776d504d854b4c3109d`（`feat(cli): associate Skills with Bundle types under global/ and types/`）

## 变更文件清单

- **核心源码**：
  - `apps/cli/src/skill-definition.ts`：新增 `SkillMetadata` 与
    `inspectSkillBundle(bundle)`（提取 `name`、`description`
    等），`skillIdentity` 保留为薄封装。
  - `apps/cli/src/skill-source.ts`：`bundledSkillSource` 返回 `description`
    并保留校验。
  - `apps/cli/src/swarm.ts`：将新 Swarm 与 `local` Swarm seed 路径改为
    `ipab/skills/global/ipab`；`swarmSkills` 改为扫描
    `<skillPath>/global/`（空目录返回
    `[]`，忽略根下遗留平铺条目，兼容 Artifact 解包）；新增
    `swarmTypeSkills`、`swarmTypeSkill`、`setSwarmSkill`（经
    `swarmFs.commitSwarmPaths` 单次 HEAD CAS 原子写入 `--global` 与
    `--type`）、`removeSwarmSkill`、`syncSwarmTypeSkills`（独立 owner
    `daemon-type-skills:<hash>`，仅 retain 不全局安装）；更新
    `inspectSwarmStatus` 分项计数（`globalSkills` / `typeSkills` / `skills`）。
  - `apps/cli/src/skills.ts`：`syncDaemonSwarm` 新增独立 `"typeSkills"`
    故障隔离槽位；`Installation` 兼容无 `description` 的旧账本；新增
    `listSwarmSkills`。
  - `apps/cli/src/daemon-ui.ts`：`DaemonSyncSummary`、`emptySyncState()` 与
    `syncRow` 新增 `typeSkills` / `Type Skills` 状态展示。
  - `apps/cli/src/cli.ts`：新增
    `ipab skills show`、`ipab skills set`、`ipab skills remove` 并升级
    `ipab skills list` 双表输出与 `--json`（`typeSkills` + `description`）；更新
    `swarm status` 输出；保持顶层轻量导入与 `set`/`remove`/`show` 不触发
    `skills@1.9.1` 门禁。
- **文档与内置 Skill**：
  - 更新
    `skills/ipab/references/USAGE.md`、`docs/swarm-meta.md`、`docs/local-swarm.md`、`docs/reference.md`、`docs/design-overview.md`、`docs/agent-project.md`、`README.md`、`apps/cli/README.md`，并重新构建
    `apps/cli/dist/builtins/skill.ipab.car`。

## 新增与修改测试用例

- 新增 `apps/cli/test/skills-cli.test.ts`（`TC-L1`–`TC-L5`）；
- 扩展
  `apps/cli/test/skills.test.ts`（`TC-S1`–`TC-S3`）、`apps/cli/test/swarm-workflow-catalog.test.ts`（`TC-C1`–`TC-C5`）、`apps/cli/test/swarm-workflow-daemon.test.ts`（`TC-D1`–`TC-D2`）、`apps/cli/test/daemon-ui.test.ts`（`TC-D3`）、`apps/cli/test/local-swarm.test.ts`（`TC-M1`–`TC-M2`）；
- 适配
  `apps/cli/test/swarm-workflow-membership.test.ts`、`apps/cli/test/commands-on-unixfs.test.ts`、`apps/cli/test/management.test.ts`
  及 `test/daemon-sync-assets/`（3 个文件）。

## 本地验证结果

- 全仓库
  `pnpm format-check`、`pnpm build`、`pnpm typecheck`、`pnpm lint`、`pnpm test-ci`、`pnpm lint-package`（40 个 workspace 包，含
  `@ipab/cli` 46 passed / 631 tests 与 `@ipab/test-daemon-sync-assets` 3/3
  tests）：**全部通过（exit code 0）**。

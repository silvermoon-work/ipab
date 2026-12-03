# 实现交付物：将现有领域命令映射到 Swarm UnixFS 操作层

## 关联提交

- 主实现提交：`ad573d942eca37f04381e73ace7ce9cbc0c40633`（`refactor(cli): map publish, register, templates, and skills onto Swarm UnixFS layer`）

## 变更文件清单

- **新增 `apps/cli/src/swarm-fs-core.ts`**：抽出零运行时循环依赖的纯 FS 引擎与
  `createSwarmFs(transport)`、`SwarmFsTransport`、`BoundHead`，以及
  `isV7Snapshot`、`v7RootSkipFiles`、`resolveSnapshotName`、`listSubtreeNames`；完善
  `ReadSwarmSnapshotOptions.preferLocalCache` 与按需 `ensureLocalSource()`
  预热语义。
- **重构 `apps/cli/src/swarm-fs.ts`**：精简为公开薄门面，绑定 `./swarm.js`
  传输原语到 `createSwarmFs`，100% 保留 Idea 1 全部导出符号。
- **重构 `apps/cli/src/swarm.ts`**：
  - 导出 `swarmFsTransport` 并创建内部 `swarmFs`，re-export 兼容符号；
  - 将 `publishContent`、`unpublish`（补齐 `writeNamesHead`
    提交）、`swarmRegistrations`、`swarmAssociation`、`editSwarmAssociation`、`swarmTemplates`、`resolveTemplateSelector`、`removeSwarmTemplate`、`swarmSkills`
    迁移至 `swarmFs.readSwarmFsSnapshot` / `swarmFs.commitSwarmPaths`；
  - 清理重复的 `prepareV7PathSet`、`prepareV7PathDelete`、4 处手写 8 次 HEAD
    CAS 循环与 5 处缓存预热／单次刷新样板。

## 新增与修改测试用例

- **新增
  `apps/cli/test/commands-on-unixfs.test.ts`**（11 项单测，`{ tags: ["unit"] }`）：
  - `TC-C1`–`TC-C2`：`swarm-fs-core.ts` 零循环导入静态扫描、纯 mock
    transport 执行、`preferLocalCache` 四象限与 `swarm-fs.ts` 门面兼容；
  - `TC-P1`–`TC-P3`：`publish` 的 `recursiveRoots`/`retainedRecursive`
    分离、前置 `pointer` 预检、旧版 `publish ipab` 兼容与 v7 根保护、`unpublish`
    补齐 `writeNamesHead` 与 CAS 412 重试；
  - `TC-R1`–`TC-R2`：`register set/remove` 退出码
    `1`、幂等 no-op、`refreshAfterCommit: false` 与单次刷新；
  - `TC-T1`–`TC-T2`：`meta.templatePath` 重试漂移检测（退出码 `3`）、多级嵌套
    `stopAtBundle: true` 与热缓存回退；
  - `TC-S1`–`TC-S2`：`swarmSkills` 缺失项单次刷新、领域校验及 v7/旧版 Store
    retention 所有权完整性。

## 本地验证结果

- `pnpm --filter @ipab/cli build && pnpm --filter @ipab/cli typecheck`：通过（0 错误）。
- `eslint --max-warnings=0` &
  `prettier --check`（全部 4 个新增／修改文件）：通过（0 错误、0 警告）。
- `pnpm --filter @ipab/cli test-ci`：**46 passed | 15 skipped (61)**，**627
  passed (0 failed)**（含
  `swarm-list.test.ts`、`swarm-fs.test.ts`、`swarm-workflow.test.ts`、`commands-on-unixfs.test.ts`）。

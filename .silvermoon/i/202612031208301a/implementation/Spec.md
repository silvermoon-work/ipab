# 实现交付物：Swarm UnixFS 操作层与 `ipab fs` 命令

## 关联提交

- 主实现提交：`a1590269ae25d8f4c69d491d3fb8e186b99d53c4`（`feat(cli): add Swarm UnixFS operation layer and ipab fs commands`）

## 变更文件清单

- **Layer 0（纯 UnixFS DAG 原语）**：
  - `apps/cli/src/unixfs-tree.ts`：新增
    `applyUnixfsMutations`、`listUnixfsDirectoryLinks`、`walkUnixfsTree`
    及类型契约；保留既有函数不变。
- **Layer 1（Swarm UnixFS 操作层）**：
  - `apps/cli/src/swarm-fs-path.ts`（新增）：独立轻量路径规范化模块
    `normalizeSwarmFsPath`（仅依赖 `host-error.ts`，保持 `ipab swarm list`
    不加载 `@ipab/bundle`）。
  - `apps/cli/src/swarm-fs.ts`（新增）：实现 v7 根元数据保护（`protectedRootNames`、`assertWritableSwarmFsPath`）、`readSwarmFsSnapshot`（含
    `preferLocalCache` 与
    `shouldRefresh`）、`statSwarmFsPath`、`listSwarmFsPath`（含旧版 v2–v6 只读虚拟视图）、通用 CAS 事务提交原语
    `commitSwarmPaths`，以及 `setSwarmFsPath` / `removeSwarmFsPath`。
  - `apps/cli/src/swarm.ts`：最小导出既有内部复用符号（`writeNamesHead` 返回
    `Promise<Variable>`）；未改动既有领域命令逻辑。
- **Layer 2（CLI 与文档）**：
  - `apps/cli/src/cli.ts`：注册
    `ipab fs ls`、`ipab fs stat`、`ipab fs set`、`ipab fs rm`、帮助文本、参数校验、文本与
    `--json` 输出及退出码（`0`/`1`/`2`/`3`）。
  - `docs/reference.md`、`docs/local-swarm.md`：补充 `ipab fs`
    命令参考与本地 Swarm 示例。

## 新增与修改测试用例

- `apps/cli/test/unixfs-tree.test.ts`：新增 `TC-U1`–`TC-U10`（批量混合
  `set`/`delete`、段字典序前缀冲突拦截、空父目录级联裁剪与根 `/`
  保护、幂等 no-op、离线兄弟子树保护、`listUnixfsDirectoryLinks`、`walkUnixfsTree`）与既有回归
  `TC-U11`。
- `apps/cli/test/swarm-fs.test.ts`（新增）：`TC-S1`–`TC-S10`（路径规范化、v7 根元数据保护、`local`
  与联网只读/缓存刷新、v2–v6 虚拟视图与写拒、`commitSwarmPaths` 412
  CAS 重试／Pivot Receipt／planner 漂移／幂等／`retainedRecursive`
  分离及单路径冲突矩阵）。
- `apps/cli/test/fs-cli.test.ts`（新增）：`TC-C1`–`TC-C5`（帮助、参数校验、文本与
  `--json` 输出、退出码 `0/1/2/3` 与清理）。

## 本地验证结果

- `pnpm --filter @ipab/cli build && pnpm --filter @ipab/cli typecheck`：通过（0 错误）。
- `eslint --max-warnings=0`（全部 8 个新增／修改 TS 文件）：通过（0 错误、0 警告）。
- 定向覆盖率（`unixfs-tree.ts` + `swarm-fs.ts`，3 files / 31
  tests）：全绿；Statements `97.78%`、Branches `90.77%`、Functions `100%`、Lines
  `97.93%`（均 ≥ 90%）。
- `pnpm --filter @ipab/cli test-ci`：**45 passed | 15 skipped (60)**，**616
  passed (0 failed)**（含 `swarm-list.test.ts` 轻量启动验证）。

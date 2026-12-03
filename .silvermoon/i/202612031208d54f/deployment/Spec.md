# 部署交付物：将现有领域命令映射到 Swarm UnixFS 操作层

## 交付状态

- 已合入 `origin/main`（实现提交
  `ad573d942eca37f04381e73ace7ce9cbc0c40633`），全仓库
  `format-check`、`build`、`typecheck`、`lint`、`test-ci`、`lint-package`
  全部通过。
- 本 Idea 为纯内部架构重构（零外部契约变更），随本地 CLI 构建交付，不涉及远程服务变更。

## Agent 真实构建自测结果

- 构建产物 `node apps/cli/dist/main.js` 在独立临时 `--state-dir` 下验证 `local`
  Swarm 的 `skills` 与 `fs` 读写闭环均通过统一 `swarmFs` 引擎完成；
- `apps/cli/test/commands-on-unixfs.test.ts`（11/11）及全部既有 CLI 回归套件（46
  suites / 631 tests）与 `publint --strict` 全部通过。

## 用户亲手验收参考命令

```sh
pnpm --filter @ipab/cli test-ci
node apps/cli/dist/main.js --state-dir <临时不存在目录> templates list
node apps/cli/dist/main.js --state-dir <临时不存在目录> register list
```

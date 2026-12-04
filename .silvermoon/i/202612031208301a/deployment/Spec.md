# 部署交付物：Swarm UnixFS 操作层与 `ipab fs` 命令

## 交付状态

- 已合入 `origin/main`（实现提交
  `a1590269ae25d8f4c69d491d3fb8e186b99d53c4`），全仓库
  `format-check`、`build`、`typecheck`、`lint`、`test-ci`、`lint-package`
  全部通过。
- 本 Idea 仅涉及本地 CLI 交付（不涉及远程服务或 npm 正式发版，npm 发布由独立发布流程触发）。

## Agent 真实构建自测结果

已使用构建产物 `node apps/cli/dist/main.js` 配合独立临时 `--state-dir` 在默认
`local` Swarm 下实测：

- `ipab fs ls` 成功列出根目录 `ipab` 节点（自动隐藏 v7 根元数据文件）；
- `ipab fs ls ipab/skills/types`
  成功列出类型绑定目录下的真实 UnixFS 链接、CID 与 Tsize；
- `pnpm --filter @ipab/cli lint-package`（`publint --strict`）通过。

## 用户亲手验收参考命令

```sh
node apps/cli/dist/main.js --state-dir <临时不存在目录> fs ls
node apps/cli/dist/main.js --state-dir <临时不存在目录> fs ls --all
node apps/cli/dist/main.js --state-dir <临时不存在目录> fs stat ipab/skills/global/ipab
```

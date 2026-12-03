# 部署交付物：Bundle 类型关联 Skill

## 交付状态

- 已合入 `origin/main`（实现提交
  `9f6a9d03e7990674839c5776d504d854b4c3109d`），内置
  `apps/cli/dist/builtins/skill.ipab.car` 已同步重建，全仓库
  `format-check`、`build`、`typecheck`、`lint`、`test-ci`、`lint-package`
  全部通过。
- 现有设备上的旧 `local` Swarm 无需自动迁移：缺少 `global/` 或 `types/`
  子目录时自动视为空列表，可按需手工迁移。

## Agent 真实构建自测结果

已使用构建产物 `node apps/cli/dist/main.js` 配合独立临时 `--state-dir` 在默认
`local` Swarm 跑通完整端到端流程：

1. `ipab skills list`：展示 seed `ipab/skills/global/ipab` 与 `Type Skills`
   分区；
2. `ipab skills set apps/cli/dist/builtins/skill.ipab.car --type builtin:node-app.v1`：原子写入
   `ipab/skills/types/<schemaCid>` 并返回新 HEAD；
3. `ipab skills show builtin:node-app.v1`：准确返回 Skill 名称、CID、路径与
   `description`；
4. `ipab fs ls ipab/skills/types`：验证底层 UnixFS 路径可见；
5. `ipab skills remove --type builtin:node-app.v1`：原子移除绑定并裁剪空父目录。

## 用户亲手验收参考命令

```sh
node apps/cli/dist/main.js --state-dir <临时不存在目录> skills list
node apps/cli/dist/main.js --state-dir <临时不存在目录> skills set apps/cli/dist/builtins/skill.ipab.car --type builtin:node-app.v1
node apps/cli/dist/main.js --state-dir <临时不存在目录> skills show builtin:node-app.v1
node apps/cli/dist/main.js --state-dir <临时不存在目录> skills remove --type builtin:node-app.v1
```

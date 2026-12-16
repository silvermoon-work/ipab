# 部署记录（Ledger）

> Idea：`202612160805b7a5`（alias：`swarm-bundle-discovery`）

## 部署内容（部署了哪些东西）

- **代码版本**：分支 `agents/swarm-bundle-discovery-feature`，实现 commit
  `371d669e`。
- **本地构建产物**：已完成
  `pnpm build`，生成全部 7 个内核包构建产物（`@ipab/bundle`、`@ipab/hub`、`@ipab/cli`
  等，入口 `apps/cli/dist/main.js`）。本次未向 npm
  registry 发布，未修改线上生产环境。
- **核心用户可见变更**：
  - 新建 Local / Hub Swarm 启用 `v: 8`
    四目录规范（`ipab/apps`、`ipab/bindings`、`ipab/skills`、`ipab/templates`），存量
    `v: 7` Swarm 零迁移兼容读写；
  - 新增 CLI `ipab app list|inspect|set|rm` 与增强
    `ipab binding list|resolve|inspect|set`；
  - 增强 MCP `app_list`、`app_resolve`、`app_associate`，新增
    `app_inspect`、`app_set`、`app_rm`、`binding_list`、`binding_inspect`；
  - 支持 `ipab.yaml` 可选 `discovery`
    静态元数据 sidecar（`resources/ipab-discovery.v1.json`，保持 `node-app.v1`
    CID 不变）。

## Agent 自测记录（验了哪些东西）

使用当前工作树新鲜构建的 `apps/cli/dist/main.js` 与独立隔离状态目录
`.cache/e2e-smoke-discovery/state`（不触碰日常
`AppData/Local/ipab`），实际完成 7 步端到端冒烟验证（测试结束后已停止隔离 Daemon
PID 18552 并彻底清理 `.cache/e2e-smoke-discovery`）：

1. `swarm status --json`：确认新建 Local Swarm 为 `rootVersion: 8`，四目录为
   `ipab/apps`、`ipab/bindings`、`ipab/skills`、`ipab/templates`。
2. 使用 `buildApp` 构建含
   `discovery: { mode: "editor", capabilities: ["read", "edit", "collaborate"], tags: ["notes", "markdown"] }`
   与带 `title`/`description` JSON Schema 的 `node-app.v1` App
   CAR（`bafybeiconl2shfrqld4lsdsv6jzrm6ci4frgmm6745xq5djwqrb7i2xrou`）。
3. `app set note-editor <car> --json`：成功登记至
   `ipab/apps/note-editor`，`discoveryStatus: "declared"`、`source: "apps"`。
4. `binding set <schemaCid> note-editor --json`：成功按 `ipab/apps/note-editor`
   名称完成默认绑定。
5. `app list --query markdown --json` 与
   `app inspect note-editor --json`：精准匹配返回可读标题、静态协作模式/标签、支持类型摘要且
   `source: "both"`。
6. `binding list --all --query markdown --json`、`binding resolve <schemaCid> --json`、`binding inspect <schemaCid> --json`：确认列表不内联完整 JSON
   Schema、详查返回完整 `bundleType.schema` 与 `defaultApp`/`candidateApps`。
7. `app rm note-editor --json` 后接 `binding list --json`：确认 `app rm` 返回
   `referencedByBindings` 与非空 `warning`，且默认绑定被保留并平滑降级为
   `source: "registry-only"`。

## 用户验收指引

建议在本工作树中执行以下快捷验收（使用 `--state-dir` 隔离，不影响日常环境）：

```powershell
# 1. 查看新命令帮助树
node apps\cli\dist\main.js --help
node apps\cli\dist\main.js app --help
node apps\cli\dist\main.js binding --help

# 2. 在隔离环境验证 v8 四目录与发现命令
node apps\cli\dist\main.js --state-dir .cache\manual-accept swarm status
node apps\cli\dist\main.js --state-dir .cache\manual-accept app list
node apps\cli\dist\main.js --state-dir .cache\manual-accept binding list --all

# 3. 验收完毕后清理隔离 Daemon
node apps\cli\dist\main.js daemon stop --state-dir .cache\manual-accept
```

验收通过后请回复确认接受 `deployment` 阶段，我将记录最终
`accept`（`authority: "user"`）并协助后续合入 `main`。

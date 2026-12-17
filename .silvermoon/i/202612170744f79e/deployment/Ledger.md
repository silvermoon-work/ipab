# 部署记录（Ledger）：普通 App 默认支持受限子会话嵌入

> Idea：`202612170744f79e`（`default-session-embed`）；阶段：`deployment`。

## 部署内容（部署了哪些东西）

- **交付 commit**：`c66b5adf7c2142eaf97bddedab84da3ffbf1a96e`（分支
  `agents/app-permission-declaration-update`，已同步至 `origin/main`）。
- **构建产物**：monorepo 全量 7 个包已完成本地构建（`pnpm build`），包含
  `@ipab/cli`（`apps/cli/dist/main.js`、`apps/cli/dist/app-authoring.js`）。
- **关键行为变化**：
  - 普通 App 默认具备受限 `scoped-app` 子会话嵌入能力，无需 `ipab.yaml` 顶层
    `capabilities: [session.embed]` 声明，也无需配置
    `IPAB_SESSION_EMBED_ALLOWLIST` 或重启 Daemon；
  - `ipab.yaml` 顶层 `capabilities`
    已移除并按未知字段拒绝（`discovery.capabilities` 保持不变）；
  - `app inspect` 结果移除 `embedCapability` 字段；
  - `builtin://console` 特权路径与 `scoped-app` 全部运行时安全约束保持不变。
- **回滚说明**：如需回滚，按标准 `git revert c66b5adf`
  即可恢复原双门禁逻辑（无持久化数据库 Schema 迁移）。

## Agent 自测记录（验了哪些东西）

1. **构建产物 CLI 与 authoring 冒烟（`D-02`）**：
   - 执行 `node apps/cli/dist/main.js --version` 返回 `0.1.0`；
   - 通过构建后的 `apps/cli/dist/app-authoring.js`（`buildApp`）验证含顶层
     `capabilities: [session.embed]` 的 `ipab.yaml`
     被明确拒绝（`ipab.yaml requires entry and an explicit resources array, with optional supportedSchemas, discovery, and app metadata overrides; unknown fields are not supported.`）。
2. **真实进程级默认嵌入 E2E（`TC-01` / `TC-13`）**：
   - 运行 `apps/cli/test/bundle-startup-perf.test.ts` 中 `TC-13`（无
     `IPAB_SESSION_EMBED_ALLOWLIST`、无
     `resources/ipab-capabilities.v1.json`），真实
     `DaemonService` + 真实父/子 Node 进程完成冷启动
     `openChannel("ipab.embed/v1")` → `embed_open` → `embed_rpc` → `save` →
     `retainedBundleCid` 回读与超时/吊销区分，全部通过。
3. **特权隔离与安全边界验证（`TC-03` / `TC-04` / `TC-05` / `TC-06`）**：
   - 运行
     `daemon-api.test.ts`、`daemon-embed-session.test.ts`、`daemon-embed-http.test.ts`、`daemon-static-assets.test.ts`、`daemon-static-content.test.ts`、`qa-track3-boundaries.test.ts`、`system-console.test.ts`，全部通过。
4. **文档与全仓残留清理检查**：
   - 全仓检索确认 `apps/`、`packages/`、`docs/`、`README.md`、`SECURITY.md`
     中无残留的
     `IPAB_SESSION_EMBED_ALLOWLIST`、`app-capabilities`、`resolveEmbedGrant`、`snapshotEmbedPolicy`
     生产代码或过时文档说明。

## 用户验收指引

1. 在本地使用任意包含嵌套 Bundle 的普通容器 App（无需设置
   `IPAB_SESSION_EMBED_ALLOWLIST`，也无需在 `ipab.yaml` 中写
   `capabilities: [session.embed]`），直接运行并触发子 App 嵌入，确认可正常挂载与交互。
2. 修改容器 App 重新构建产生新 CID 后，不重启 Daemon 直接再次运行，确认嵌入能力仍可直接工作。
3. （可选）检查 `ipab app inspect <cid> --json` 确认已无 `embedCapability`
   字段，且 `ipab.yaml` 含顶层 `capabilities` 时会给出清晰报错。
4. 验收通过后回复确认，我将为 `deployment` 追加 `authority: "user"` 的 `accept`
   事件并同步完成本 Idea 闭环。

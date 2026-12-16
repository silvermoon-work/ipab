# 实现记录（Ledger）

> Idea：`202612160805b7a5`（alias：`swarm-bundle-discovery`）

## 实现内容（做了哪些东西）

全部实现与文档变更已提交至分支 `agents/swarm-bundle-discovery-feature`，commit
`371d669e`（41 files changed, +8450 / -439）：

1. **Swarm `v: 8` 四目录规范与 `v: 7` 零迁移兼容**：
   - `packages/bundle/src/swarm-state-contract.ts`、`packages/bundle/src/swarm-state.ts`：升级
     `swarmRootType` 至
     `v: 8`（`appPath: "ipab/apps"`、`bindingPath: "ipab/bindings"`、`skillPath: "ipab/skills"`、`templatePath: "ipab/templates"`），保留
     `legacyV7SwarmRootType` / `legacyV7SwarmRootSchema`（原 CID
     `bafyreib25pe3dewn2qyfvm64b3uj2qopjl7cy7olizdzz3srsn6srjlbse` 不变），新增
     `parseSwarmRootState` 双版本联合解析与 `resolveSwarmRootPaths` 归一化。
   - `apps/hub/src/server.ts`：`initHub()` 初始化 `v: 8` Root Bundle，继续保护
     `entry.json` / `.bundle.yaml` / `.bundle-type.yaml`。
   - `apps/cli/src/swarm-meta.ts`、`apps/cli/src/swarm-fs-core.ts`、`apps/cli/src/swarm.ts`、`apps/cli/src/daemon-hub.ts`、`apps/cli/src/explorer-host.ts`：Local 与 Hub 统一支持
     `v: 8` 初始化与 `v: 7` 零迁移读写；修复 Hub 在线／离线优先解析 `entry.json`
     的元数据读取缺口；新增 `ipab/apps/<name>` 读写、CAS 与删除绑定引用告警。
2. **App 静态发现 Sidecar 与 Supported Schemas 块解码**：
   - `apps/cli/src/app-discovery.ts`、`apps/cli/src/app-authoring.ts`：支持
     `ipab.yaml` 可选顶层 `discovery` 编译产出
     `resources/ipab-discovery.v1.json`（≤ 8 KiB），保持 `node-app.v1` Schema
     CID 100% 不变。
   - `apps/cli/src/supported-schemas.ts`：新增 `readSupportedSchemaBlocks`
     解码完整 `BundleType`（`contentType` + JSON `schema`）。
3. **Daemon 统一只读 N:M 目录聚合器与 HTTP API**：
   - `apps/cli/src/swarm-directory.ts`：实现 App 视角与 Binding 视角 N:M 聚合、`source: "both" | "apps" | "registry-only"`
     归并去重、离线多词元 AND 关键词过滤与代码点稳定排序、渐进披露与离线／缺块降级（`metadataAvailable: false`）、两级有界内存 LRU 缓存及写后失效，严格零子进程派生。
   - `apps/cli/src/daemon-api.ts`、`apps/cli/src/daemon-client.ts`：新增
     `/v1/swarms/apps/{list,inspect,set,rm}` 与
     `/v1/swarms/bindings/{list,inspect}`，增强 `/v1/swarms/bindings/resolve`
     与按 `ipab/apps/<name>` 解析默认绑定。
4. **MCP 工具与 CLI 子命令**：
   - `apps/cli/src/daemon-mcp.ts`：增强
     `app_list`、`app_resolve`、`app_associate`，新增
     `app_inspect`、`app_set`、`app_rm`、`binding_list`、`binding_inspect`（Local 与 Hub 对称，只读工具标注
     `readOnlyHint: true`）。
   - `apps/cli/src/cli-spec.ts`、`apps/cli/src/cli.ts`：新增 L4
     `ipab app list|inspect|set|rm`，增强
     `ipab binding list|resolve|inspect|set` 与 `ipab swarm status` 路径展示。
5. **文档更新**：
   - `docs/reference.md`、`docs/open-app.md`、`README.md`：同步 `ipab app` /
     `ipab binding` 命令手册、JSON Schema `title`/`description` 推荐规范及
     `ipab.yaml` `discovery` 与 `@ipab/open-sdk` 跨仓衔接契约。

## 测试用例变更记录

- **新增**：
  - `apps/cli/test/app-discovery.test.ts`（覆盖 `UT-DISC-01`..`04`）
  - `apps/cli/test/swarm-directory.test.ts`（覆盖 `UT-AGG-01`..`12`）
  - `apps/cli/test/swarm-discovery-mcp.test.ts`（覆盖
    `UT-MCP-01`..`07`，含 Local 与 Hub 对称性）
  - `apps/cli/test/swarm-discovery-cli.test.ts`（覆盖 `UT-CLI-01`..`08`）
- **修改**：
  - `packages/bundle/test/swarm-state.test.ts`（新增 `UT-ROOT-01`..`03`）
  - `apps/hub/test/server.test.ts`（新增 `UT-ROOT-04`..`05`）
  - `packages/hub-protocol/test/unixfs.test.ts`（适配 `v: 8` `swarmRootType`）
  - `apps/cli/test/swarm-meta.test.ts`、`apps/cli/test/swarm.test.ts`、`apps/cli/test/daemon-hub.test.ts`（新增
    `UT-ROOT-06`..`08` 与 `UT-APPSTORE-01`..`04`）
  - `apps/cli/test/supported-schemas.test.ts`、`apps/cli/test/builtin-apps.test.ts`、`apps/cli/test/explorer-session.test.ts`、`apps/cli/test/local-swarm.test.ts`、`apps/cli/test/management.test.ts`、`apps/cli/test/commands-on-unixfs.test.ts`、`apps/cli/test/swarm-fs.test.ts`、`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`、`apps/cli/test/daemon-mcp-tools.test.ts`、`apps/cli/test/daemon-mcp-branches.test.ts`（适配
    `v: 8` 默认路径、L4 `app` 命令组与 46 个 MCP 工具）
- **删除**：无。
- **提交 commit**：`371d669e`（主实现）、`263ff6e1`（合并 `origin/main` 含
  `d86c603a`）、`c4fc2e26`（CLI 命名与 `parse()` 校验审阅微调）。

## 验证记录（验了哪些东西）

基于 commit `371d669e` 对应代码快照，实际执行并通过以下全量检查：

- `pnpm build`：7/7 包构建通过。
- `pnpm run check-static`：7/7 包 `publint --strict` + `typecheck` 全通过。
- `pnpm run lint`：全仓 `eslint . --max-warnings=0` 通过（0 errors, 0
  warnings）。
- `pnpm exec prettier --check packages apps docs README.md`：全部源码、测试与文档格式通过。
- `pnpm run test-ci`：全仓 7/7 包（`@ipab/app-protocol`、`@ipab/ipfs-store`、`@ipab/bundle`、`@ipab/bundle-builder`、`@ipab/hub-protocol`、`@ipab/hub`、`@ipab/cli`）全部单元测试／mock 测试通过（退出码
  `0`）。

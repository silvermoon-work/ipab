# 技术规格（补充设计）：核心包细节、测试清理与文档同步

本文档覆盖 `research-scope/Spec.md` 中未勾选的 3 个补充调研问题（问题 6–8）。

## 6. `packages/ipfs-store` 中的 Kubo 引用评估

经核查 `packages/ipfs-store/` 全部命中点：

- `src/configuration.ts` 与 `src/node.ts` 中的 `backend: "kubo"`
  逻辑是**显式拒绝旧 Kubo 后端配置的保护性报错**，而非 Kubo RPC 运行时实现。
- `scripts/build.mjs` 中的清理语句用于防止旧构建产物 `kubo.js` 残留。
- `test/node.test.ts` 验证上述保护性拒绝行为；`README.md` 明确说明不支持 Kubo
  RPC、仅支持本地 BlockStore 与 Gateway。

**决策**：`packages/ipfs-store`
当前行为已符合零 Kubo 原则，且作为已发布 npm 包（`0.1.0-rc.9`），保留其对旧
`backend: "kubo"` 的显式拒绝与回归测试是正向防护，无需破坏性修改。

## 7. `apps/cli/test/` 分类清理与覆盖率保障

### 7.1 A 类：整文件删除（纯旧 Kubo / Pivot / Scope Variable 测试）

1. `apps/cli/test/kubo.test.ts`
2. `apps/cli/test/kubo-release.test.ts`
3. `apps/cli/test/kubo-topology.test.ts`
4. `apps/cli/test/kubo-interruption.test.ts`
5. `apps/cli/test/kubo-pivot-e2e.test.ts`
6. `apps/cli/test/pivot-search.test.ts`
7. `apps/cli/test/pivot-service-e2e.test.ts`
8. `apps/cli/test/pointer-config.test.ts`

### 7.2 B 类：混合测试精细裁剪（删除旧协议用例，保留并加固 `local` / Hub / 通用用例）

- `apps/cli/test/doctor.test.ts`：删除托管 Kubo 安装/修复与旧 Scope/Pivot 检查用例，保留零 Kubo 诊断、权限、身份、Skill 与 JSON 报告用例。
- `apps/cli/test/management.test.ts`：删除 `pointers.service` /
  `pointers.apiKey` / 旧 `swarm approve` /
  Pivot 配置断言，补充已退役命令给出清晰迁移错误的断言。
- `apps/cli/test/swarm-workflow*.test.ts`（`swarm-workflow.test.ts`、`swarm-workflow-daemon.test.ts`、`swarm-workflow-membership.test.ts`、`swarm-workflow-catalog.test.ts`、`swarm-workflow-harness.ts`、`swarm-workflow-mocks.ts`）：清理依赖
  `ScopeClient`、Pivot Receipt、Kubo P2P listener 的 mock 与用例；保留并确保
  `local`
  Swarm、Bundle/Publication、模板/Skill 同步、Daemon 生命周期测试完整覆盖。
- `apps/cli/test/content-provider.test.ts`、`sources-unit.test.ts`、`daemon-api.test.ts`、`daemon-api-branches.test.ts`、`local-swarm.test.ts`：移除其中旧 Pivot/Scope 专属分支测试，保留全部通用、`local`
  与 Hub 测试。

### 7.3 C 类：保持完整并通过

- `hub-mvp.test.ts`、`hub-ui.test.ts`、`hub-ui-app/hub-ui-app.test.tsx`、`daemon-ui.test.ts`、`doctor-storage.test.ts`、`swarm.test.ts`、`swarm-fs.test.ts`、`system-console.test.ts`
  等。

### 7.4 覆盖率与门禁

- 清理后对受影响的每个 workspace 运行 `test-ci` 与
  `test-coverage`，确保四项覆盖率门槛全部通过，最终以根 `pnpm check` 验收。

## 8. 文档、Wiki 与 Skill 同步清理清单

- **直接移除**：
  - `docs/pointers-service.md`（旧 Scope/Variable 服务协议规范，已彻底退役）。
  - `wiki/config-variable.md`、`wiki/head-variable.md`、`wiki/profile-variable.md`、`wiki/approval-variable.md`、`wiki/approval.md`、`wiki/request.md`。
- **同步更新**：
  - `wiki/README.md`、`wiki/swarm.md`、`wiki/member.md`：移除旧 Variable /
    Pivot 导航与引用，保留有效核心概念。
  - `README.md`、`CONTRIBUTING.md`、`apps/cli/README.md`、`docs/onboarding.md`、`docs/swarm-networking.md`、`docs/reference.md`、`docs/local-swarm.md`、`docs/release-roadmap.md`、`docs/agent-project.md`、`bundles/swarm-explorer/README.md`、`skills/ipab/references/USAGE.md`：移除
    `variables-worker`、`cf-tools`、`pointers.service`、Scope
    Variable、Pivot、managed Kubo 的过时说明，确保与真实
    `local` + 自托管 Hub 能力一致。

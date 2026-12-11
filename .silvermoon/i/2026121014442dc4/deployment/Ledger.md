# 部署记录（Ledger）：退役 `variables-worker` 与清理 CLI 旧 P2P / Kubo / Scope Variable 路径

## 部署内容（部署了哪些东西）

- **目标分支与工作树**：本地分支 `agents/retire-variables-worker-cleanup`（位于
  `d:\Code\ipab.worktrees\retire-variables-worker-cleanup`，未擅自推送至远端，等待最终验收与合并决策）。
- **核心交付提交**：
  - `80defcf`：退役 `bundles/variables-worker`、`bundles/cf-tools`
    及 7 个旧 Kubo/Pivot Docker 用例，清理根级配置、`pnpm-lock.yaml` 与
    `release-validation.yaml`，解耦 `packages/testlab` 与
    `bundles/swarm-explorer`（净删 20,904 行）。
  - `c2863d6`：彻底移除 `apps/cli`
    中 9 个纯旧 Kubo/Pivot 源文件、10 个旧测试/mock 文件及各混合模块中的旧 Scope
    Variable / Pivot / managed Kubo 路径，保留完整 `local` Swarm 与自托管 Hub
    v1 能力（净删 31,790 行）。
  - `df26950`：移除已退役的 `docs/pointers-service.md` 与 6 篇旧 Variable
    Wiki 文档，同步更新
    `README.md`、`CONTRIBUTING.md`、`docs/release-roadmap.md`、`wiki/*` 与
    `skills/ipab/references/USAGE.md`。
- **回滚说明**：本变更尚未推送至远端或发布新 npm 版本；如需回退，可直接在本地重置分支至合并前基线
  `62b90f4`。

## Agent 自测记录（验了哪些东西）

1. **全仓门禁**：在提交 `df26950` 上运行根 `pnpm check`（含
   `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`），**退出码
   `0` 全部通过**。
2. **覆盖率与回归验证**：
   - `@ipab/bundle`（195 passed，96.31% / 93.09% / 96.75% /
     96.63%）、`@ipab/swarm-explorer`（59 passed，97.05% / 91.06% / 98.06% /
     98.99%）、`@ipab/test-shell-smoke`（2
     passed，100% 全满）四项覆盖率门槛全部通过。
   - `@ipab/cli` `test-ci` 618/618 全部通过（覆盖零 Kubo
     `doctor`、旧配置安全忽略、已退役命令迁移错误、`local` Swarm 与自托管 Hub
     v1 闭环）。
3. **真机 CLI 产物冒烟（`apps/cli/dist/main.js`）**：
   - `--json doctor` 仅包含
     `state`、`identity`、`swarm-registry`、`ipab-skill`，零 Kubo 检查项。
   - `--json swarm list`（规范状态目录）退出码 `0`，返回默认 `local`
     Swarm 并零 Kubo 启动后台 daemon。
   - `hub --help` 退出码 `0`，完整输出自托管 Hub 管理命令。
   - `swarm create` 退出码 `1`，明确提示旧 Scope/Pivot 模型已退役并指引使用
     `ipab hub` / `ipab swarm join` / `ipab swarm connect`。

## 用户验收指引

1. 在本工作树根目录 `d:\Code\ipab.worktrees\retire-variables-worker-cleanup`
   审阅提交历史：
   `git --no-pager log --oneline 62b90f4..HEAD`
2. 亲手验证构建后的真实零 Kubo CLI 行为：
   - `node apps\cli\dist\main.js --json doctor`（确认无 Kubo 检查项）
   - `node apps\cli\dist\main.js hub --help`（确认自托管 Hub 入口完整）
   - `node apps\cli\dist\main.js swarm create`（确认返回清晰 Hub 迁移提示与非零退出码）
3. 如需复验全仓门禁，可运行 `pnpm check`。
4. 验收满意后请明确回复同意接受 `deployment` 阶段，我将记录 `deployment` 的
   `accept`（`authority: "user"`），并按你的指示处理后续合并/推送。

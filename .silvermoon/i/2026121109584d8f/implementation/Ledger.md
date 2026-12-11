# 实现记录（Ledger）：IPAB CLI 命令体系重整与 OS 心智模型统一规划

> Idea ID：`2026121109584d8f`（`cli-command-redesign`）  
> 合并基线：`origin/main`（`a17743e7`，含 `daemon-remote-hub-swarms` 与
> `pnpm@12.29.0`）

## 实现内容（做了哪些东西）

1. **15 顶层入口表驱动命令体系与四阶段解析器**（`a51eecc7`、`55350129`、`1e0a83b4`）：
   - 新增 `apps/cli/src/cli-spec.ts` 作为 15 顶层入口（`fs`, `open`, `exec`,
     `session`, `mcp`, `swarm`, `binding`, `template`, `skill`, `bundle`,
     `store`, `profile`, `config`, `doctor`, `daemon`）与帮助文本单一数据源；
   - 重构 `apps/cli/src/cli.ts`
     实现全局选项（`--swarm`/`--json`/`--state-dir`/`--store-gateway`）前后置自由化、`exec`
     首位置参数截断透传、`binding set/rm` 多 `--swarm`、`open`/`exec` 前导 `/`
     本地路径优先消歧，彻底移除零历史债旧命令与死参数。
2. **FS 通用导出与命名空间归一**：
   - 新增 `apps/cli/src/fs-export.ts` 升级 `fs get`
     支持普通 UnixFS 目录/单文件（含
     `runs/.../output`）与 Bundle/Artifact 默认解包/`--raw`；收编
     `fs search`、`fs publish` 与 `fs cat --bytes`。
3. **运行态会话与归档历史统一及强杀**：
   - 新增 `apps/cli/src/process-kill.ts`，在 `daemon-session-registry.ts` /
     `daemon-api.ts` / `daemon-client.ts` 实现活跃 Session 与 `runs`
     表统一查询（`SessionStatus v2`
     8 状态映射）、`session show/view/call/close/kill/rm` 及跨平台进程树强杀。
4. **Swarm 与 Hub Client 归一（整合 `daemon-hub.ts`）**：
   - `hub` 管理命令并入
     `swarm member list|set|rm`、`swarm request list|approve|reject`、`swarm authority update`，补齐
     `swarm sync` 与 `swarm status` `.ipab/meta` 摘要，保持与 `origin/main` 的
     `daemon-hub.ts` 统一 Daemon 路由兼容。
5. **`builtin://` URI、取消特例 UI、移除 `pin` 与 `daemon` 生命周期控制**：
   - 新增 `apps/cli/src/builtin-uri.ts`，切换至
     `builtin://console`、`builtin://swarm-explorer`、`builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`；
   - 移除 `hub-ui.ts`、`hub-ui-html.ts`、`hub-ui-app/`、`pins.ts` 与
     `daemon-ui.ts` 静态控制台路由，在 `swarm.ts` 增加 `LOCAL_SWARM_HOLD_OWNER`
     保障无 `pin` 场景下 `store gc` 零误删；
   - 补齐 `daemon start | stop | restart | run | status`（`ensureDaemon` 切至
     `daemon run`，裸 `ipab daemon` 仅输出帮助）；
   - 完成 `binding`（含
     `resolve`）、`template`、`skill`（`skill rm [NAME] [--type SCHEMA]`、`skill sync --replace`）、`bundle assemble`、`ipab [--swarm S] profile`
     与 `daemon-mcp.ts` 对齐（移除 `fs_pin`、新增
     `session_kill`、`session_list(includeArchived)`、`builtin://`）。
6. **文档、内置 Skill 与跨包脚本同步**：
   - 同步更新
     `README.md`、`apps/cli/README.md`、`apps/hub/README.md`、`docs/*.md`、`skills/ipab/SKILL.md`、`skills/ipab/references/USAGE.md`（重建
     `skill.ipab.car`）、`bundles/*/scripts/build.mjs`、`bundles/template-viewer/`、`templates/{node,web-app}/`
     与 `scripts/package-smoke.mjs`。

## 测试用例变更记录

- **新增**：
  - `apps/cli/test/cli-redesign.test.ts`（覆盖 `I01`–`I41` 核心新契约）
  - `apps/cli/test/cli-redesign-coverage.test.ts`（覆盖
    `process-kill`、`fs-export`、`daemon-hub`、`hub-cli`、`binding resolve`、`session`
    边界分支）
- **修改**：
  - `apps/cli/test/` 下全部受影响测试文件迁移至 15 顶层入口、`builtin://`、无
    `pin`、`daemon run` 与统一 `session` 契约（含
    `cli-daemon-branches`、`daemon-api-branches`、`daemon-session-registry-branches`、`daemon-mcp-branches`、`daemon-mcp-shell`、`daemon-browser-host`、`daemon-hub`、`hub-mvp`、`local-swarm`、`skills-cli`、`templates`
    等）
  - `bundles/open-note/test/app.test.ts`、`bundles/template-viewer/test/browser.test.tsx`
- **删除**：
  - `apps/cli/test/pins.test.ts`、`apps/cli/test/hub-ui.test.ts`、`apps/cli/test/hub-ui-app/`（对应已移除的
    `pin` 与 `hub ui` 功能）
- **提交 commit**：`a51eecc7`（Wave 1–3 主体改造）、`55350129`（合并
  `origin/main` `a17743e7` 并整合 `daemon-hub.ts`）、`1e0a83b4`（Wave
  4 全量测试迁移、覆盖率补齐、bug 修复与 `bundles/*/scripts/build.mjs` 更新）

## 验证记录（验了哪些东西）

1. **包级验证（`@ipab/cli`）**：
   - `pnpm --filter @ipab/cli typecheck`：PASS（0 errors）
   - `pnpm --filter @ipab/cli lint` / `pnpm lint`（`--max-warnings=0`）：PASS（0
     errors, 0 warnings）
   - `pnpm --filter @ipab/cli test-coverage`：PASS（**84/84 测试文件，1086
     passed | 1 skipped**；覆盖率：Statements `94.31%`、Branches
     `90.19%`、Functions `91.67%`、Lines `94.88%`，全部达标 `>= 90%`）
2. **全仓库根检查（覆盖上述全部实现提交 `1e0a83b4`）**：
   - `pnpm check`（含 `format-check`、`turbo run build`
     全部 18 包、`check-static`、`lint`、`test-ci`
     全量覆盖率测试）：**PASS（exit code 0）**

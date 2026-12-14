# 补充设计：新版 System Console Bundle 构建与本机部署验收路径（RQ-08）

> **Idea ID**：`2026121401347cb2`（`console-us04-session-overview`）
>
> **状态**：`technical-spec` 补充设计，配套核心设计见 [Spec.md](./Spec.md)。

## RQ-08：新版 System Console Bundle 构建、`app.console.car` 打包与本机验收路径

### 1. 构建与打包流水线核对

当前仓库中 System Console 的构建与内置打包由两条串联脚本完成：

1. **Bundle 独立构建（`bundles/system-console/scripts/build.mjs`）**：
   - 调用 `@ipab/cli/devtools` 的 `prepareApp` 编译 `bundles/system-console`
     的服务端
     （`src/server/`）与 Web / MCP
     View 前端资源（`src/web/`、`src/shared/`），产出
     `bundles/system-console/dist/prepared-app/`；
   - 再调用 `apps/cli/dist/main.js bundle assemble` 将其打包为独立的
     `bundles/system-console/dist/app.car`（`--no-import --replace`）。
2. **CLI 内置打包（`apps/cli/scripts/build.mjs:100-124`）**：
   - 先执行 `tsc --project tsconfig.build.json` 编译 `apps/cli/src/` 至
     `apps/cli/dist/`；
   - 遍历 `apps/cli/dist/builtin-apps.js` 声明的 `builtinApps`（包含 `console`
     -> `bundles/system-console/`），调用 `buildApp` 生成并写入
     `apps/cli/dist/builtins/app.console.car`；
   - 随后调用
     `loadBuiltinApps`（`apps/cli/src/builtins.ts:40-108`）校验 CAR 根 CID、
     App Schema 与入口文件，确保内嵌包可被 Daemon 正常加载。

### 2. 精确内置 CID 授权约束（为何仅注入 `local` Swarm 无法直接获得宿主权限）

在 `apps/cli/src/system-console.ts` 中，`ConsoleGrant`
的签发与校验严格绑定当前运行
Daemon 进程加载的内置 `app.console.car` CID：

- **签发（`createConsoleGrant`，`system-console.ts:810-835`）**：
  将 `params.appCid` 与 `params.currentBuiltinConsoleCid`
  分别规范化为 CIDv1 后精确比对，
  不相等直接返回 `null`（不授予 `observe` / `close-session` 权限）。
- **校验（`SystemConsoleHost.assertAuthorized`，`system-console.ts:1100-1155`）**：
  每次 `query` / `closePreview` / `closeCommit` 调用都会重新校验：
  1. `grant.generation === this.ports.generation`（Daemon 重启即失效）；
  2. `this.ports.isRunActive(grant.runId)`；
  3. `CID.parse(grant.appCid).toV1()` 与 `this.ports.currentBuiltinConsoleCid()`
     （即 `daemon-api.ts:885` 的
     `this.builtins.appCids.get("console")`）精确一致。

**结论与边界**：

| 路径                                                   | 产出物                                   | 是否持有 `ConsoleGrant`                   | 适用场景                                                                                                                             |
| ------------------------------------------------------ | ---------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **路径 A：重编 `apps/cli` 更新内置 CAR 并重启 Daemon** | `apps/cli/dist/builtins/app.console.car` | **是**（CID 精确匹配）                    | 真实功能验收（Web UI 与 MCP Apps 均具备完整宿主观测与关闭权限）                                                                      |
| **路径 B：将构建 CAR 导入 / 发布至 `local` Swarm**     | `local` Swarm 中的新 Bundle CID          | **否**（除非与当前 Daemon 内置 CID 一致） | 产物分发、在 Files 视图中检视/分享 Bundle；若旧 Daemon 未更新内置 CAR，直接运行该 Swarm 副本会在所有宿主查询返回 `CONSOLE_FORBIDDEN` |

> 注：如果先完成路径 A（更新 `apps/cli/dist/builtins/app.console.car`
> 并重启 Daemon），
> 再将**同一份** `app.console.car` 导入 `local`
> Swarm，由于内容寻址 CID 完全一致，
> 该 CID 将同时满足内置 CID 校验与 `local` Swarm 可发现性。

### 3. 本机部署与双入口验收执行步骤

实现阶段完成代码与自动化测试后，按以下顺序执行本机部署与验收：

1. **构建新版 Console 与 CLI 内置包**：
   - 运行 `pnpm --filter @ipab/system-console build` 验证独立 Bundle 产物
     `bundles/system-console/dist/app.car`；
   - 运行 `pnpm --filter @ipab/cli build` 重新编译宿主扩展并生成新的
     `apps/cli/dist/builtins/app.console.car`。
2. **切换并重启本机 Daemon**：
   - 使用重建后的
     `apps/cli/dist/main.js`（或重新链接本地全局 CLI）停止旧 Daemon 并启动新
     Daemon，使 `this.builtins.appCids.get("console")` 切换到新版
     `app.console.car` CID，
     并刷新 `generation`。
3. **导入并发布产物至 `local` Swarm（满足用户交付与检视诉求）**：
   - 将新版 `apps/cli/dist/builtins/app.console.car` 导入本机存储并写入 `local`
     Swarm
     指定路径（例如 `ipab bundle import` +
     `ipab fs set`），记录输出的精确 CID 与路径，
     供用户在 Files 视图或跨会话核验产物。
4. **Web 与 MCP Apps 双入口真实验收**：
   - **Web 入口**：执行
     `ipab exec builtin://console`，核验 Sessions 列表（全部/进行中/需关注/已结束）、
     单行省略脱敏参数、详情键盘展开、双状态轴、成果引用复制、本地筛选与顶栏 Spotlight 隔离、
     窄屏无横向滚动、日志分页及受控关闭确认流。
   - **MCP Apps 入口**：通过 `session_exec({ app: "builtin://console" })`
     打开 MCP View，
     确认紧凑视口渲染、工具调用向后兼容及最小权限边界无回归。

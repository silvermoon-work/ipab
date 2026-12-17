# 部署记录（Ledger）：System Console 回归普通 App（`console-as-normal-app`）

> Idea：`202612171222c1f3`（`console-as-normal-app`）；阶段：`deployment`；验收方式：`consensus`（Agent 自测真实部署产物，由用户最终验收确认）。

## 部署内容（部署了哪些东西）

- **交付 commit**：`f6a37cfe5ede58614b355365ac874817248bb3e1`（工作树分支
  `console-builtin-reconsideration`）。
- **验证环境**：
  - 操作系统：`Microsoft Windows NT 10.0.26320.0`
  - Node.js：`v26.13.1`
  - pnpm：`12.29.0`
  - 构建产物：`apps/cli/dist/main.js`、`apps/hub/dist/main.js`
- **关键行为变化**：
  1. 彻底移除 `builtin://console` 入口（CLI `exec`/`fs get`/`app inspect` 与 MCP
     `session_exec`/`app_inspect` 均返回 `INVALID_BUILTIN_URI`
     并给出清晰迁移提示，退出码 `2`），`builtin://schema/*`（如
     `builtin://schema/node-app.v1`）保持完整可用。
  2. System Console 作为普通 `node-app.v1` App 安装在 `local` Swarm 的
     `ipab/apps/console`（通过
     `ipab app set console <car> --swarm local`），通过裸短名
     `ipab exec console` 启动。
  3. 宿主控制面特权严格锚定配置项 `console.cid`（与
     `IPAB_CONSOLE_CID`），与 App 名称 `console` 完全解耦；替换
     `ipab/apps/console` 指向普通 App 零提权（控制面 RPC 返回
     `CONSOLE_FORBIDDEN`），且 `ipab doctor` 主动检测 `console.cid` 与
     `ipab/apps/console` 的漂移。
  4. 单例复用由 App Bundle 内
     `resources/ipab-session.v1.json`（`{"version":1,"singleton":true}`）声明驱动，不再按名称或
     `console.cid` 硬编码。
  5. CLI 裸短名解析优先命中 `ipab/apps/<name>` 防止工作目录同名 `./console`
     劫持，未安装时受控回退本地目录；默认 Swarm 切至 Hub 时，裸
     `ipab exec console`（无显式 `--swarm`）按规范回退 `local` Swarm，显式
     `--swarm <hub>` 与目录检视命令 `ipab app inspect console`
     严格单 Swarm 不回退。
- **测试包说明（透明披露）**：
  - 未从互联网下载任何文件。在本地
    `D:\Code\ipab-apps\bundles\system-console\dist\app.car` 发现真实构建的
    `@ipab/system-console` 包（构建于 2026-12-16、`@ipab/cli@0.1.0-rc.25`，CID
    `bafybeihdyljxfvioedsxmokri2n3fbwm57unv4wejqmvhevukoibdowyfq`），其
    `ipab.yaml` 已声明 `session.singleton: true`，但旧版 CLI 构建时尚未产出
    `resources/ipab-session.v1.json`（实测重复 `exec console` 返回
    `reused: false`，顺带验证了单例复用严格以 `resources/ipab-session.v1.json`
    为准，而非按名称硬编码）。
  - 为完整验证真实 System Console 与单例复用，在隔离临时目录内解包该真实
    `@ipab/system-console` 并补齐
    `resources/ipab-session.v1.json`（`{"version":1,"singleton":true}\n`），使用本次新构建的
    `node apps/cli/dist/main.js bundle build` 打包生成真实单例版
    `app.console.singleton.car`（`<CONSOLE_CID>` =
    `bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye`，3,265,625 字节，18 个真实 System
    Console MCP 工具）；同时使用新构建 CLI 构造普通测试 App
    `other-app.car`（`<OTHER_CID>` =
    `bafybeiblkui5yc7hoobvukfx57my5wysjwilb7kcbfft6wfhwfk2buxpqi`，暴露 `ping`
    与调用 `globalThis.ipab.systemConsole.query({ kind: "overview" })` 的
    `probe_console_privilege` 工具）以及本地目录 `./console`
    Bundle（`<LOCAL_DIR_CID>` =
    `bafybeifur2lt63c22cnyu4mp4xi3cgqca554qhlxwhnrq7bdu32enjbdim`）。
- **回滚说明**：标准
  `git revert f6a37cfe`（以及相关实现提交）即可恢复；无破坏性数据库 Schema 迁移。

## Agent 自测记录（验了哪些东西）

全部 5 项端到端用例均在隔离目录 `%LOCALAPPDATA%\ipab-e2e-console-1ab53762`
下执行（所有 CLI 调用均显式传入 `--state-dir`，并隔离 `HOME` 与
`IPAB_HUB_OWNER_KEY_FILE`，清空
`IPAB_CONSOLE_CID`/`IPAB_SWARM`），**全程未触碰宿主默认 `%LOCALAPPDATA%\ipab` 或
`~/.ipab`**。

> 注：`ipab exec` 遵循首个位置参数 `APP`
> 后全量透传参数给目标 App 的语法约定，因此 CLI 选项须置于 `APP`
> 之前（`ipab exec --no-browser --json console`）。

### E2E-01：安装、授权、诊断、启动、控制面特权与单例复用（通过）

1. **安装至 `local` Swarm**：
   - 命令：`node apps/cli/dist/main.js --state-dir <stateDir> app set console <app.console.singleton.car> --swarm local --json`
   - 结果：退出码 `0`，`path: "ipab/apps/console"`，`<CONSOLE_CID>` =
     `bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye`，`app.name: "@ipab/system-console"`。
2. **列表可见**：
   - 命令：`node apps/cli/dist/main.js --state-dir <stateDir> app list --swarm local --json`
   - 结果：退出码 `0`，`console` 作为普通 App 出现在 `ipab/apps` 列表中。
3. **授权前 `doctor` 诊断**：
   - 命令：`node apps/cli/dist/main.js --state-dir <stateDir> doctor --json`
   - 结果：`system-console` 检查项 `status: "warning"`，明确指出
     `bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye`
     已安装但未配置 `console.cid`，引导执行
     `ipab config set console.cid bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye`。
4. **授权 `console.cid` 并复查 `doctor`**：
   - 命令：`ipab config set console.cid bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye --json`（退出码
     `0`）→ `ipab doctor --json`
   - 结果：`system-console` 检查项变为 `status: "ok"`，`guidance: ""`：
     ```json
     {
       "id": "system-console",
       "status": "ok",
       "message": "System Console (bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye) is installed at ipab/apps/console in the local Swarm, authorized via console.cid, and present in the local store.",
       "guidance": ""
     }
     ```
5. **首次启动与控制面特权验证**：
   - 命令：`ipab exec --no-browser --json console`
   - 结果：退出码 `0`，`<S1>` =
     `ed0218bd-6d44-473a-b301-e5b1e954a076`，`appCid === <CONSOLE_CID>`，`reused: false`，暴露 18 个 System
     Console 工具。
   - 启动普通测试会话 `<S_OTHER>` =
     `6689eabf-c9f3-44c0-beac-428f6e8e39cf`（`other-app.car`），通过 `<S1>`
     调用：
     - `ipab session call <S1> console_overview --json` → 退出码
       `0`，`isError: false`；
     - `ipab session call <S1> console_runs --args-file ... --json` → 退出码
       `0`，成功观测到 `<S1>` 与 `<S_OTHER>` 两个活跃会话；
     - `ipab session call <S1> console_close_preview`（签发一次性 ticket
       `vv0sihOdku6Insd8HZTMGdSn`）+ `console_close_commit` → 退出码
       `0`，`status: "completed"`、`negotiation.outcome: "exited_gracefully"`、`processExited: true`、`exitCode: 0`，成功经控制面优雅关闭
       `<S_OTHER>`。
6. **二次启动单例复用**：
   - 命令：`ipab exec --no-browser --json console`
   - 结果：退出码 `0`，`<S2>` =
     `ed0218bd-6d44-473a-b301-e5b1e954a076`（`<S2> === <S1>`），`reused: true`，`appCid === <CONSOLE_CID>`。

### E2E-02：`builtin://console` 全链路拒绝与 `builtin://schema/*` 保留（通过）

1. **CLI 拒绝 `builtin://console`**：
   - `ipab exec --no-browser --json builtin://console` → 退出码
     `2`，`code: "INVALID_BUILTIN_URI"`，提示改用
     `ipab/apps/<name>`、`ipab://`、CID 或本地路径（无
     `CONSOLE_NOT_CONFIGURED`）。
   - `ipab fs get builtin://console -o <tmp> --json` → 退出码
     `2`，`code: "INVALID_BUILTIN_URI"`。
   - `ipab app inspect builtin://console --json` → 退出码
     `2`，`code: "INVALID_BUILTIN_URI"`。
2. **CLI 保留 `builtin://schema/*`**：
   - `ipab fs get builtin://schema/node-app.v1 -o <tmp> --json` → 退出码
     `0`，成功导出 610 字节内核 Schema（`targetCid: "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm"`）。
3. **真实 MCP stdio 验证**：
   - 启动 `node apps/cli/dist/main.js --state-dir <stateDir> mcp`
     并通过 JSON-RPC stdio 交互：
     - `tools/list` 返回 53 个工具，`toolsMentioningBuiltinConsole: []`（无任何
       `builtin://console` 残留描述）；
     - `session_exec({ app: "builtin://console", openBrowser: false })` →
       `isError: true`，`structuredContent.code: "INVALID_BUILTIN_URI"`；
     - `app_inspect({ app: "builtin://console" })` →
       `isError: true`，`structuredContent.code: "INVALID_BUILTIN_URI"`。

### E2E-03：工作目录同名 `./console` 防劫持与受控回退（通过）

在包含合法本地目录 App `./console`（`<LOCAL_DIR_CID>` =
`bafybeifur2lt63c22cnyu4mp4xi3cgqca554qhlxwhnrq7bdu32enjbdim`，`name: "e2e-local-console-dir"`）的临时工作目录
`workdir` 中执行：

1. **已安装 `ipab/apps/console` 时不被 `./console` 劫持**：
   - `ipab app inspect console --json` → 退出码
     `0`，`cid === <CONSOLE_CID>`（`@ipab/system-console`）；
   - `ipab exec --no-browser --json console` → 退出码
     `0`，`appCid === <CONSOLE_CID>`，复用单例 `<S1>`（`reused: true`）。
2. **显式相对路径直达本地目录**：
   - `ipab app inspect ./console --json` → 退出码
     `0`，`cid === <LOCAL_DIR_CID>`（`e2e-local-console-dir`）。
3. **卸载 `ipab/apps/console` 后受控回退 `./console`**：
   - `ipab app rm console --swarm local --json` → 退出码 `0`；
   - `ipab app inspect console --json` → 退出码 `0`，回退命中
     `<LOCAL_DIR_CID>`；
   - `ipab exec --no-browser --json console` → 退出码 `0`，启动
     `<LOCAL_DIR_CID>`（会话
     `cfcc2180-13a9-4646-bc0a-0935a45f95fe`，验证后关闭）。
4. **两者均不存在时清晰报错并重新安装**：
   - 临时移走 `./console` 后执行 `ipab app inspect console --json` → 退出码
     `1`，`code: "NOT_FOUND"`，提示 `ipab app list` /
     `ipab app set console <source>` / `./console`；
   - 执行 `ipab app set console <CONSOLE_CID> --swarm local --json` → 退出码
     `0`，恢复安装。

### E2E-04：默认 Swarm 切至 Hub 后裸短名回退与显式 `--swarm` 严格边界（通过）

1. 使用构建产物 `apps/hub/dist/main.js`
   初始化并启动临时本地 Hub（`swarmId: "72e962891b1bdb84"`，监听
   `http://127.0.0.1:61389`，PID `44716`，未安装 `ipab/apps/console`）。
2. 通过
   `ipab swarm connect http://127.0.0.1:61389 --owner-key rBslhiG_HhSFJ3BhSnJV6bRX1Bu2wc5ymg9pITc1lBE --alias e2e-hub --json`（退出码
   `0`）接入并切换默认 Swarm：`ipab swarm use e2e-hub --json`（退出码 `0`）。
3. **裸短名回退 `local`**：`ipab exec --no-browser --json console`（无
   `--swarm`）→ 退出码 `0`，成功回退命中 `local` Swarm 的
   `ipab/apps/console`（`appCid === <CONSOLE_CID>`，`reused: true`，`sessionId === <S1>`）。
4. **显式 `--swarm`
   严格不回退**：`ipab exec --no-browser --json --swarm e2e-hub console`
   → 退出码 `1`，`code: "NOT_FOUND"`，不回退 `local`。
5. **目录命令严格单 Swarm 不跨 Swarm 回退**：`ipab app inspect console --json`（默认
   `e2e-hub`）→ 退出码 `1`，`code: "NOT_FOUND"`。
6. 切回默认 Swarm `ipab swarm use local --json`（退出码 `0`），按 PID `44716`
   停止临时 Hub 并确认进程已退出（`HUB_44716_RUNNING=False`）。

### E2E-05：替换 `ipab/apps/console` 指向普通 App 验证零提权与 `doctor` 漂移检测（通过）

> 旁路发现记录：在 E2E-01 同目录中执行 `console_close_commit` 会于 `--state-dir`
> 内生成 `console-operations.sqlite`，而既有代码 `apps/cli/src/state-storage.ts`
> 的 `files` 白名单尚未收录 `console-operations.sqlite`（仅收录了
> `console-diagnostics.sqlite`），导致后续同目录 `ipab doctor` 将 `state` 判为
> `invalid`（`system-console` 显示
> `not-checked`）。此问题为本次 Idea 范围之外的既有 `state-storage.ts`
> 白名单遗漏，建议后续单独立项修复。为无干扰验证 `doctor`
> 漂移检测与恢复，E2E-05 在干净隔离目录 `state-e2e05` 中完整复测全部步骤。

1. 保持 `console.cid = <CONSOLE_CID>`，执行
   `ipab app set console <other-app.car> --swarm local --replace --json`
   → 退出码 `0`，`ipab/apps/console` 更新为
   `<OTHER_CID>`（`bafybeiblkui5yc7hoobvukfx57my5wysjwilb7kcbfft6wfhwfk2buxpqi`）。
2. **漂移检测**：`ipab doctor --json` → `system-console` 返回
   `status: "warning"`：
   ```json
   {
     "id": "system-console",
     "status": "warning",
     "message": "Host privilege anchor console.cid (bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye) differs from local Swarm ipab/apps/console (bafybeiblkui5yc7hoobvukfx57my5wysjwilb7kcbfft6wfhwfk2buxpqi); running `ipab exec console` will launch without System Console privileges.",
     "guidance": "Align both references: either authorize the installed version with `ipab config set console.cid bafybeiblkui5yc7hoobvukfx57my5wysjwilb7kcbfft6wfhwfk2buxpqi` or update the alias with `ipab app set console bafybeic6gtzxe7xm7472pul6syfpscydcn35cchdcw4sk6d3b6wwztlzye --swarm local --replace`."
   }
   ```
3. **启动与零提权验证**：
   - `ipab exec --no-browser --json console` → 退出码
     `0`，启动普通 App（`sessionId: "e90afdc5-7cbf-41a6-aa50-22cf3d10dee5"`，`appCid === <OTHER_CID>`，`reused: false`）；
   - 普通工具 `ping` 正常工作（退出码 `0`，`isError: false`）；
   - 特权探测工具
     `ipab session call e90afdc5-7cbf-41a6-aa50-22cf3d10dee5 probe_console_privilege --json`
     → 退出码 `1`，`isError: true`，精确被宿主拦截返回 `CONSOLE_FORBIDDEN`：
     ```json
     {
       "privileged": false,
       "code": "CONSOLE_FORBIDDEN",
       "message": "Caller does not hold a System Console host capability grant."
     }
     ```
4. **恢复对齐**：关闭探测会话并执行
   `ipab app set console <CONSOLE_CID> --swarm local --replace --json`（退出码
   `0`）→ `ipab doctor --json` 中 `system-console` 重新变为
   `status: "ok"`、`guidance: ""`。

### 清理与环境卫生确认

- 已通过 `ipab --state-dir <dir> daemon stop --force` 停止全部临时 Daemon（PID
  `20108`、`36408`），并按精确 PID `44716` 终止临时 `ipab-hub`。
- 进程巡检确认 `REMAINING_E2E_PROCS=0`；临时目录
  `%LOCALAPPDATA%\ipab-e2e-console-1ab53762`
  已彻底删除（`E2E_ROOT_EXISTS=False`）；工作树仅更新本台账文档，宿主配置与生产 Daemon 零改动。

## 用户最终验收指引

1. **安装与授权 System Console**：在本地使用最新版 CLI（`apps/cli/dist/main.js`
   或已安装全局 `ipab`）安装您的 System Console `.car` 并授权：
   - `ipab app set console <app.console.car> --swarm local`
   - `ipab config set console.cid <CONSOLE_CID>`
   - 运行 `ipab doctor` 确认 `system-console` 检查项为 `ok`。
2. **启动与单例体验**：运行
   `ipab exec console`，确认 Console 浏览器界面正常打开并可查看本地会话／存储信息；再次运行
   `ipab exec console`（需 Console 包由新版 CLI 构建并包含
   `resources/ipab-session.v1.json`），确认复用同一单例会话。
3. **拒绝旧入口确认**：运行 `ipab exec builtin://console`，确认返回
   `INVALID_BUILTIN_URI` 与清晰的迁移提示（同时
   `ipab fs get builtin://schema/node-app.v1 -o ./tmp-schema` 仍可正常导出）。
4. **验收结论**：上述体验符合预期后，请明确回复验收通过，我将在 `events.jsonl`
   追加 `deployment` 的用户共识接受事件（`authority: "user"`）并收尾本 Idea。

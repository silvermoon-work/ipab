# 需求规格：System Console 回归普通 App（移除 `builtin://console` 与 `builtin://<app>`，支持裸 `<name>` 解析）

> Idea：`202612171222c1f3`；alias：`console-as-normal-app`。

## 问题背景

当前 IPAB 已完成多项架构演进，使 System Console 停留在 `builtin://console`
这一特殊内置位置失去合理性：

1. **System Console 已彻底解耦出 `@ipab/cli`**：`builtinApps`
   已为空数组（`[]`），Console（`app.console.car`）由
   `silvermoon-work/ipab-apps` 独立交付，不再随 CLI 打包；
2. **专属特例需求已被通用能力吸收**：Console 已在 `ipab.yaml`
   中自声明单例会话（`session: { singleton: true }`），普通 App 也已默认获得受限的
   `scoped-app` `session.embed` 能力；
3. **Swarm v8 已建立标准 App 目录体系**：`ipab/apps` 目录以及 CLI
   `ipab app list|inspect|set|rm`、MCP `app_list|app_inspect|app_set|app_rm`
   已完整覆盖应用的安装、发现、检视与移除。

在此背景下，继续保留 `builtin://console` 特殊定位与已成为空壳的
`builtin://<app>` 基础设施，不仅带来维护负担，还会造成“未内置的 App 为何仍属于
`builtin://` 命名空间”的语义混淆。同时，将 Console 回归 `ipab/apps`
普通 App 后，用户在各入口直接以裸短名（如
`console`）引用已安装 App 的体验需要统一打通。

## 目标与预期结果

1. **彻底移除 `builtin://console` 与 `builtin://<app>`
   基础设施（不保留兼容层）**：
   - 项目处于未发布阶段，优先保持设计整洁，不为 `builtin://console` 或任何
     `builtin://<app>` 保留向后兼容垫片；
   - `builtin://`
     URI 严格收敛为随包分发的内核 Schema（`builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`）；
   - 任何 `builtin://<app>` 引用（含
     `builtin://console`）均明确拒绝，并给出清晰引导，提示改用裸短名
     `<name>`（对应 `ipab/apps/<name>`）、`ipab://` URI、CID 或本地路径；
   - 清理全部未使用的内置 App 管道与废弃符号：包括
     `builtin-apps.ts`，`builtins.ts` 中的
     `loadBuiltinApps`、`resolveReservedBuiltinApp`、`appCids`、`reservedAppNames`、`defaults`、`apps`，`State.builtinApps()`
     /
     `State.builtinApp()`，`LocalBundleMetaResolver.builtinApps`，绑定检视/解析中的
     `builtinDefault`，以及 `BUILTIN_CONSOLE_URI`
     哨兵常量、`CONSOLE_NOT_CONFIGURED` 错误码等。
2. **Console 回归 `ipab/apps` 普通 App，同时严格保留本地宿主特权信任锚**：
   - Console 的安装、发现、列举、检视与启动与任意普通 App 完全一致，统一经由
     `ipab/apps/<name>` 完成（例如
     `ipab app set console ./app.console.car`、`ipab exec console`、`session_exec({ app: "console" })`）；
   - 宿主控制面特权（`daemon.observe`、`session.close`、`session.note.edit`、`privileged-console`
     级 `session.embed`）必须继续严格绑定到本地宿主配置（`console.cid` /
     `IPAB_CONSOLE_CID`）与规范 App CID 的精确匹配；
   - 绝不依据 `ipab/apps/console` 路径或名称授予特权，防止远程 Swarm 成员或 MCP
     Agent 通过 `app_set` 替换 `ipab/apps/console` 实现提权；
   - 移除 `BUILTIN_CONSOLE_URI` 哨兵后，继续基于规范 App
     CID 身份维持嵌入图防护（禁止普通 App 嵌入已配置的 Console
     CID，禁止 Console 自嵌入或成环嵌套）。
3. **全入口支持裸 `<name>` App 短名解析，优先命中 `ipab/apps/<name>`**：
   - 所有 App 引用入口（`ipab exec`、`session_exec`、`ipab open --app`、`session_open(app)`、`ipab app inspect`、`app_inspect`、`ipab binding set`、`app_associate`）直接支持裸
     `<name>`，不引入新的 URI Scheme；
   - 确立统一的解析优先级：
     1. 优先识别无歧义的显式形态：`ipab://`、`ipfs://`、精确 CID、显式本地路径（`./`、`../`、`.`、`..`、包含
        `/` 或 `\`、绝对路径，或 `*.car`）；
     2. 合法裸 App 短名（满足 `validateAppName`）→ **优先解析
        `ipab/apps/<name>`**；
     3. 仅当 `ipab/apps/<name>`
        未命中时，才回退到其他目标形态（例如 CLI 当前工作目录中存在的本地目录或其他路径形态；CLI 绝不可在 Daemon 检查
        `ipab/apps/<name>` 之前通过 `lstat` 提前将裸 `<name>` 改写为本地路径）。
4. **诊断、帮助文案、文档与 Agent Skill 同步对齐**：
   - 更新 `ipab doctor` 的 `system-console` 检查与修复引导、`cli-spec.ts`
     CLI 帮助文案、`daemon-mcp.ts` MCP 工具描述；
   - 更新
     `README.md`、`apps/cli/README.md`、`docs/agent-project.md`、`docs/reference.md`、`docs/open-app.md`
     与 `skills/ipab/references/USAGE.md`。

## 范围与非目标

- **包含**：
  - `apps/cli/src/` 中 `builtin://`
    命名空间收敛与内置 App 基础设施清理、Console 特权边界与嵌入图防护去哨兵改造、CLI 与 Daemon/MCP 统一裸
    `<name>` 解析实现、`ipab doctor` 检查调整以及 CLI help / MCP 描述同步；
  - `apps/cli/test/` 中既有测试清理更新与新增单测/集成/安全回归测试；
  - `README.md`、`apps/cli/README.md`、`docs/agent-project.md`、`docs/reference.md`、`docs/open-app.md`、`skills/ipab/references/USAGE.md`
    等文档与 Skill 更新。
- **非目标**：
  - 不引入新的 App URI Scheme（例如 `app://`）；
  - 不将 `ipab/apps/console` 名称或路径作为宿主特权信任来源，也不放宽
    `console.cid` / `IPAB_CONSOLE_CID` 的 CID 级授权校验；
  - 不移除或改变随包分发的内核 Schema（`builtin://schema/node-app.v1`、`builtin://schema/project-template.v1`）；
  - 不修改 `packages/app-protocol` 中的 App
    ABI/IPC 契约，也不改动外部 Console 源码仓（`silvermoon-work/ipab-apps`）；
  - 不为 `builtin://console`、`builtin://<app>`、`CONSOLE_NOT_CONFIGURED` 或
    `builtinDefault` 保留向后兼容层。

## 验收标准

1. 任何入口传入 `builtin://console` 或其他 `builtin://<app>`
   时均明确拒绝，并返回指向 `<name>`（`ipab/apps/<name>`）、`ipab://`
   URI、CID 或本地路径的清晰引导；`builtin://schema/node-app.v1` 与
   `builtin://schema/project-template.v1` 行为保持不变。
2. `builtin-apps.ts` 及
   `builtins.ts`、`state.ts`、`LocalBundleMetaResolver`、绑定检视/解析、Console 哨兵与错误码中所有废弃的内置 App 代码已彻底删除，不再残留
   `builtin://console`、`BUILTIN_CONSOLE_URI`、`CONSOLE_NOT_CONFIGURED`、`builtinDefault`
   等无用实现。
3. Console 可作为普通 App 安装至 `ipab/apps/console`（如
   `ipab app set console ./app.console.car`），并通过
   `ipab app list|inspect|rm`、`ipab exec console`、`session_exec({ app: "console" })`
   等标准流程完成发现、检视与启动。
4. 仅当启动的规范 App CID 精确匹配宿主本地配置的 `console.cid` /
   `IPAB_CONSOLE_CID` 时，才授予
   `daemon.observe`、`session.close`、`session.note.edit` 与
   `privileged-console` `session.embed` 特权；通过 `app_set` 将
   `ipab/apps/console`
   指向其他 CID 绝不可提权；普通 App 无法嵌入已配置的 Console
   CID，Console 无法自嵌入或成环嵌套。
5. 所有 App 引用入口（`ipab exec`、`session_exec`、`ipab open --app`、`session_open(app)`、`ipab app inspect`、`app_inspect`、`ipab binding set`、`app_associate`）均遵循统一解析顺序：显式形态最先，合法裸
   `<name>` 优先解析 `ipab/apps/<name>`（即使 CLI 当前目录存在同名目录也不得提前
   `lstat` 劫持），仅在 `ipab/apps/<name>` 未命中时按约定回退。
6. `ipab doctor`、CLI
   help、MCP 工具描述与目标文档/Skill 全部对齐更新，且仓库根级检查（typecheck、lint、format-check、test、build 等）全部通过。

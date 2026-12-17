# 测试范围：System Console 回归普通 App（移除 `builtin://console` 与 `builtin://<app>`，支持裸 `<name>` 解析）

> Idea：`202612171222c1f3`；alias：`console-as-normal-app`。

## 实现测试（自动化）

- **`builtin://` 命名空间收敛与废弃基础设施清理**
  - **`builtin-uri` 解析与校验**
    - `BU-01 保留内置 Schema URI`：`builtin://schema/node-app.v1` 与
      `builtin://schema/project-template.v1` 正常解析并映射到既有精确 CID。
    - `BU-02 拒绝 builtin://console`：`parseBuiltinUri("builtin://console")`
      抛出 `INVALID_BUILTIN_URI`，且错误信息明确引导改用裸
      `<name>`、`ipab://`、CID 或本地路径。
    - `BU-03 拒绝任意 builtin://<app>`：`builtin://notes`、`builtin://schema`、`builtin://app/foo`
      等非 schema URI 均抛出 `INVALID_BUILTIN_URI`。
    - `BU-04 builtins 仅暴露内核 Schema 块`：`builtinContent()`
      仅包含两个内核 Schema 块，不再暴露
      `apps`、`defaults`、`appCids`、`reservedAppNames`。
  - **全入口拒绝 `builtin://<app>` 与废弃字段移除**
    - `BU-05 启动与目录入口拒绝 builtin://<app>`：`ipab exec`、`session_exec`、`ipab open --app`、`session_open(app)`、`ipab app inspect`、`app_inspect`、`ipab app set`、`app_set`、`ipab binding set`、`binding_set`
      传入 `builtin://console` 或 `builtin://foo` 时均返回
      `INVALID_BUILTIN_URI`。
    - `BU-06 非 App 入口拒绝 builtin://<app>`：`fs get`、`bundle inspect`、`bundle build`、`session list --app`、`session rm --app`
      传入 `builtin://console` 时均返回
      `INVALID_BUILTIN_URI`，`fs get builtin://schema/node-app.v1`
      仍可正常导出内核 Schema。
    - `BU-07 绑定检视与解析不再返回 builtinDefault`：`binding inspect` 与
      `binding resolve` 的 JSON 与人类可读输出均不再包含 `builtinDefault` 字段或
      `(built-in default)` 文本。
- **统一 App 引用分类与全入口裸 `<name>` 解析**
  - **分类器与优先级边界**
    - `AR-01 显式形态优先于裸短名`：`ipab://`、`ipfs://<CID>`、精确 CID、`./name`、`../name`、`.`、`..`、绝对路径、含
      `/` 或 `\` 路径及大小写不敏感 `*.car`（如
      `app.console.car`）均按显式形态分类，不进入 `ipab/apps/<name>` 查询。
    - `AR-02 非法裸名拒绝`：不满足 `validateAppName`
      且非显式路径的输入（如含大写或非法字符的裸串）被明确拒绝。
  - **全入口裸 `<name>` 命中 `ipab/apps/<name>`**
    - `AR-03 启动入口裸短名解析`：`ipab exec <name>`、`session_exec({ app: "<name>" })`、`ipab open <target> --app <name>`、`session_open({ target, app: "<name>" })`
      均能解析 `<meta.appPath>/<name>` 并正确启动。
    - `AR-04 目录与绑定入口裸短名解析`：`ipab app inspect <name>`、`app_inspect({ app: "<name>" })`、`ipab binding set <schema> <name>`、`binding_set({ schemaCid, appRef: "<name>" })`
      均能解析 `ipab/apps/<name>`。
    - `AR-05 自定义 meta.appPath 适配`：当目标 Swarm 的 `meta.appPath`
      为非默认目录时，裸 `<name>` 正确按 `<meta.appPath>/<name>` 解析。
    - `AR-06 单例会话复用与裸短名兼容`：声明 `session.singleton: true`
      的 App 通过裸 `<name>` 重复 `exec` / `session_exec`
      时正确复用活跃或 detached 会话。
  - **防 CLI / Daemon cwd 劫持与受控回退**
    - `AR-07 CLI cwd 同名目录不劫持已安装 App`：CLI 当前目录存在 `./<name>`
      普通目录且目标 Swarm 已安装 `ipab/apps/<name>`
      时，`exec`、`open --app`、`app inspect`、`binding set` 均命中
      `ipab/apps/<name>` 而非本地目录。
    - `AR-08 Daemon cwd 同名目录不劫持或污染 MCP`：Daemon 进程工作目录存在
      `./<name>` 时，`SessionRegistry` 与 `DaemonService`
      既不劫持已安装 App，也不会在 `ipab/apps/<name>`
      未命中时通过 MCP 回退到 Daemon cwd。
    - `AR-09 CLI 未命中 ipab/apps/<name> 时回退 cwd 普通目录`：当
      `ipab/apps/<name>` 未安装且 CLI cwd 存在同名普通 Bundle 目录时，CLI 通过
      `appLocalFallbackPath` 成功回退到本地目录快照。
    - `AR-10 均未命中返回清晰 NOT_FOUND`：`ipab/apps/<name>`
      不存在且无有效本地目录回退时，返回 `NOT_FOUND` 并提示 `ipab app list` /
      `ipab app set` / `./<name>`。
- **Swarm 作用域与默认 Swarm 非 `local` 回退策略**
  - **目录／绑定入口严格单 Swarm**
    - `SW-01 目录与绑定入口不跨 Swarm 回退`：当 `swarm.default` 为远程 Hub
      Swarm 且 App 仅安装于 `local`
      Swarm 时，`app inspect`、`app_inspect`、`binding set`、`binding_set`
      严格返回 `NOT_FOUND`，不回退 `local`。
  - **启动入口显式与默认 Swarm 行为**
    - `SW-02 未显式 --swarm 时回退 local Swarm`：当 `swarm.default` 为远程 Hub
      Swarm 且未传 `--swarm`（或 MCP 未传
      `swarm`）时，`exec <name>`、`session_exec`、`open --app <name>`、`session_open(app)`
      在默认 Swarm 未命中后成功回退 `local` Swarm 的
      `ipab/apps/<name>`（含单例复用）。
    - `SW-03 默认 Swarm 优先于 local Swarm`：当默认 Hub Swarm 与 `local`
      Swarm 均安装了同名 `<name>` 且未传 `--swarm` 时，启动入口优先使用默认 Hub
      Swarm 的版本。
    - `SW-04 显式指定 Swarm 严格不回退`：传入 `--swarm <hub>` 或 MCP 传入
      `swarm: "<hub>"` 时，若 `<hub>` 中无 `ipab/apps/<name>` 直接报
      `NOT_FOUND`，绝不回退 `local` Swarm。
    - `SW-05 默认 Hub 故障不静默回退`：默认 Hub Swarm 返回非 `NOT_FOUND`
      的故障（如鉴权或网络错误）时，启动入口直接报错而不静默切到 `local` Swarm。
- **System Console 特权信任锚与去哨兵嵌入图防护**
  - **特权隔离与防提权**
    - `CS-01 匹配 console.cid 授予全部宿主特权`：通过
      `ipab/apps/console`、其他短名或直接按 CID 启动与 `console.cid` /
      `IPAB_CONSOLE_CID` 匹配的 App 时，授予
      `daemon.observe`、`session.close`、`session.note.edit` 与
      `privileged-console` `session.embed`。
    - `CS-02 未配置 console.cid 时作为普通 App 运行`：未配置 `console.cid`
      时，`ipab exec console` 启动普通无特权会话，`createConsoleGrant` 返回
      `null`；特权调用被 `CONSOLE_FORBIDDEN` 拒绝且错误文案引用 `console.cid`。
    - `CS-03 篡改 ipab/apps/console 绝不可提权`：将 `ipab/apps/console` 通过
      `app_set` 指向非 `console.cid` 的另一合法 App 后执行
      `ipab exec console`，会话不获得任何 Console 特权，`isConsoleSession` 为
      `false`。
  - **去哨兵嵌入图防护**
    - `CS-04 普通 App 禁止嵌入已配置 Console CID`：`resolveScopedTarget`
      拒绝普通 App 以 `console.cid` 为目标 App 创建嵌套会话（返回
      `EMBED_FORBIDDEN`）。
    - `CS-05 Console 禁止自嵌入与成环嵌套`：移除 `BUILTIN_CONSOLE_URI`
      后，`EmbedSessionManager` 基于私有 Console 身份 Symbol 阻断
      `Console → Console` 直接自嵌入与 `Console → AppA → Console` 间接成环（返回
      `EMBED_SELF_APP_FORBIDDEN` / `EMBED_CYCLE_DETECTED`）。
- **`ipab doctor` 诊断与 MCP／CLI 元数据对齐**
  - **`system-console` 检查矩阵**
    - `DR-01 未配置且未安装`：`console.cid` 未配置且 `local` Swarm 无
      `ipab/apps/console` 时返回 `warning`，引导使用
      `ipab app set console ./app.console.car --swarm local` 与
      `ipab config set console.cid <CID>`。
    - `DR-02 已安装但未配置 console.cid`：`local` Swarm 存在 `ipab/apps/console`
      但未配置 `console.cid` 时返回 `warning`，提示运行
      `ipab config set console.cid <installedCid>`。
    - `DR-03 已配置但本地 Store 缺块`：`console.cid` 对应根块缺失时返回
      `warning` 并提示重新安装。
    - `DR-04 已配置且与 local ipab/apps/console 一致`：返回 `ok`。
    - `DR-05 已配置但与 local ipab/apps/console 不一致`：返回 `warning`
      指出特权锚点与短名版本漂移及两种对齐命令。
    - `DR-06 已配置且有块但未注册短名`：返回 `ok` 并给出可选
      `ipab app set console <cid> --swarm local` 提示。
  - **CLI Help 与 MCP Schema 回归**
    - `DR-07 帮助文案与 MCP 描述无 builtin://<app> 残留`：`cli-spec.ts` 输出与
      `daemon-mcp.ts` 工具列表均不含 `builtin://console` 或
      `builtin://<app>`，且保留 `builtin://schema/*` 说明。

## 部署测试（端到端／手工）

- **真实 CLI + Daemon 全链路验证**
  - **System Console 安装、特权授权与启动**
    - `E2E-01 安装并运行真实 System Console CAR`：使用真实 `app.console.car`
      执行
      `ipab app set console ./app.console.car --swarm local`、`ipab config set console.cid <CID>`、`ipab doctor`
      与 `ipab exec console`，确认诊断
      `ok`、控制面查询与会话关闭特权正常、重复执行复用单例会话。
    - `E2E-02 验证 builtin://console 明确拒绝与引导`：通过真实 CLI 与 MCP 客户端调用
      `ipab exec builtin://console`、`ipab fs get builtin://console` 与
      `session_exec({ app: "builtin://console" })`，确认均返回
      `INVALID_BUILTIN_URI` 与清晰替代命令提示。
  - **跨目录与跨 Swarm 实战验证**
    - `E2E-03 本地同名目录防劫持实测`：在包含普通目录 `./console`
      的工作目录中运行 `ipab exec console` 与
      `ipab app inspect console`，确认优先命中 `ipab/apps/console`；移除
      `ipab/apps/console` 后确认回退本地目录或显式 `./console` 行为符合预期。
    - `E2E-04 切换默认 Swarm 至 Hub 后裸短名回退实测`：执行
      `ipab swarm use <hub>` 后分别运行 `ipab exec console`（无 `--swarm`，命中
      `local` 回退）与 `ipab exec --swarm <hub> console`（显式 `--swarm`，严格报
      `NOT_FOUND`）。
  - **特权防篡改实战验证**
    - `E2E-05 替换 ipab/apps/console 指向普通 App 验证零提权`：保持
      `console.cid` 指向合法 Console，执行
      `ipab app set console ./other-app.car --swarm local --replace` 后运行
      `ipab exec console`，确认启动的是普通 App 且无法访问任何宿主控制面能力。

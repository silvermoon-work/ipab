# 测试范围：Swarm Bundle 类型与 App 精准发现（N:M 双视角 + Swarm `v: 8` 四目录规范）

> Idea：`202612160805b7a5`（alias：`swarm-bundle-discovery`）

## 实现测试（自动化）

- **1. Swarm `v: 8` 四目录规范与 `v: 7` 零迁移兼容**
  - **`@ipab/bundle` Root State 契约**
    - `UT-ROOT-01`（`v: 8` 序列化与严格校验）：验证 `SwarmRootStateV8`
      默认四目录（`ipab/apps`、`ipab/bindings`、`ipab/skills`、`ipab/templates`）序列化及多余／缺失／越界字段拒绝。
    - `UT-ROOT-02`（`v: 7` Schema CID 不变性与联合解析）：验证
      `legacyV7SwarmRootSchema` canonical CID 保持不变，且 `parseSwarmRootState`
      同时接受 `v: 7` 与 `v: 8` 并拒绝未知版本。
    - `UT-ROOT-03`（`resolveSwarmRootPaths` 路径归一化）：验证 `v: 8`
      输出四目录且 `registryPath === bindingPath`，`v: 7` 将 `bindingPath`
      映射到 `registryPath` 并回退 `appPath` 为 `ipab/apps`。
  - **`@ipab/hub` 初始化与根文件保护**
    - `UT-ROOT-04`（Hub `v: 8` 初始化）：验证 `initHub` 创建包含 `v: 8`
      四目录规范的 `fsRootCid` Root Bundle。
    - `UT-ROOT-05`（Hub 受保护根文件不可覆盖）：验证用户写入
      `entry.json`、`.bundle.yaml`、`.bundle-type.yaml` 被拒绝。
  - **Local 与 Hub CLI 兼容及元数据透出**
    - `UT-ROOT-06`（新建 Local Swarm `v: 8` 行为）：验证新建 Local Swarm 写入
      `v: 8` Root Bundle，且 `swarm_meta` / `swarm status` 输出四目录与
      `rootVersion: 8`。
    - `UT-ROOT-07`（存量 `v: 7` Local Swarm 零迁移读写）：验证存量 `v: 7`
      Swarm 不改写 Root Bundle，绑定沿用其 `registryPath` 且 App 目录自动回退
      `ipab/apps`。
    - `UT-ROOT-08`（Hub 在线／离线 `entry.json` 元数据读取）：验证 `daemon-hub`
      在线与离线均优先解析 `fsRootCid` 的 `entry.json`（兼容 `v: 8` 与
      `v: 7`），仅在其缺失时回退 `.ipab/meta`。

- **2. App 静态发现 Sidecar（`resources/ipab-discovery.v1.json`）**
  - **构建校验与 `node-app.v1` 兼容**
    - `UT-DISC-01`（`node-app.v1` Schema
      CID 不变性）：验证引入静态发现 Sidecar 后 `node-app.v1` canonical CID 与
      `app.json` 严格校验保持 100% 不变。
    - `UT-DISC-02`（`ipab.yaml` `discovery` 校验与编译）：验证 `mode` /
      `capabilities` / `tags` / `summary`
      合法性校验、去重排序规范化、未知字段拒绝及确定性生成
      `resources/ipab-discovery.v1.json`。
    - `UT-DISC-03`（资源路径冲突检测）：验证 `buildApp` 拒绝 `config.resources`
      与 `resources/ipab-discovery.v1.json` 冲突。
  - **静态读取与降级**
    - `UT-DISC-04`（`readDiscoveryDeclaration` 三态解析）：验证合法文件返回
      `declared`、缺失返回 `missing`、损坏或超 8 KiB 返回
      `invalid`，且缺失／损坏不拉低 `metadataAvailable`。

- **3. `ipab/apps/<name>` 存储语义**
  - **命名与引用解析**
    - `UT-APPSTORE-01`（`appName` 校验与 `<APP>`
      解析优先级）：验证单段安全标识符规则（拒绝
      `/`、`:`、`..`、CIDv1 与 URI）以及 `builtin://` -> `ipab://` -> CID
      -> 本地路径 -> `ipab/apps/<name>` 解析顺序。
  - **写入校验、CAS 与删除警告**
    - `UT-APPSTORE-02`（`node-app.v1` 强校验）：验证 `app_set`
      仅接受通过校验的直连 `node-app.v1` App Bundle
      CID，拒绝 Artifact 外壳或非法 Bundle（`INVALID_APP_BUNDLE` / exitCode
      2）。
    - `UT-APPSTORE-03`（幂等、`--replace` 与 `--expect`
      CAS 控制）：验证同 CID 幂等 no-op、未传 `--replace`
      拒绝覆盖异 CID（exitCode 3）、`--expect` 冲突检测及 `--replace` 与
      `--expect` 互斥校验（exitCode 2）。
    - `UT-APPSTORE-04`（`app_rm` 绑定引用提示）：验证删除 `ipab/apps/<name>`
      不静默删除默认绑定，且仍被 `bindingPath/*` 引用时返回
      `referencedByBindings` 与明确 `warning`（支持 `--expect` CAS）。

- **4. Daemon N:M 目录聚合器（`swarm-directory`）**
  - **N:M 聚合、来源分类与去重**
    - `UT-AGG-01`（多对多关系完整聚合）：验证 1
      App 支持多类型与 1 类型被多 App 支持时，正确生成
      `defaultApp`、`candidateApps`、`supportedTypes` 与 `defaultForSchemas`。
    - `UT-AGG-02`（来源标识 `both` / `apps` /
      `registry-only`）：验证不同登记与绑定组合下的 `source`
      分类，以及仅存于存量绑定表的历史 App 归并为
      `registry-only`（`appName: null`）。
    - `UT-AGG-03`（多名称指向同 `appCid` 去重）：验证多个 `ipab/apps/<name>`
      指向同一 `appCid` 时按 `appCid` 去重，字典序首个为 `appName` 并保留全部
      `appNames`。
    - `UT-AGG-04`（Type Skill 关联与显示名回退）：验证
      `skillPath/types/<schemaCid>` 摘要联动、`schema` 元数据来源优先级及 `name`
      回退链（可读标题 -> `appName` -> `cid`）。
  - **关键词过滤与确定性排序**
    - `UT-AGG-05`（`query`
      离线多词元 AND 过滤）：验证空白分词、大小写不敏感、跨字段（App／支持类型／Type
      Skill）AND 匹配、空查询全量返回与 16 词元上限截断。
    - `UT-AGG-06`（代码点稳定排序）：验证 `app_list`、`binding_list` 与
      `candidateApps` 严格按规格优先级与代码点序稳定排序。
  - **渐进披露、离线降级与零子进程红线**
    - `UT-AGG-07`（渐进披露载荷边界）：验证列表级不内联完整 JSON Schema 与
      `SKILL.md` 正文且超 240 字符描述截断，详查级返回完整 `bundleType` /
      App 详情 / `getHint`。
    - `UT-AGG-08`（离线／缺块降级隔离）：验证部分 App 块不可用时保留条目并标注
      `metadataAvailable: false` 与
      `degradedReason: "BLOCKS_UNAVAILABLE"`，不阻断其他条目。
    - `UT-AGG-09`（残缺元数据平滑降级）：验证缺失／损坏
      `supported-schemas.car`、无 `title`/`description` 的 Schema、无 Type
      Skill 或 Skill 缺块时的隔离降级语义。
    - `UT-AGG-10`（纯静态零子进程保证）：验证聚合与发现链路只读执行，不派生任何 App 子进程且无写副作用。
  - **两级缓存与失效机制**
    - `UT-AGG-11`（Tier 1 缓存与缺块自愈）：验证不可变 CID 解码缓存仅缓存
      `metadataAvailable === true`，降级结果不入缓存并在补块／恢复在线后自动自愈。
    - `UT-AGG-12`（Tier 2 快照缓存、写后失效与
      `--refresh`）：验证同 Head 快照复用不同 `query`/`onlyBound`
      筛选，写入提交后缓存自动失效，`--refresh` 强制刷新 Head 并重建目录。

- **5. MCP Tools 接口契约**
  - **App 视角工具**
    - `UT-MCP-01`（`app_list`
      增强与向后兼容）：验证保留既有字段（`swarm`/`cid`/`supportedSchemas`/`associations`）并透出新增 N:M 与可读元数据，支持
      `query` 过滤。
    - `UT-MCP-02`（`app_inspect` 详查）：验证按 `appName`、`ipab://` URI 或
      `appCid` 返回完整 App 元数据、静态能力、支持类型与默认绑定状态。
    - `UT-MCP-03`（`app_set` 与 `app_rm`
      管理闭环）：验证通过 MCP 登记、CAS/`replace` 更新与移除 App（含
      `referencedByBindings` 与 `warning`）。
  - **Binding 视角与兼容工具**
    - `UT-MCP-04`（`binding_list` N:M 列表）：验证以 `schemaCid` 为主键返回
      `defaultApp`、`candidateApps` 与 `skill` 摘要，支持 `query` 与
      `onlyBound`（默认 `false`）且不内联完整 Schema。
    - `UT-MCP-05`（`binding_inspect` 渐进披露详查）：验证 `schemaCid` / `target`
      二选一校验（含 `builtin://schema/<name>`），返回完整解码
      `bundleType`、候选 App 与 `skill.getHint`。
    - `UT-MCP-06`（`app_resolve` 与 `app_associate` 兼容增强）：验证
      `app_resolve`
      兼容既有字段并增量返回可读摘要／候选集／Skill，`app_associate` 支持按
      `ipab/apps/<name>` 名称设置与移除绑定。
  - **跨后端与只读注解**
    - `UT-MCP-07`（Local / Hub 对称性与
      `readOnlyHint`）：验证全部只读发现工具标注 `readOnlyHint: true`，且 Local
      Swarm 与 Hub Swarm 行为对称。

- **6. CLI 子命令与向后兼容**
  - **`ipab app` 新增子命令组**
    - `UT-CLI-01`（`ipab app list`）：验证人类可读表格列、`-q/--query`
      过滤、`--refresh` 及 `--json` 与 Daemon API 同构。
    - `UT-CLI-02`（`ipab app inspect <APP>`）：验证名称、CID、`ipab://`
      URI 与本地路径／CAR 输入的人类详情输出与 `--json` 结构。
    - `UT-CLI-03`（`ipab app set` 与
      `ipab app rm`）：验证登记与删除输出、退出码（`2` 校验失败、`3`
      CAS 冲突）及 `app rm` 绑定引用 `Warning:` 提示。
  - **`ipab binding` 增强子命令组**
    - `UT-CLI-04`（`ipab binding list` 兼容与增强）：验证默认
      `onlyBound: true`、`--all` 展示未绑定候选类型、`-q/--query` 过滤，以及
      `--json` 保持 `{ swarms: [{ configUrl, items }] }` 与 `schemaCid`/`appCid`
      兼容。
    - `UT-CLI-05`（`ipab binding resolve`
      兼容增强）：验证保持既有参数与退出码语义，人类与 `--json`
      同步透出可读摘要、备选 App 与 Type Skill。
    - `UT-CLI-06`（`ipab binding inspect`）：验证支持
      `builtin://schema/<name>`、精确 `schemaCid` 与 Bundle 引用，输出完整 JSON
      Schema 与 `--json` 同构结果。
    - `UT-CLI-07`（`ipab binding set` 名称引用）：验证 `<APP>` 支持直接传入
      `ipab/apps/<NAME>` 名称并保留多 Swarm 批量绑定与 `--json` 兼容。
  - **帮助文案**
    - `UT-CLI-08`（`--help` 命令树与选项快照）：验证 L4 新增 `ipab app`
      命令组与增强后的 `ipab binding` 帮助文案准确一致。

## 部署测试（端到端／手工）

- **1. Local Swarm 端到端发现与协作冒烟**
  - **新建 `v: 8` Local Swarm 完整 N:M 发现流**
    - `E2E-LOCAL-01`（CLI 全链路发现与管理）：初始化 Local Swarm 确认 `v: 8`
      四目录，构建带 `discovery` 的 Editor/Viewer App，通过 `ipab app set`
      登记并用 `ipab binding set <schema> <appName>` 绑定默认 App，验证
      `ipab app list/inspect` 与 `ipab binding list --all/resolve/inspect`
      人类与 `--json` 输出。
    - `E2E-LOCAL-02`（MCP Agent 渐进披露闭环）：通过 MCP 客户端在同一 Local
      Swarm 依次执行 `app_list`、`binding_list`（带场景
      `query`）、`binding_inspect` 与
      `app_inspect`，确认无子进程派生且可精准定位默认／备选 App 与完整 Schema。
  - **存量 `v: 7` Local Swarm 兼容冒烟**
    - `E2E-LOCAL-03`（`v: 7` 零迁移升级兼容）：在既有
      `v: 7`（`ipab/registry`）Local Swarm 上执行
      `ipab app list`、`ipab binding list` 与
      `ipab app set`，确认历史绑定 App 以 `registry-only` 可见、原 Root
      Bundle 未被改写且新登记 App 写入 `ipab/apps`。

- **2. Hub Swarm 端到端协作与离线降级冒烟**
  - **在线多端同步与删除告警**
    - `E2E-HUB-01`（Hub `v: 8` 在线 CLI +
      MCP 闭环）：启动本地 Hub 实例，经 CLI/MCP 完成 App 登记、按名绑定、Type
      Skill 关联、关键词检索及 `app_rm` 引用告警验证。
  - **离线／缺块降级与自愈**
    - `E2E-HUB-02`（Hub 离线降级与 `--refresh`
      自愈）：在断网或本地缺失部分 App 块状态下执行 `app_list` /
      `binding_list`，确认条目保留且标注 `metadataAvailable: false`
      不崩溃；恢复 Hub 连接并执行 `--refresh` 后元数据自动恢复完整。

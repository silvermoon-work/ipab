---
name: ipab
description: >-
  IPAB（InterPlanetary Artifact Bench）是面向人与多个 Agents
  共同创作的内容寻址工作台。基于 L0 ipab-kernel（单机单树内容面与 Trust 权威）与
  L1 宿主壳（本地 UDS / Named Pipe 控制面），以不可变 Bundle
  承载文档、知识与应用，并提供 CLI 与 stdio MCP 控制接口。
license: MIT
compatibility: Requires the IPAB CLI.
---

# IPAB（0.3.0）

IPAB（**InterPlanetary Artifact
Bench**）是面向人与 Agents 共同创作的内容寻址工作台，采用 **L0 `ipab-kernel` +
L1 宿主壳** 双层架构：

- **L0 内容树与 Bundle（`ipab-kernel`）**：通过 `fs`、`bundle`、`app`、
  `binding` 管理单机单树内容、确定性 ABI §4.1 Content Bundle 与 Schema-to-App
  绑定；通过 `trust` 查询与评估 L0 Trust 权威裁决。
- **L1 宿主壳（本地 UDS / Windows Named Pipe 控制面 + `127.0.0.1:0` 本机 Web
  Host）**：通过 `host`、`service`、`open`、`exec`、`session`（含 `session wait`
  事件长轮询与版本 CAS `session note`）与 `mcp` 提供常驻服务编排、交互式 MCP
  Apps 浏览器 UI 托管、不可恢复终态活动会话治理与 stdio MCP 控制桥。

## 核心规则

- **本机 Web UI 与事件长轮询（Human-Agent 协作闭环）**：
  - `ipab open <target> --no-browser --json`（或设置 `IPAB_NO_BROWSER=1`）可静默
    拉起会话并返回 `activityId` 与本机
    `webUrl`（`http://127.0.0.1:<port>/a/<activityId>#v1.<hmac>`）；
    不带 `--no-browser` 时默认调用系统浏览器打开。远端 `--remote` 场景不签发本机
    `webUrl`。
  - **URL 保密原则**：`webUrl` 的 `#v1.<hmac>` 片段是本机能力令牌（Capability
    Token），不得写入公开日志、群聊或不受信任通道。
  - **事件长轮询循环**：Agent 使用
    `ipab session wait <activityId> --after-seq <N> --timeout <ms> --json`
    阻塞等
    待来自浏览器或宿主的事件，每次推进游标 `N = result.nextSeq`；当
    `result.terminated === true` 时立即退出循环。已进入终态（`stopped` /
    `terminated`）的 `activityId` 永不复用或恢复，再次打开同一目标会创建全新
    `activityId`。

- **系统应用生命周期（`app install` / `app upgrade` / `app rollback`）**：
  - `ipab app install [NAME... | --all] [--version SPEC] [--manifest-url URL | --manifest-file PATH] [--apply-bindings | --no-bindings] [--force-bindings] [--yes] [--dry-run] [--json]`
    与 `ipab app upgrade ... [--check]` 支持基于发布清单
    （`release-manifest.json`）安装/升级官方系统应用：整批预检通过前不发起任何
    写入或导入（`upgrade --check` 仅做只读预检，不下载 CAR、不落盘）；升级拒
    绝降级或同版本替换；在写入前完成 CAR SHA-256 与单根 CID 校验、Bundle 内
    `resources/system-app.json` 与清单元数据一致核验以及宿主
    `kernelAbiVersion` / `kernelVersion` / `l1ApiVersion` SemVer 范围兼容性检
    查；先在本地保留旧版 `.car` 并写入带作用域的 `intent` 收据
    （`<stateDir>/system-apps/receipts/<RECEIPT_ID>.json`），再按 CAS 写入
    `/ipab/apps/<NAME>` 与所有关联路由（含 `fallback` 与非推荐自定义键，绝不删
    除已下线推荐路由），并输出实际生效路由、新旧版本独立 Trust 状态及可执行
    后续命令。
  - `ipab app rollback NAME --receipt ID [--apply-bindings | --no-bindings] [--cleanup-added-bindings | --keep-added-bindings] [--yes] [--dry-run] [--json]`
    基于指定收据 ID 与保留的旧版 `.car`（或宿主内容库中已有块）离线回滚：严格
    校验作用域、当前注册 CID 与目标兼容性，始终使用收据记录的 `B` 作为 CAS
    期望值；仅对已证实的 `null -> B` 新增路由在单独确认后清理。
  - `ipab doctor --json` 在宿主已运行时附加只读、纯离线、信息性的
    `systemApps` 区块（内置 5 个官方系统应用清单以在全新宿主上给出安装引导，
    绝不发起公网请求，也不影响 `ready` 与退出码）。

- **直接路径绑定与 CAS 写入**：`ipab fs set PATH SOURCE_OR_CID` 支持本地文件、
  目录、`.car` 或已有 CID；覆写已有路径须传 `--expect OLD_CID`（精确路径
  CAS）或 `--replace`，亦可传 `--expected-head HEAD_CID` 校验树头（CAS 冲突
  返回 `CONFLICT` / 退出码 `3`）。
- **字面路径与 URI**：树路径、本地路径、MCP 字段及 Host JSON `target.path`
  按原文传递；命令行中用引号保护空格和 `#`。只有 `ipfs://` 子路径和 HTTP
  内容查询需要 percent-encoding：`%23` 表示 `#`，`%25` 表示 `%`，
  `%2520` 表示字面 `%20`，不等于空格的 `%20`。旧对象无需迁移；配套升级后
  重启 Host/Kernel 并重连 MCP。
- **全局选项**：`--state-dir PATH`（或环境变量 `IPAB_STATE_DIR`）、
  `--remote NAME`（与 `--state-dir` 互斥，指向已配置远端工作台）、`--json`
  （`fs cat` 与 `mcp` 除外）、`-h/--help`、`-V/--version`。
- **离线 Bundle 对比**：`ipab bundle diff BASE TARGET --json` 支持任意混用本地
  Bundle 根 CID、目录与 `.car`；不依赖运行中的 L1 Host，不修改输入或内容绑定。
  CID 仅从选定 `--state-dir` 读取，不联网或换库。比较完成（含无差异）退出 `0`，
  读取或校验失败退出 `1`，语法错误退出 `2`。
- **MCP 控制壳（`ipab mcp`）**：默认暴露全部 **25 个静态工具**（16 个 L1 控制
  工具 `host_status`、`service_*`、`session_*`、`trust_*` + 5 个 L0 内容/应用工
  具
  `app_list`、`fs_ls`、`fs_stat`、`fs_set`、`fs_get`、`fs_scope`、`fs_snapshot`、`fs_copy`、`fs_move`），并在 Host 具备
  `activityExpectedSessionId` 能力时自动桥接运行中 MCP App 的动态工具与
  `ui://` Resource（含 `list_changed` 变更通知）；客户端关闭 `stdin`（EOF）后自
  动清理并退出。
- **常见错误恢复**：
  - `TRUST_DENIED`：先用 `ipab trust evaluate APP_CID --json` 核查裁决，通过
    `ipab trust apply` 安装决策并按需执行 `ipab service authorize SERVICE_ID`。
  - `CONFLICT`（退出码 `3`）：先 `ipab fs stat PATH --json` 读取最新 CID，再
    携带新 `--expect` 或 `--replace` 重试。
  - `note_conflict`：先 `ipab session note get ACTIVITY_ID --json`（或
    `session_note_get`）读取最新 `version`，更新 `--expected-version` /
    `expectedVersion` 后重试。

详细命令、MCP 工具参数与错误恢复示例见[操作参考](references/USAGE.md)。

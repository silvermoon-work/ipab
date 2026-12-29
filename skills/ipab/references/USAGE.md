# IPAB 操作参考（0.3.0）

IPAB 0.3.0 采用 **L0 `ipab-kernel` + L1 宿主壳** 双层架构：

- **L0 内容树与 Bundle（`ipab-kernel`）**：`fs`、`bundle`、`app`、`binding`
- **L1 宿主、服务、会话与 Trust**：`host`、`service`、`session`（含
  `session note`）、`open`、`exec`、`trust`、`mcp`、`config`、`doctor`

## 全局选项与环境变量

```sh
ipab --version
ipab --help
ipab --state-dir /path/to/state doctor --json
```

- `--state-dir PATH`（或环境变量 `IPAB_STATE_DIR`）：指定本地状态目录（须为
  当前用户独占目录，与 `--remote` 互斥）。
- `--remote NAME`：指定已配置的远端工作台名称（与 `--state-dir` 互斥）。
- `--json`：输出机器可读 JSON（`fs cat` 与 `mcp` 保留 stdout 给原始字节流或
  MCP stdio 协议流，不支持 `--json`）。
- `-h, --help`：查看根帮助或任意命令组/子命令帮助。
- `-V, --version`：输出 CLI 版本号。

## 内容树与 Bundle（`fs` / `bundle`）

CLI 与 MCP 的树路径、绑定路径、本地输入／输出路径和 Host JSON 的
`target.path` 均保留字面 `#`、`%`；例如
`ipab fs stat '/demo/C#/%20literal.txt'`。
`ipfs://` 子路径按段转义；`C%23/%2520literal.txt` 指向字面 `%20`，而
`C%23/%20literal.txt` 指向空格开头的文件。HTTP File/CAR 的 `path` 参数将
整个绝对路径编码一次，`root=head` 或 CID 不可省略。
参见[编码对照与升级说明](https://github.com/silvermoon-work/ipab/blob/main/docs/reference.md#content-path-encoding)。

### 读写与导出内容树

```sh
ipab fs ls
ipab fs ls /docs --all --recursive --json
ipab fs stat /notes/readme.md --json
ipab fs cat /notes/readme.md
ipab fs cat /docs/guide --entry
ipab fs cat /notes/readme.md --offset 0 --bytes 4096 --raw
ipab fs get /docs/guide -o ./guide
ipab fs set /notes/readme.md ./readme.md --json
ipab fs set /docs/guide ./my-bundle --expect <OLD_CID> --json
ipab fs set /docs/guide ./my-bundle --replace --expected-head <HEAD_CID> --json
ipab fs rm /notes/readme.md --expect <OLD_CID> --json
```

- `fs set PATH SOURCE_OR_CID` 直接绑定本地文件、目录、`.car` 或已有 CID 到
  `PATH`（不能为 `/`）。
- 覆写已有路径必须传 `--expect OLD_CID`（路径当前精确 CID）或 `--replace`
  （二者互斥）；亦可附加 `--expected-head HEAD_CID` 校验树头。CAS 冲突返回
  `CONFLICT` 与退出码 `3`。
- `fs cat` 在目标为 Bundle 时支持 `--entry` 读取入口文件，支持 `--offset`、
  `--bytes`、`--raw`；不支持 `--json`。

### 构建、组装、检查与导入 Bundle

```sh
ipab bundle build ./my-bundle -o ./my-bundle.car --replace --json
ipab bundle build ./my-bundle --output-dir ./dist --json
ipab bundle assemble . --no-import --json
ipab bundle inspect ./my-bundle.car --json
ipab bundle inspect /docs/guide --json
ipab bundle diff ./before ./after.car --json
ipab bundle import ./my-bundle.car --json
```

- `bundle diff BASE TARGET` 比较旧版到新版，可混用本地 Bundle 根 CID、目录或单根
  `.car`，无需运行 L1 Host；使用 CID 时只访问 `--state-dir` 选定的本地库。
  默认展示 unified diff 或二进制字节数和 SHA-256；`--json` 返回
  `version: 1`、`baseCid`、`targetCid`、`added`、`removed`、`modified` 与
  `manifestChanges`。有无差异均退出 `0`，运行失败退出 `1`，语法错误退出 `2`。
- `bundle build` 按 `ipab-kernel` ABI §4.1 构建确定性 Content Bundle 或 Schema
  CAR。
- `bundle assemble` 基于 `ipab.build.yaml` 组装 CAR，默认导入 `ipab-kernel`
  （传 `--no-import` 仅生成本地 `.car`）。
- `bundle inspect` 输出中的校验状态（`validation.status`）含义：
  - `validated`：入口数据通过结构化解析且已按类型声明的 JSON Schema 校验通过；
  - `schema-absent`：入口数据（如 JSON/YAML）已通过结构化语法解析，但对应类型未声明
    JSON Schema 约束（属正常状态，并非报错）；
  - `unsupported`：该 MIME 类型无内置结构化解析器（如纯文本/Markdown），跳过
    Schema 校验。

## App 与 Schema 绑定（`app` / `binding`）

```sh
ipab app list --json
ipab app inspect md-editor --json
ipab app set md-editor ./md-editor.car --replace --json
ipab app rm md-editor --expect <OLD_CID> --json
ipab app install system-console --manifest-file ./release-manifest.json --apply-bindings --json
ipab app upgrade --all --check --manifest-url https://.../release-manifest.json --json
ipab app upgrade --all --manifest-url https://.../release-manifest.json --yes --json
ipab app rollback system-console --receipt rcpt_... --apply-bindings --json

ipab binding list --json
ipab binding inspect <SCHEMA_CID> --json
ipab binding set <SCHEMA_CID> md-editor --replace --json
ipab binding resolve /docs/guide --json
ipab binding rm <SCHEMA_CID> --expect <OLD_CID> --json
```

- `app` 管理 `/ipab/apps/<NAME>`；`binding` 管理 `/ipab/bindings/<SCHEMA_CID>`
  真实 DAG 链接。
- `app install` / `app upgrade` / `app rollback` 提供官方系统应用发布清单生命
  周期管理：
  - 支持 `NAME...` 或 `--all`、`--version SPEC`、`--manifest-url URL`、
    `--manifest-file PATH`、`--apply-bindings` / `--no-bindings`、
    `--force-bindings`、`--yes`、`--dry-run`（升级支持 `--check` 只读检查；
    回滚必须传 `--receipt ID`，并支持 `--cleanup-added-bindings` /
    `--keep-added-bindings`）。远端拉取强制仅允许 HTTPS（重定向白名单、禁用
    凭证转发并限制响应体大小）。
  - 整批预检通过前不写入或导入任何内容（CAR SHA-256、单根 CID、
    `resources/system-app.json` 一致性、宿主 `kernelAbiVersion`/
    `kernelVersion`/`l1ApiVersion` 兼容性、降级/同版本替换拦截）；写入前先本
    地保留旧版 `.car` 并持久化 `intent` 收据至
    `<stateDir>/system-apps/receipts/<RECEIPT_ID>.json`，
    全部绑定变更使用精确 CAS 保护并记录部分结果。

## L1 宿主、配置与诊断（`host` / `config` / `doctor`）

```sh
ipab doctor --json
ipab doctor --fix --json

ipab host run --trust-root ./root.jwk.json --init-trust
ipab host status --json
ipab host stop --json
ipab host service-spec --platform darwin --trust-root ./root.jwk.json --json

ipab config list --json
ipab config get bundle.outputDir --json
ipab config set bundle.outputDir dist --json
ipab config unset bundle.outputDir --json
```

- **首次冷启动与私有状态目录要求**：在 POSIX 平台（macOS / Linux）上，
  `--state-dir`（或 `IPAB_STATE_DIR`）指向的状态目录必须是当前用户独占的
  `0700` 私有目录（`chmod 0700 <STATE_DIR>`）。推荐冷启动顺序：先执行
  `ipab doctor --json` 检查环境（若目录尚不存在或权限过宽，运行
  `ipab doctor --fix --json` 自动创建并修复为 `0700`），再执行
  `ipab host run` 启动宿主，并用 `ipab host status --json` 确认就绪。由于
  `ipab-kernel` 按需拉起，空闲未运行时 `kernel-daemon` 检查项会报告为
  `ok`（`ipab-kernel is idle`）；仅当端点管道探测异常或协议不兼容时才报告
  `warning`。
- `ipab doctor --json` 当本地宿主已在运行时，会附加纯离线、只读且信息性的
  `systemApps` 字段（检查宿主已注册系统应用的 `resources/system-app.json` 兼容
  性、绑定漂移、Trust 状态及本地收据/历史 `.car` 完整性；宿主未运行或探针超时
  时自动跳过或标记错误，绝不发起公网请求，也不影响 `ready` 与退出码）。
- `host run` 在前台启动 L1 宿主壳，控制面仅监听本地 UDS / Windows Named Pipe，
  并默认在本机回环 `127.0.0.1:0` 启动独立 MCP Apps Web Host（`L1WebHost`）。
  支持 `--init-trust`、`--trust-root`、`--node-bin`、`--lease-ttl-ms`、
  `--max-bg-activities`、`--bg-idle-ttl-ms`、`--maintenance-interval-ms`。
  所有本地工作台命令（`fs`、`bundle inspect/import`、`app`、`binding`、
  `service`、`session`、`open`、`exec`、`trust` 及 `mcp`）均为纯连接模式，不会
  隐式拉起临时宿主机；宿主未运行时快速失败并返回 `HOST_NOT_RUNNING` 及可执行的
  `nextCommand`（离线命令
  `bundle build`、`bundle diff`、`bundle assemble --no-import`、
  `config`、`doctor`、`host service-spec`、`trust init` 不依赖运行中宿主）。
- 未托管的 `host stop` 异步触发优雅停机（立即返回
  `{ "stopping": true }`）；如需确认
  宿主与底层 `ipab-kernel` 已彻底退出，可随后执行 `ipab host status --json`
  验证返回 `HOST_NOT_RUNNING`。
- `host service-spec` 只读预览当前用户登录托管；`host service-install`
  注册并后台启动已初始化的工作台。`host service-status` 查看就绪，
  托管 `host stop` 等待退出并暂停本次登录，`host service-start` 恢复，
  `host service-uninstall` 移除注册并保留工作台数据。

## 常驻服务编排（`service`）

```sh
ipab service register indexer <APP_CID> --restart-policy always --contract-version 1 -- --watch
ipab service list --json
ipab service inspect indexer --json
ipab service authorize indexer --json
ipab service enable indexer --json
ipab service start indexer --json
ipab service stop indexer --json
ipab service restart indexer --json
ipab service update indexer --app-cid <NEW_CID> --restart-policy on-failure --json
ipab service disable indexer --json
ipab service reset-failed indexer --json
ipab service remove indexer --json
```

- 新注册的常驻服务默认禁用且停止；启动受 L0 Trust 双重闸门保护，需先通过
  `service authorize` 签发绑定当前 Trust epoch/barrier 的 launch grant，再通过
  `service enable` 启用开机自启。
- 触发熔断失败态后，排除根因再执行 `ipab service reset-failed SERVICE_ID`。

## 交互式会话与 Handoff Note（`open` / `exec` / `session`）

```sh
ipab open /docs/guide --app md-editor --no-browser --json
ipab exec md-editor --singleton --no-browser -- --mode=read

ipab session list --json          # active & attention-needing sessions (default)
ipab session list -a --json       # include cleanly stopped historical sessions
ipab session inspect <ACTIVITY_ID> --json
ipab session wait <ACTIVITY_ID> --after-seq 0 --timeout 30000 --json
ipab session request <ACTIVITY_ID> "ping" --timeout 10000 --json
ipab session notify <ACTIVITY_ID> "hello" --base64url --json
ipab session logs <ACTIVITY_ID> --offset 0 --limit 100 --json
ipab session suspend <ACTIVITY_ID> --json
ipab session kill <ACTIVITY_ID> --json

ipab session note get <ACTIVITY_ID> --json
ipab session note set <ACTIVITY_ID> "Ready for review" --expected-version 0 --operation-id op-1 --author agent-a --json
ipab session note set <ACTIVITY_ID> --clear --expected-version 1 --operation-id op-2 --json
ipab session note history <ACTIVITY_ID> --json
```

- `ipab open` / `exec` 在本机模式下会返回 `webUrl`（含 `#v1.<hmac>` 能力片段，
  请勿泄露到公共日志或外部通道），并在未指定 `--no-browser` 且未设置
  `IPAB_NO_BROWSER=1` 时自动唤起系统浏览器。
- `ipab session wait <ACTIVITY_ID> --after-seq <N> --timeout <ms> --json`
  以游标方式长轮询活动事件（浏览器提交的事件、宿主状态变更及终态事件）；每次循环
  更新 `--after-seq` 为 `nextSeq`，收到 `terminated: true` 时结束循环。
- `session suspend` 走 L0 `session.stop` 统一 5 秒优雅退出窗口；`session kill`
  走 `session.kill` 强制终止。进入终态的 `activityId` 不可恢复，重新 `open` 会
  分配新的 `activityId`。
- `session note set` 使用 `--expected-version` 进行版本 CAS 校验，配合
  `--operation-id` 保证幂等重试。

## L0 Trust 权威（`trust`）

### 本地开发单机自助快速上手（双终端）

适用于**本地开发单机工作台**（非生产/多机离线冷根场景）；冷根与热签私钥均保
存在 `<stateDir>/local-trust`，仅限本机操作，不支持 `--remote`。建议使用独立
的 `--state-dir` 隔离测试环境：

**终端 1：初始化本地密钥并前台启动带 Trust 的 Host**

```sh
# 1. 离线生成 Ed25519 冷根/热签密钥对与只读 root.jwk.json
ipab --state-dir ./tmp-trust-state trust init --json

# 2. 按 init 返回的 nextCommand 在前台启动启用了 L0 Trust 的 Host
ipab --state-dir ./tmp-trust-state host run --trust-root ./tmp-trust-state/local-trust/root.jwk.json --init-trust
```

**终端 2（使用同一
`--state-dir`）：注册设备、导入应用、批准、运行、撤销与再批准**

```sh
# 3. 安装单设备 roster（重复执行幂等返回 changed: false）
ipab --state-dir ./tmp-trust-state trust enroll --json

# 4. 导入 App CAR（记录返回的最终 CAR CID）并可选绑定名称
ipab --state-dir ./tmp-trust-state bundle import ./my-app.car --json
ipab --state-dir ./tmp-trust-state app set my-app <APP_CID>

# 5. 按最终 CAR CID 或已注册名称批准，并验证裁决与运行
ipab --state-dir ./tmp-trust-state trust approve <APP_CID_OR_NAME> --json
ipab --state-dir ./tmp-trust-state trust evaluate <APP_CID> --json
ipab --state-dir ./tmp-trust-state exec <APP_CID_OR_NAME> --json

# 6. 撤销信任（通过 trust.changed 实时中断运行中的活动），再次查裁决并重新批准
ipab --state-dir ./tmp-trust-state trust revoke <APP_CID_OR_NAME> --json
ipab --state-dir ./tmp-trust-state trust evaluate <APP_CID> --json
ipab --state-dir ./tmp-trust-state trust approve <APP_CID> --json
```

- **命令守卫与幂等性**：
  - `--init-trust` 必须与 `--trust-root <PATH>` 搭配使用；缺少 `--trust-root`
    时 `host run` 会直接返回 `INVALID_ARGUMENT`（退出码
    2）。
  - `trust enroll` / `trust approve` / `trust revoke` 仅连接已运行的本地 Host
    （不会隐式拉起宿主）；宿主未运行时保留 `HOST_NOT_RUNNING`，并在人类与
    `--json` 输出中提示同一 `--state-dir` 的 `--trust-root ... --init-trust`
    启动命令。
  - `trust approve` / `trust revoke` 在提交决策前持久化高水位 `counter`（失败留
    空洞不复用），提交后自动调用 `trustEvaluate` 复核 `trusted`。
- **本地开发限制与权限要求**：
  - 本模式将冷根私钥（`root.private.jwk.json`）与热签私钥（`hot.private.jwk.json`）
    同存于当前用户独占目录 `<stateDir>/local-trust`，仅适合本机单人开发调试；
    多机轮换或离线冷根签名请使用下方底层协议命令。
  - POSIX 权限要求目录 `0700`、私钥与 `counters.json` 为 `0600`、`root.jwk.json`
    为 `0400` 且无多余硬链接/符号链接；Windows 下要求受保护的当前用户独占 DACL。
- **常见故障与恢复步骤**：
  - `HOST_NOT_RUNNING` / `TRUST_UNAVAILABLE`：按错误提示中的 `nextCommand`，用同
    一 `--state-dir` 与
    `--trust-root <STATE_DIR>/local-trust/root.jwk.json --init-trust`
    启动或重启 Host。
  - `LOCAL_TRUST_ALREADY_EXISTS`：`<stateDir>/local-trust`
    已存在，CLI 拒绝覆盖；
    如需全新测试请换用新的 `--state-dir`，或确认无重要密钥后手动删除该目录。
  - `LOCAL_TRUST_ROOT_MISMATCH` /
    `LOCAL_TRUST_ROSTER_CONFLICT`：运行中 Host 的根
    或 roster 与本地密钥库不一致；请核对是否混用了不同的 `--state-dir` 或
    `--trust-root`，必要时停掉旧 Host 并以匹配目录重启。
  - `LOCAL_TRUST_BUSY`：存在并发的 `trust approve` / `trust revoke` 持有
    `decision.lock`；等待其完成后重试（若前序进程异常崩溃遗留锁文件，确认无活跃
    CLI 进程后手动移除 `decision.lock`）。

### 底层 Trust 协议命令（生产 / 多机 / 远端）

```sh
ipab trust inspect --json
ipab trust evaluate <APP_CID> --device-id <DEVICE_ID> --json
ipab trust list <APP_CID> --after <CURSOR> --limit 50 --json
ipab trust install ./roster.jws --json
ipab trust apply ./approve-app.jws --json
```

- `trust install` 安装冷根签名的 roster JWS；`trust apply` 应用热钥签名的
  approve/revoke 决策 JWS。L1 通过 `trust.changed` SSE 实时止损失信应用。
- **`--trust-root` 只读 Ed25519 公钥 JWK 准备**：启用 L0 Trust 权威时，须向
  `ipab host run --trust-root <PATH>` 传入仅含公钥字段的 Ed25519 JWK 文件
  （`{"kty":"OKP","crv":"Ed25519","x":"<base64url-public-key>"}`，不含私钥字段
  `d`），且该文件必须为当前用户独占的只读普通文件（POSIX 下执行
  `chmod 0400 <PATH>`，且不能存在额外硬链接）。未配置 `--trust-root` 时，
  `host_status` 会如实返回 `trustUnavailable: true`，且 `trust` 查询返回
  `trust.unavailable`（HTTP 503）。

## MCP 控制桥（`ipab mcp`）

运行 `ipab mcp` 启动基于本地 L1 IPC 的 stdio MCP 控制壳（不支持 `--json`）。
`ipab mcp` 默认暴露全部 **25 个静态工具**（16 个 L1 控制工具 + 9 个
内容/应用工具
`app_list`、`fs_ls`、`fs_stat`、`fs_set`、`fs_get`、`fs_scope`、`fs_snapshot`、`fs_copy`、`fs_move`），并在运行中
的 Host 声明 `capabilities.activityExpectedSessionId: true` 时自动发现并桥接活跃
MCP App 会话的工具与 `ui://` Resource：

- **stdio 客户端接入与退出**：在 MCP 客户端中以命令
  `ipab --state-dir /path/to/state mcp`（或设置环境变量 `IPAB_STATE_DIR` 后运行
  `ipab mcp`）接入；stdout 专用于 MCP JSON-RPC 帧流。`ipab mcp` 仅连接已运行的
  L1 宿主（或显式 `--remote` Gateway），不会隐式拉起临时宿主机；若目标
  `--state-dir` 未运行宿主，启动即快速失败并仅在 `stderr` 输出
  `HOST_NOT_RUNNING` 与启动命令（保持 `stdout` 零污染）。多个并发 `ipab mcp`
  客户端可无锁竞争地共享同一运行中宿主；客户端断开并关闭 `stdin`（EOF）后，
  `ipab mcp` 会自动关闭传输、停止后台轮询并以退出码 `0` 退出，不会停止常驻宿主。
- **动态 MCP App 桥接（Tools & UI Resources）**：
  - `session_open` 启动或复用交互式 App 后，`ipab mcp` 通过 L1 ABI 自动对运行
    中的 MCP App 执行 `initialize` / `tools/list` / `resources/list` 发现，并在
    返回结果中附带 `bridge` 摘要字段（`supported`、`status`、`toolCount`、
    `resourceCount`、`reason`）。
  - 动态工具按会话代次绑定为 `ipab_<token>_<seq>_<shortName>`（`<= 64` 字符），
    `ui://` Resource 映射为 `ui://ipab-<token>/<seq>/index.html`，工具元数据中的
    `_meta.ui.resourceUri` 与 `_meta["ui/resourceUri"]` 会同步改写。HTML UI
    Resource 通过受限 `srcdoc` 沙箱中继回调，仅允许放行同会话代次已映射的工具与
    资源。
  - 会话挂起、强杀或异常退出时立即撤下对应工具与资源，并推送
    `notifications/tools/list_changed` 与
    `notifications/resources/list_changed`；调用已失效代次的旧工具/资源将返回
    `SESSION_UNAVAILABLE`。若连接的旧版 Host/Gateway 未声明
    `activityExpectedSessionId`，动态桥接优雅降级为跳过并保留静态工具正常可用。

| 工具名                 | 作用域 | 关键参数                                                                               | 说明                                                           |
| ---------------------- | ------ | -------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `host_status`          | L1     | 无                                                                                     | 查询 L1 宿主壳、能力声明与 L0 Watchdog 状态                    |
| `service_list`         | L1     | 无                                                                                     | 列出已注册常驻服务及运行态                                     |
| `service_inspect`      | L1     | `serviceId`                                                                            | 查看单个常驻服务详情与 grant                                   |
| `service_authorize`    | L1     | `serviceId`                                                                            | 为服务签发绑定当前 Trust 的新 grant                            |
| `service_start`        | L1     | `serviceId`                                                                            | 启动常驻服务（强制 Trust 双重校验）                            |
| `service_stop`         | L1     | `serviceId`                                                                            | 通过 5s `session.stop` 停止服务                                |
| `session_list`         | L1     | 无                                                                                     | 列出交互式活动与活跃租约                                       |
| `session_inspect`      | L1     | `activityId`                                                                           | 查看单个活动详情                                               |
| `session_open`         | L1     | `appCid`, 可选 `targetId`/`singleton`/`forceNew`/`participantId`/`argv`                | 打开或复用交互式活动会话，并返回 `bridge` 发现摘要             |
| `session_suspend`      | L1     | `activityId`                                                                           | 通过 L0 `session.stop` 挂起活动并立即撤下动态桥接              |
| `session_kill`         | L1     | `activityId`                                                                           | 通过 L0 `session.kill` 强杀活动并立即撤下动态桥接              |
| `session_note_get`     | L1     | `activityId`                                                                           | 读取活动当前版本 Handoff Note                                  |
| `session_note_set`     | L1     | `activityId`, `expectedVersion`, `text`（可 `null`）, `operationId`, 可选 `author`     | 版本 CAS 原子更新或清空 Handoff Note                           |
| `session_note_history` | L1     | `activityId`                                                                           | 读取追加式 Handoff Note 历史                                   |
| `trust_inspect`        | L1     | 无                                                                                     | 查看 L0 Trust 权威状态                                         |
| `trust_evaluate`       | L1     | `appCid`, 可选 `deviceId`                                                              | 评估本机对 `appCid` 的 L0 Trust 裁决                           |
| `app_list`             | L0     | 无                                                                                     | 列出 `/ipab/apps` 下已注册的应用及 CID                         |
| `fs_ls`                | L0     | 可选 `target`/`all`/`recursive`/`space`                                                | 列出内容树目录条目                                             |
| `fs_stat`              | L0     | 可选 `target`/`space`                                                                  | 查看单个文件、目录、Bundle 或 CID 元数据                       |
| `fs_set`               | L0     | `path`, `source`, 可选 `expect`/`replace`/`space`/`fromSpace`/`expectedHead`           | 将内容绑定到树路径（支持 CAS）；禁止私有来源直接绑定到共享空间 |
| `fs_get`               | L0     | `target`, `output`, 可选 `space`/`car`                                                 | 导出到本地；私有导出副本脱离保护                               |
| `fs_scope`             | L1     | `path`, 可选 `space`                                                                   | 本机查询路径空间及继承边界，不检查存在性                       |
| `fs_snapshot`          | L0     | 可选 `space`                                                                           | 读取所选树头与游标                                             |
| `fs_copy`              | L1     | `source`, `destination`, `fromSpace`, `toSpace`, 可选 `expect`/`expectedHead`/`expose` | 本机复制；私有到共享必须明确 `expose`                          |
| `fs_move`              | L1     | `source`, `destination`, `fromSpace`, `toSpace`, 可选 `expect`/`expectedHead`          | 本机同域原子移动                                               |

## 常见错误码与恢复指引

| 错误码 / 退出码                  | 常见原因                                                                             | 恢复步骤                                                                                                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRUST_DENIED`                   | 应用未获 L0 Trust 批准、已被吊销或 launch grant 过期                                 | 执行 `ipab trust evaluate <APP_CID> --json`（或 MCP `trust_evaluate`）核查裁决；按需用 `ipab trust apply` 安装决策，常驻服务再执行 `ipab service authorize <SERVICE_ID>`（或 `service_authorize`）。 |
| `CONFLICT` / 退出码 `3`          | `fs set`/`fs rm`/`app set`/`binding set` 的 `--expect` 或 `--expected-head` CAS 失配 | 先用 `ipab fs stat <PATH> --json` 获取当前真实 CID 或树头，再携带最新 `--expect` 或显式 `--replace` 重试。                                                                                           |
| `note_conflict`                  | `session note set` / `session_note_set` 的 `expectedVersion` 落后于当前版本          | 先调用 `ipab session note get <ACTIVITY_ID> --json`（或 `session_note_get`）读取最新 `version`，合并内容后使用新版本号与新 `operationId` 重试。                                                      |
| `HOST_NOT_RUNNING`               | 目标 `--state-dir` 未运行 L1 宿主壳                                                  | 先执行 `ipab host run` 启动宿主，再通过 `ipab host status --json` 确认就绪。                                                                                                                         |
| 退出码 `2`（`INVALID_ARGUMENT`） | 未知命令/选项、缺少位置参数或对不支持 `--json` 的命令传入 `--json`                   | 运行 `ipab <COMMAND> --help` 核对参数与选项。                                                                                                                                                        |

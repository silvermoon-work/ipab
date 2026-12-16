# 需求规格：基于 SQLite 的 `session.embed` 动态授权管理（免重启 Daemon）

> Idea：`202612161342fa44`；alias：`dynamic-embed-allowlist`。
> 前置基础：Idea `20261215092125f4`（`open-app-session-embed`，已交付 App 顶层
> `capabilities: [session.embed]` 声明与宿主 `IPAB_SESSION_EMBED_ALLOWLIST`
> 双门禁）。

## 问题背景

当前 `apps/cli/src/daemon-api.ts` 在 `DaemonService` 构造时通过
`snapshotEmbedPolicy(env)` 将 `IPAB_SESSION_EMBED_ALLOWLIST` 环境变量冻结为
`this.embedPolicy` 快照。每次新增、更新或撤销普通第三方 Open App 的
`session.embed` 核准 CID（例如开发/验收容器型 App 重新构建产生新 App CID
时），都必须重启正在运行的 Daemon 才能生效：

1. 重启 Daemon 会中断当前所有活跃会话（含 System Console 与正在编辑的 Open App
   会话），带来不必要的打断与操作成本；
2. 环境变量仅属于单次启动态，缺乏持久化存储与标准查询/管理入口，不利于日常多
   App 授权管理；
3. IPAB Daemon 已通过 `apps/cli/src/state.ts` 维护本地 `state.sqlite`（承载
   `config`、`runs`、`open_drafts`、`session_notes`
   等持久化状态），授权白名单完全可以存入 SQLite 并在授权决策点按需查询。

## 目标与预期结果

1. **SQLite 持久化存储与按需查询**：
   - 在 `state.sqlite` 中持久化保存宿主机对精确 App CID 授予的 `session.embed`
     授权记录；
   - Daemon 在为普通 App 准备运行环境（`handleRunPrepare`）时实时查询 SQLite
     完成授权裁决，新增或更新授权后**无需重启 Daemon**，下一个新会话即刻生效。
2. **明确的授权生命周期与撤销边界**：
   - 保持“App 显式声明 `capabilities: [session.embed]` + 宿主按精确规范 CIDv1
     核准”的双门禁安全底线，绝不因迁入 SQLite 放宽为“自声明即生效”或按名称/别名模糊放行；
   - 明确界定新增授权对新/旧会话的生效语义，以及撤销授权对新会话与已有活跃会话的处理边界（会话级快照 vs 即时断开通道及
     `frame-src` CSP 回收策略，待 `research-scope` / `technical-spec`
     细化对齐）。
3. **提供受控的本地管理入口**：
   - 通过 CLI（经 loopback Daemon HTTP API）提供查看、授予、撤销 App
     `session.embed` 授权的最小管理命令；
   - 严格隔离权限边界：普通 App 及其 IPC 通道无权读写授权表。
4. **兼容既有环境变量策略**：
   - 明确 `IPAB_SESSION_EMBED_ALLOWLIST`
     环境变量与 SQLite 持久化授权的共存/合并策略（例如保留为启动期只读并集以兼容隔离
     `IPAB_STATE_DIR` 测试与 CI），保持非法环境变量 fail-closed 行为不退化。

## 范围与非目标

- **包含**：
  - `state.sqlite` 授权表 Schema、迁移与 CRUD 封装；
  - `app-capabilities.ts` 与 `daemon-api.ts` 按需查询授权表与审计日志更新；
  - 新会话生效与已有会话撤销边界定义及实现；
  - 本地 CLI / Daemon HTTP 授权管理接口及自动化测试、文档更新。
- **非目标**：
  - 不改变“App 自声明仅代表请求、宿主逐精确 CID 核准”的信任模型；
  - 不引入交互式弹窗授权 UI、远程 Swarm 同步授权或通用 RBAC/ACL 权限系统；
  - 不改动 System Console 内建 `privileged-console` 特权校验机制。

## 验收标准

1. 在运行中的 Daemon 上通过管理入口授予某已声明 `capabilities: [session.embed]`
   的普通 App（精确 CIDv1）权限后，**不重启 Daemon**，新启动该 App 的会话即可成功打开
   `ipab.embed/v1` 并获得回环 `frame-src` CSP 放行。
2. 撤销该 App CID 的授权后，**不重启 Daemon**，后续新会话立即被拒绝
   （`CHANNEL_FORBIDDEN` 且
   `frame-src 'none'`），已有活跃会话行为符合技术规格约定的撤销边界。
3. 重启 Daemon 后，SQLite 中保存的授权记录持久生效；未声明 `session.embed` 或
   CID 不匹配的 App 始终被拒绝。
4. 非法 CID 输入在写入和查询边界均被拒绝，普通 App 无法通过 IPC 自我提权或修改授权表。
5. `IPAB_SESSION_EMBED_ALLOWLIST` 兼容行为与既有测试全部通过，仓库根检查通过。

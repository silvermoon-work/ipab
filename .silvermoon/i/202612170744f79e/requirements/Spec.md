# 需求规格：普通 App 默认支持受限子会话嵌入（移除 `session.embed` 声明与白名单门禁）

> Idea：`202612170744f79e`；alias：`default-session-embed`。

## 问题背景

当前 IPAB 对普通 App 通过 `ipab.embed/v1` 嵌入子会话实行双门禁：

1. App 作者必须在 `ipab.yaml` 顶层显式声明
   `capabilities: [session.embed]`，构建产物中生成规范化的
   `resources/ipab-capabilities.v1.json`；
2. 宿主必须在启动 Daemon 前配置环境变量 `IPAB_SESSION_EMBED_ALLOWLIST`
   列出精确的 App Bundle
   CIDv1，且每次 App 升级产生新 CID 后都必须更新白名单并重启 Daemon。

实际使用中这套机制存在明显问题：

- **白名单基于内容寻址 CID 不可持续**：App 迭代频繁，CID 每次构建都会变化，维护 CID 白名单体验极差；
- **安全收益与心智成本失衡**：普通 App 后端本就运行在本地非沙箱 Node 进程中，且
  `scoped-app` 路径已通过运行时约束（仅
  `kind: "target"`、可读 CID 或已授权 Swarm
  URI、禁止本地路径与任意 URL、禁止嵌套 Console
  App、禁止自嵌入、防环检测、并发配额、沙箱 iframe 与父会话级联回收）将风险严格限制在受控视图组合范围内；真正高危的按
  `sessionId` attach（`kind: "session"`）与 `console.*` 接口早已由
  `builtin://console` 的 `consoleGrant` 独立隔离；
- **与 IPAB 核心形态不匹配**：IPAB 中 Bundle 嵌套是高频常态，消费嵌套 Bundle 的容器型 App 之间相互嵌入调用应像
  `ipab.static` 一样开箱即用。

因此，决定采用方案 B：将普通 App 的受限子会话嵌入能力（`scoped-app`）调整为默认可用，移除
`IPAB_SESSION_EMBED_ALLOWLIST` 白名单以及强制的 `capabilities: [session.embed]`
/ `resources/ipab-capabilities.v1.json` 声明门禁。

## 目标与预期结果

1. **普通 App 默认具备受限嵌入能力**：
   - 任意普通 App 无需在 `ipab.yaml` 中声明 `capabilities`，也无需在宿主配置
     `IPAB_SESSION_EMBED_ALLOWLIST`，即可直接通过
     `context.openChannel("ipab.embed/v1")` 打开受限的 `scoped-app`
     嵌入通道并挂载子会话视图；
   - 普通 App 升级产生新 CID 后无需任何白名单更新或 Daemon 重启，嵌入能力持续可用。
2. **清理过时的声明与白名单机制（保持未发布接口简洁）**：
   - 移除 `IPAB_SESSION_EMBED_ALLOWLIST`
     环境变量解析、快照、子进程剥离与审计逻辑；
   - 移除 `app-capabilities.ts` 中仅服务于 `session.embed`
     的声明生成、读取与核准逻辑（`buildCapabilityDeclaration`、`readCapabilityDeclaration`、`resolveEmbedGrant`、`snapshotEmbedPolicy`、`ipab-capabilities.v1.json`）；
   - 移除 `ipab.yaml` 顶层 `capabilities` 配置项及 `swarm-directory`
     中不再有意义的 `embedCapability` 字段。
3. **严格保留特权隔离与运行时安全边界**：
   - `builtin://console` 的 `consoleGrant`、`privileged-console`
     路径（`kind: "session"` 按 `sessionId` attach）与 `console.*`
     系统接口权限隔离保持不变，普通 App 绝不可提权；
   - `scoped-app` 运行时约束全部保持不变：仅支持
     `kind: "target"`、仅允许可读 CID 或当前已授权 Swarm 的 `ipab://`
     URI、禁止本地路径/任意 URL/Console
     App/自嵌入、保留防环检测、配额上限、沙箱 iframe、独立
     `viewGrant`/token 与父会话关闭级联回收；
   - 裸 `/ui/r/<cid>/...`（无有效 `?viewGrant=`）仍保持 `frame-src 'none'`
     与强缓存，非法 `?viewGrant=` 仍返回 `404` + `no-store` +
     `frame-src 'none'`；`ipab.static` 的 `/ui/s/<token>/d/`
     仍独立按通道授权，不与嵌入能力混淆。
4. **文档与测试同步更新**：
   - 更新
     `docs/open-app.md`、`docs/reference.md`、`README.md`、`skills/ipab/references/USAGE.md`
     等文档，反映新的默认可用嵌入模型；
   - 更新与补充自动化测试，覆盖默认可用、特权隔离、运行时安全边界与 CSP 隔离。

## 范围与非目标

- **包含**：
  - `apps/cli/src/`
    中能力声明、白名单策略、Daemon 运行时授权、Swarm 目录索引与 authoring 构建逻辑的清理与改造；
  - `apps/cli/test/` 中相关单元测试、边界测试与 E2E 测试的清理、更新与补充；
  - 相关用户文档、参考文档与 Skill 文档更新。
- **非目标**：
  - 不引入首次嵌入用户确认弹窗或持久化授权表；
  - 不放宽 `builtin://console` 的 `privileged-console` / `console.*` 特权校验；
  - 不改动 `packages/app-protocol` 中的 `IpabAppContext.capabilities`
    通用内核协议接口；
  - 不修改 `ipab.static` 静态内容代理协议与授权机制；
  - 不为旧 `ipab.yaml` 的 `capabilities` 字段或 `IPAB_SESSION_EMBED_ALLOWLIST`
    环境变量保留兼容层。

## 验收标准

1. 普通 App 在未声明任何 `capabilities`、未设置 `IPAB_SESSION_EMBED_ALLOWLIST`
   的情况下，可直接 `openChannel("ipab.embed/v1")` 并完成
   `open`（`kind: "target"`）→ `rpc` → `events` → `detach` 全流程。
2. 普通 App 仍被严格限制在 `scoped-app` 边界内：调用
   `kind: "session"`、`console.*`、自嵌入、成环嵌入、越权 Swarm 目标、超配额嵌入均按既有错误码拒绝。
3. `builtin://console` 的特权嵌入与 `console.*` 授权逻辑完整保留并通过测试。
4. `IPAB_SESSION_EMBED_ALLOWLIST`、`resources/ipab-capabilities.v1.json`
   声明生成/读取与 `embedCapability` 目录字段已从代码与文档中彻底清理。
5. 仓库根级检查（typecheck、lint、format-check、test、build 等）全部通过。

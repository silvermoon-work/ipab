# 需求规格：面向普通第三方 Open App 开放受控的 `scoped-app` 级 `session.embed` 权限

> Idea：`20261215092125f4`；alias：`open-app-session-embed`。
> 前置基础：Idea
> `20261214012076fc`（`embedded-app-session`，已交付 Daemon 嵌入引擎、`ipab.embed/v1`
> 通道与 System Console 首个消费端）。
> 触发来源：`silvermoon-work/ipab-incubator` 中 `tower-embedded-apps`（Idea
> `2026121505215b36`）等开放式容器型 Open
> App 场景；本需求从 IPAB 平台通用架构视角设计，服务于所有合规的第三方容器型 Open
> App，而非针对单一业务 App 的特例。

## 问题背景

在 IPAB 生态中，越来越多的复合型 Open App（例如开放式共识之塔宿主
`@ipab/tower-app` 等 Composable Editor / Viewer Wrapper）需要在自身 MCP
App 视图内直接嵌入渲染其他 Content Bundle 对应的第三方 Open
App——典型流程是向嵌入引擎传入裸不可变 `bundleCid`（及可选显式
`appCid`），通过标准 `ipab.embed/v1` 通道与 `@ipab/mcp-apps-sdk` 的
`createEmbeddedSessionHostBridge` 在受控 iframe 中运行子 App，并在父↔子 `rpc` /
`events` 交互中捕获子 Editor `save` 产出的新 `bundleCid` 归档到外层结构中。

核验当前 `silvermoon-work/ipab` 仓库主干代码后，前置 Idea `20261214012076fc`
已建成面向普通 App 的内核隔离骨架，但面向**普通第三方 Open App**
的端到端权限阀门尚未打通，存在四处真实断点：

1. **App 能力声明与宿主授权决策缺失**：
   - `apps/cli/src/app-authoring.ts` 中的 `ipab.yaml` 仅允许
     `["entry", "resources", "supportedSchemas", "app", "build"]`；
   - `apps/cli/src/app-definition.ts` 中的
     `builtin://schema/node-app.v1`（canonical CID 固化为
     `bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm`）启用
     `additionalProperties: false` 且在注册与验证链路中强校验精确 Schema
     CID。目前尚无让第三方 App 声明请求 `session.embed`
     能力的契约，也无宿主侧的策略/授权裁决机制。
2. **`DaemonService` 未向普通 App 注入 `grantedCapabilities`**：
   - `apps/cli/src/daemon-api.ts` 在构造普通 App 的 `ContextHandler` 时未传入
     `grantedCapabilities`（恒为空 `Set`），尽管 `ContextServer` 已透传
     `h.grantedCapabilities` 且 `SessionRegistry` 已为托管进程挂载
     `ipab.embed/v1`
     处理器（`requiredCapability: "session.embed"`），第三方 App 调用
     `context.openChannel("ipab.embed/v1")` 仍恒被 `CHANNEL_FORBIDDEN` 拒绝。
3. **Daemon 托管与 CLI 桥接双运行路径不对称**：
   - Daemon 直接托管会话（如 MCP `session_open` / `session_exec` 路径）已在
     `SessionRegistry` 注册 `ipab.embed/v1`；
   - 但 CLI HTTP 通道桥接路径（`apps/cli/src/daemon-api.ts` 通道打开入口，服务于
     `ipab open` / `ipab exec` 启动的本地子进程）当前硬编码仅放行
     `ipab.mcp`，即便授予 `session.embed` 能力，该路径打开 `ipab.embed/v1`
     仍会以 `CHANNEL_NOT_FOUND` 失败。
4. **静态资源 `frame-src` CSP 与缓存联动尚未针对第三方 App 闭环验证**：
   - `apps/cli/src/daemon-static-assets.ts` 通过
     `registry.isEmbedCapableAssetBundleCid(canonicalCid)` →
     `isSessionEmbedCapable(sessionId)` 联动
     `grantedCapabilities.has("session.embed")` 与
     `effectiveEmbedDepth < maxEmbedDepth` 决定是否对父视图 `/ui/r/<parentCid>/`
     放行
     `frame-src http://127.0.0.1:<port>/ui/r/ http://localhost:<port>/ui/r/`
     并将缓存切为
     `private, no-cache`。在面向普通第三方 App 开放后，需要确保两条运行路径、多会话共享同一资产 CID 以及未授权 App 默认保持
     `frame-src 'none'` 的语义均严格成立。

### 结合 IPAB 当前架构的设计判断

从平台架构（而非单一需求方实现预设）出发，支持该能力必须同时把握以下四点架构约束：

- **匹配既有信任模型，避免“盲目全放开”与“过度重型 ACL”两个极端**：IPAB 当前以普通 Node 子进程运行 App（非 OS 沙箱），不存在交互式权限弹窗或独立 ACL 中心；但如果对所有普通 App 无条件开放
  `session.embed`，则会扩大无关 App 的浏览器 `frame-src`
  攻击面、使无关 App 静态资产丧失 `immutable`
  缓存、并让普通只读 Viewer 隐式具备派生其他 App 子进程的副作用。因此应采用「**显式声明 + 最小权限
  `scoped-app` 门禁 + 宿主策略可控**」的演进模型。
- **严守 `node-app.v1` 生态向后兼容**：既有已构建、已注册的普通 App
  Bundle 不应因本能力失效；未声明 `session.embed` 的 App 保持零变化、默认拒绝与
  `frame-src 'none'`。具体声明载体与 Schema 兼容方案（例如保持 `node-app.v1`
  身份兼容的资源/清单方式 vs 显式版本演进）留待 `research-scope` /
  `technical-spec` 权衡论证，不在需求阶段过早锁死实现细节。
- **逐层独立授权，不设固定嵌套深度上限**：取消现有 `maxEmbedDepth = 1`
  对合法嵌套的限制。被嵌入的 App 如需继续嵌入，必须自行申请并获授
  `session.embed`，不继承父级权限。会话管理、视图桥接、HTTP 嵌入壳和 CSP
  均不得仅因层数拒绝合法请求；防环、防自嵌入和资源配额仍生效。
- **审视子 Editor 保存产出的跨会话所有权与归档衔接**：容器 App 嵌入子 Editor（常为
  `ephemeral_spawn`）并捕获子 Editor `save` 产出的新 `bundleCid`
  后，在子会话回收前该 CID 必须可被父 App 稳定读取与保留；此外，父 App 若要将该子 Bundle
  O(1) 零拷贝归档进父 Bundle，涉及 Open Session `deriveBundle` 是否支持
  `{ cid: string }` 硬链条目（当前仅 Layer 0 `output.put` 支持
  `OutputContent = ReadableStream<Uint8Array> | { cid: string }`），该扩展另议。

## 目标与预期结果

1. **建立第三方 App 的 `session.embed` 能力声明与构建契约**：
   - 允许第三方 App 在构建配置中显式声明请求 `session.embed`
     能力，并在构建产物中以可验证、向后兼容的方式携带该声明；
   - 未声明的既有 App 与新 App 零改动兼容，默认不获得该能力。
2. **建立清晰的宿主授权与策略控制机制**：
   - Daemon 在加载并准备普通第三方 App 运行环境时，依据 App 的显式声明与宿主/配置安全策略决定是否向该运行实例的
     `ContextHandler` 授予 `grantedCapabilities` 中的 `session.embed`；
   - 宿主侧提供可审计、可收紧的策略边界（支持在受控策略下放行声明了能力的第三方 App，并支持在需要时拒绝/关闭普通第三方 App 的嵌入能力）。
3. **打通全运行路径的 `scoped-app` 级 `ipab.embed/v1` 能力闭环**：
   - 获授 `session.embed` 能力的普通第三方 Open App，无论经由
     **Daemon 直接托管路径**（如 MCP `session_open` / `session_exec`）还是
     **CLI 通道桥接路径**（如 `ipab open` / `ipab exec`），均可成功打开
     `ipab.embed/v1` 通道并完成 `open` / `rpc` / `events` / `detach` 完整交互；
   - 在 `scoped-app`
     角色下，父 App 可合法打开自身有权读取的 Bundle 目标（包括内联裸 `bundleCid`
     与受控 Swarm URI，以及受控的显式 `appCid`），通过标准父↔子 MCP Apps `rpc` /
     `events` 交互并观测子 Editor `save` 产出的新
     `bundleCid`，且在子临时会话宽限回收前可安全衔接读取与保留。
4. **精确联动父视图静态资源 `frame-src` CSP 放行**：
   - 任一层获授 `session.embed` 的第三方父 App，其
     `/ui/r/<parentAssetsCid>/` 视图响应自动获得受限于本机回环 `/ui/r/` 前缀的
     `frame-src` 放行与对应缓存头策略；
   - 未获授权或未声明的 App 视图继续严格保持
     `frame-src 'none'`，不扩大无关 App 的浏览器攻击面。
5. **守住严格安全底线，绝不越权提权**：
   - 普通第三方 App 永远以最小权限的 `scoped-app` 角色运行，与内建
     `privileged-console`（System Console）保持硬边界隔离。
6. **完善开发者文档与端到端自动化验证**：
   - 更新 Open App / 应用开发参考文档，明确第三方 App 声明与使用 `session.embed`
     的规范、权限边界与降级行为；
   - 补齐覆盖正/负向权限、双运行路径、CSP 放行与隔离、以及第三方容器 Open
     App 嵌入子 Open App（含子 Editor `save` 产出
     `bundleCid`）的端到端自动化测试。

## 范围与非目标

### 本次范围

- **能力声明与产物承载**：第三方 App 声明 `session.embed`
  能力的作者侧配置校验、构建打包与运行时读取解析（保持对既有 `node-app.v1`
  生态向后兼容）；
- **授权策略与能力注入**：Daemon 侧授权判定策略（结合 App 声明与宿主配置/策略）、向普通 App
  `ContextHandler` / `ContextServer` 注入 `grantedCapabilities`；
- **全路径通道与目标权限闭环**：
  - 统一打通 Daemon 托管路径与 CLI 通道桥接路径上的 `ipab.embed/v1` 通道访问；
  - 核验并完善 `scoped-app` 下的目标可读性校验（`canReadTarget`）、显式 `appCid`
    解析边界及临时子会话 `save` 产出的 `bundleCid` 跨会话可达性/所有权衔接；
- **静态资源 CSP 精确联动**：确保第三方授权父 App 的 `/ui/r/` `frame-src`
  放行在全路径下生效，并明确多会话共享同一资产 CID 时的安全边界；
- **文档与自动化测试**：作者开发文档、错误码/排障说明、单元/集成/端到端测试。

### 统一 App 与 System Console 权限命名

权限名按「资源域（可分层）.动作」表达使用意图，使用小写英文和点号。
授权主体、作用范围和生命周期由宿主裁决，不编码进名称。普通 App 申请
`session.embed`，仅允许为嵌入按需打开或复用授权目标，不授予独立管理会话的权利。
不新增 `session.open` 或 `session.spawn` 公开权限。

Console 的四项权限一并规范，建议映射如下，技术规格阶段核定兼容方案：

- `observe` → `daemon.observe`：覆盖 Daemon 运行状态，不限于会话。
- `close-session` → `session.close`：保留关闭确认流程。
- `embed-session` → `session.embed`：统一操作名，不合并授权来源或范围。
- `edit-session-note` → `session.note.edit`：仅编辑会话备注。

不改变运行时功能标识（如 `open-session`、`channels`）、通道名、MCP 工具名
或 Hub 的 `read` / `write`。不将 Console 专属操作变成普通 App 可申请项。

### 严格安全底线（不可突破的不变量）

1. **绝不提升为 `privileged-console`**：普通第三方 App 永远无法获取
   `ConsoleGrant` 或 Console 级嵌入特权，无法访问 System Console 专属宿主端口。
2. **禁止 `kind: "session"` 与全局会话窥探**：普通第三方 App 通过
   `ipab.embed/v1` 请求 `kind: "session"` 恒返回
   `EMBED_FORBIDDEN`；不能列举、监控、附着、关闭或终止 Daemon 中的其他无关活跃会话。
3. **禁止跨 `embedId` 越权**：仅允许操作由当前 `callerSessionId` 自身创建的
   `embedId`（由 Daemon 强绑定不可伪造的身份），断开通道或关闭父会话时强制级联
   `detach` 与 `embed_parent_cleanup`。
4. **禁止访问或代理子 App 的 Layer 0
   ABI**：父 App 不能读取、劫持或代调子 App 的 Layer 0
   `IpabAppContext`（VFS、Output、Save Target 等），仅能通过受控的
   `ipab.embed/v1`（标准 MCP Apps `rpc` 与 `events` 快照）与子 App 协作。
5. **严格受限于目标可读性与防滥用约束**：只能打开自身有权读取的 Bundle 目标（禁止越权探测任意本地文件系统路径或未授权目标），并强制执行防环（`EMBED_CYCLE_DETECTED`）、防自嵌入、单父配额（`maxEmbedsPerParent`）、全局托管会话上限与
   `readOnly` 写拦截。
6. **默认拒绝（Fail-Closed）与浏览器隔离基线不变**：未声明或未获授权的普通 App 恒返回
   `CHANNEL_FORBIDDEN` 且父视图恒保持 `frame-src 'none'`；所有 App
   iframe 继续严禁 `allow-same-origin` 与 `frame-ancestors *`。

### 明确非目标

- **不建设重型通用权限中心或交互式 OS 级沙箱**：不在本 Idea 中为 Node 子进程引入 OS 沙箱、细粒度文件系统 ACL 或复杂的 GUI 权限审批流（仅聚焦与
  `session.embed` 契合的声明 + 策略门禁模型）。
- **不向普通第三方 App 开放任意特权通道**：不开放
  `ConsoleGrant`、全局会话监控、远程 Hub 管理或无作用域限制的 `session_close` /
  `session_kill`。
- **不扩展已废弃的单文件 `srcdoc` `EmbeddedView`**：既有 `ipab.embedded-view/v1`
  保持向后兼容与 `@deprecated` 状态，不再新增多文件授权能力。
- **不修改具体第三方业务 App（如 `ipab-incubator` 中的
  `@ipab/tower-app`）代码**：本仓库仅提供通用平台能力、契约、SDK/文档与仓库内自动化测试夹具。

### 子版本保留与硬链归档的边界

本次保证父 App 能取得并保留子 Editor 成功保存的新版本，临时子会话回收后，
父会话仍能读取已保留的版本。将整个子 Bundle 挂入父 Bundle 目录树属于另一项需求，
另议；本次不扩展 `deriveBundle` 的字节替换契约以接受 `{ cid: string }`。

## 验收标准

**权限命名与迁移**：逐项核对 Console 授权签发、校验、对外契约、诊断和文档，
记录旧名的暴露与持久化情况，并验证迁移或明确拒绝旧名的行为。四项权限改名后，
既有允许与拒绝结果不变。对同名 `session.embed` 做交叉验证：普通 App
即使持有该权限也不能按会话 ID 挂载；只有经独立校验的 Console 特权路径可用。
未知名称、旧名或缺失授权上下文都不得产生额外权限。

1. **能力声明与向后兼容**：
   - 第三方 App 可按规范显式声明请求 `session.embed` 能力，经 `ipab build`
     产出有效 App Bundle 且运行时可准确识别该声明；
   - 未声明该能力的既有与新建 App
     Bundle 无需修改即可正常构建、注册与运行，尝试调用
     `context.openChannel("ipab.embed/v1")` 恒被拒绝（`CHANNEL_FORBIDDEN`）。
2. **宿主策略与能力注入生效**：
   - 符合授权策略且显式声明 `session.embed` 的第三方 App 启动后，其
     `ContextHandler` / `ContextServer` 获授 `session.embed` 能力；
   - 当宿主策略禁止普通第三方 App 使用嵌入能力时，即便 App 自身声明了
     `session.embed`，Daemon 仍拒绝授予该能力（fail-closed）。
3. **双运行路径端到端嵌入与子 Editor 保存观测闭环**：
   - 在 **Daemon 直接托管路径** 与 **CLI 通道桥接路径** 下，获授 `session.embed`
     的第三方容器 Open App 均可打开 `ipab.embed/v1`、以 `kind: "target"`
     传入裸不可变 `bundleCid` 嵌入渲染子 Open App，完成 `rpc` 交互、接收
     `events` 快照、观测子 Editor `save` 产出的新
     `bundleCid`，并在父视图卸载/父会话关闭时触发正常的 `detach`
     与临时子会话回收；
   - 子 Editor 在临时会话中 `save` 产出的新 `bundleCid`
     可被父 App 取得并保留；临时子会话回收后，父会话仍可读取该版本。
4. **静态资源 `frame-src` CSP 精确放行与隔离**：
   - 验证「Console → 容器 → 子容器 → 编辑器」逐层授权时正常渲染；
     中间层未获授权时仍能被显示，但不能继续嵌入，也不继承 Console 特权。
   - 任一层获授 `session.embed` 的第三方父 App，其
     `/ui/r/<parentCid>/` 视图响应头包含仅限本机回环 `/ui/r/` 的 `frame-src`
     与非 `immutable` 缓存头，浏览器侧可通过 `createEmbeddedSessionHostBridge`
     正常加载子 iframe；
   - 任一层未授权 App 的视图响应头严格保持
     `frame-src 'none'`，且任何视图均不包含 `allow-same-origin` 或
     `frame-ancestors *`。
5. **安全底线负向验证全部通过**：
   - 自动化测试显式验证：获授 `session.embed` 的第三方 App 调用
     `kind: "session"`、越权访问他人
     `embedId`、打开无权读取的目标、触发环路/自嵌入、超出
     `maxEmbedsPerParent`、在 `readOnly: true`
     下调用子 App 写工具、尝试访问 Console 特权接口均被确定性拦截并返回对应错误码。
6. **文档与仓库质量门禁**：
   - 相关开发文档已同步更新；
   - 全部新增与既有自动化测试通过，仓库根级质量门禁 `pnpm check` 绿色通过。

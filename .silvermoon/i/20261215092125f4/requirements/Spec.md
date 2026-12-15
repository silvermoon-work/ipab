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
- **显式界定嵌套深度与“可嵌套容器”边界**：当前内核防套娃基线为
  `maxEmbedDepth = 1`（深度 0 的根 App 可嵌入深度 1 的子 App，深度 1 禁止再嵌入）。当第三方容器 App 作为根会话打开（深度 0）时，嵌入任意子 Open
  App（深度 1）完全满足基线；但若该容器 App 自身在 System
  Console 内被嵌入打开（深度 1）或尝试容器嵌套容器（深度 ≥ 2），在
  `maxEmbedDepth = 1`
  下将被确定性拒绝并降级为独立窗口打开。本需求需与用户明确共识该边界。
- **审视子 Editor 保存产出的跨会话所有权与归档衔接**：容器 App 嵌入子 Editor（常为
  `ephemeral_spawn`）并捕获子 Editor `save` 产出的新 `bundleCid`
  后，在子会话回收前该 CID 必须可被父 App 稳定读取与保留；此外，父 App 若要将该子 Bundle
  O(1) 零拷贝归档进父 Bundle，涉及 Open Session `deriveBundle` 是否支持
  `{ cid: string }` 硬链条目（当前仅 Layer 0 `output.put` 支持
  `OutputContent = ReadableStream<Uint8Array> | { cid: string }`），该项将在下文作为显式可选评估项提请用户决策。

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
   - 获授 `session.embed` 且当前有效嵌套深度未达上限的第三方父 App，其
     `/ui/r/<parentAssetsCid>/` 视图响应自动获得受限于本机回环 `/ui/r/` 前缀的
     `frame-src` 放行与对应缓存头策略；
   - 未获授权、未声明或已达深度上限的 App 视图继续严格保持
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

### 严格安全底线（不可突破的不变量）

1. **绝不提升为 `privileged-console`**：普通第三方 App 永远无法获取
   `ConsoleGrant` 或 `"embed-session"` 特权，无法访问 System
   Console 专属宿主端口。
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
5. **严格受限于目标可读性与防滥用约束**：只能打开自身有权读取的 Bundle 目标（禁止越权探测任意本地文件系统路径或未授权目标），并强制执行防环（`EMBED_CYCLE_DETECTED`）、防自嵌入、深度上限（`maxEmbedDepth`）、单父配额（`maxEmbedsPerParent`）、全局托管会话上限与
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

### 可选顺带评估项（待 `consensus` 确认边界）

以下两项与容器型 Open App（如
`@ipab/tower-app`）诉求直接相关，但涉及额外分层或安全基线调整，请用户在
`requirements` 共识阶段明确是否纳入本 Idea，或拆分为后续独立 Idea：

1. **可选评估项 A：`deriveBundle` 支持 `{ cid: string }` 子树/文件硬链条目**
   - **背景与价值**：当前 Layer 0 `output.put(path, content)` 已支持
     `OutputContent = ReadableStream<Uint8Array> | { readonly cid: string }`，但 Open
     Session 的
     `deriveBundle`（`apps/cli/src/space.ts`、`@ipab/app-sdk`、`@ipab/open-sdk`
     `save`）仅接受 `Uint8Array` 替换。若支持 `{ cid: string }`
     硬链条目，容器型 Open App 在捕获子 Editor `save` 产出的新 `bundleCid`
     后，可在 `Codec.save`
     中以 O(1) 零拷贝归档为父 Bundle 的新版本槽位并精确复用原始子 Bundle CID。
   - **权衡建议**：该能力在架构分层上属于 Open Session / `deriveBundle`
     ABI 演进（相对独立于 `session.embed` 权限阀门）。建议用户确认：
     - 选项 A1（推荐解耦）：拆分为紧邻的独立 Idea 推进，保持本 Idea 聚焦权限/通道/CSP 闭环、交付风险更小；
     - 选项 A2（端到端一站式）：纳入本 Idea 一并设计与实现，使容器型 Open
       App 的「嵌入编辑 → 捕获新 `bundleCid` →
       O(1) 归档保存」在单一版本中完整闭环。
2. **可选评估项 B：嵌套深度上限（`maxEmbedDepth`）定位**
   - **背景与冲突**：需求方期望外层容器（如 Tower）作为“可嵌套的 Composable
     Editor Wrapper”，同时用户也可能在 System
     Console（深度 0）中预览一个容器 App（深度 1）。但当前内核默认
     `maxEmbedDepth = 1`，会阻断「Console → 容器 App → 子 App」以及「容器 App
     → 子容器 App → 叶子 App」。
   - **权衡建议**：建议用户确认：
     - 选项 B1（推荐首期稳妥）：本 Idea 维持 `maxEmbedDepth = 1`
       安全基线（仅根级第三方容器 App 可嵌入子 App；当容器 App 本身处于深度 1 时受控拒绝并降级为独立窗口打开），多级嵌套留待后续专题评估；
     - 选项 B2（有限多层）：允许将默认或可配置深度上限提升至有界小常数（如
       `2`），并同步评估多会话共享资产 CID 下的 CSP 与资源配额约束。

## 验收标准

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
     在归档窗口内可被父 App 稳定读取与保留。
4. **静态资源 `frame-src` CSP 精确放行与隔离**：
   - 获授 `session.embed` 且未超过有效深度上限的第三方父 App，其
     `/ui/r/<parentCid>/` 视图响应头包含仅限本机回环 `/ui/r/` 的 `frame-src`
     与非 `immutable` 缓存头，浏览器侧可通过 `createEmbeddedSessionHostBridge`
     正常加载子 iframe；
   - 未授权 App 及已达深度上限的子 App 视图响应头严格保持
     `frame-src 'none'`，且任何视图均不包含 `allow-same-origin` 或
     `frame-ancestors *`。
5. **安全底线负向验证全部通过**：
   - 自动化测试显式验证：获授 `session.embed` 的第三方 App 调用
     `kind: "session"`、越权访问他人
     `embedId`、打开无权读取的目标、触发环路/自嵌入、超出 `maxEmbedDepth` 或
     `maxEmbedsPerParent`、在 `readOnly: true`
     下调用子 App 写工具、尝试访问 Console 特权接口均被确定性拦截并返回对应错误码。
6. **文档与仓库质量门禁**：
   - 相关开发文档已同步更新；
   - 全部新增与既有自动化测试通过，仓库根级质量门禁 `pnpm check` 绿色通过。

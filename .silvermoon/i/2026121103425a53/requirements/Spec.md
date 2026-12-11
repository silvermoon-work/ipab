# 需求规格：Open Session 自动复用、Daemon 托管即时返回与 App 主动 Save 写回目标 URI

## 问题背景

App SDK Hierarchy Phase 1（`@ipab/app-sdk`）、Phase
2（`@ipab/mcp-apps-sdk`）与 Phase 3（`@ipab/open-sdk` 纯单轨 +
Daemon 本地浏览器伪 Agent Host + CLI `ipab open` / `ipab exec`
接线）已完成并合入 `main`。目前 CLI 用户（通过 Daemon 本地浏览器 Host）与 MCP
Agent（通过 `ipab mcp` 桥接）已共享同一套 `ui://` View 与 `OpenSession`
协议，但在实际人机协作打开、编辑与保存内容时仍存在三处核心体验与架构断层：

1. **同目标多端打开彼此隔离**：用户通过 CLI `ipab open <target>`
   打开一份文档，同时 Agent 通过 MCP `session_open(target)`
   打开同一目标（或反向操作）时，当前两侧各自启动独立子进程与隔离的
   `OpenSession`，人机无法在同一个活跃会话上实时协作。
2. **CLI 前台阻塞与多端所有权冲突**：当前 CLI `ipab open` / `ipab exec`
   在本地进程前台阻塞托管子进程，终端退出或按 Ctrl+C 会直接终止会话，与 Daemon 统一托管、CLI 与 MCP 平等附着的多端协作模型冲突。
3. **缺少由 App 主动发起的受控目标 URI Save 写回能力**：通过可写
   `ipab://<swarm>/<path>`
   URI 打开文档后，编辑过程中无法在保持会话活跃的前提下主动将新版本写回源 URI；如果由 Host 在进程退出（Finish）后隐式自动回写，不仅无法支持多次保存，更无法在发生并发冲突（CAS）时让在线的 App 读取远端最新版本并执行自己的 conflict
   resolution 逻辑。

## 架构归属与核心原则

1. **Open 复用与 Save 写回严格归属 Layer 2 Open 语义层**：
   - 同目标复用与受控目标 URI 写回能力归属 Daemon Open Session 协调层、CLI
     `ipab open`、MCP `session_open` 及 Layer 2 `@ipab/open-sdk`；
   - **不修改** Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk`
     的底层抽象与协议。
2. **`exec` 不参与复用或目标写回**：
   - `ipab exec` 与 `session_exec`
     启动独立 App（无被打开的目标对象），不参与同目标复用或目标 URI 写回；
   - 但 CLI `ipab exec` 与 `ipab open` 共享一致的
     **Daemon 托管 + 默认立即返回（支持 `--wait`）** 进程生命周期模型。
3. **取消 Host 隐式自动回写，Save 与冲突解决归属 App**：
   - Host 不在 Finish 退出后隐式写回目标 URI；
   - Host 仅在通过可写 `ipab://<swarm>/<path>` URI 打开时，向该 `OpenSession`
     授予**最小权限的受控目标写回原语**（仅限当前打开的源 URI，携带 `expectCid`
     CAS 校验与冲突返回）；
   - 何时 Save、是否多次 Save、以及遇到 CAS 冲突时如何处理（读取远端
     `currentCid` 对比合并、提示用户覆盖、另存为或放弃）完全由 App 自己掌控。
4. **保持不可变 Bundle 与 Checkpoint 语义**：
   - 原始输入 Content Bundle 与 CID 保持不可变；
   - Checkpoint 仍仅生成并保留中间快照 CID，不更新 Swarm URI。

## 目标与预期结果

### 目标一：同目标活跃 Open Session 自动复用（Attach）

1. **默认自动复用**：
   - 当 CLI `ipab open <target>` 或 MCP `session_open(target)`
     请求打开某个 Open 目标时，若当前 Daemon 中已存在匹配同一目标且处于可复用活跃状态（`active`
     或 `detached`）的
     `OpenSession`，默认直接复用/附着到该已有 Session，不再启动新的 App 进程。
   - 无论是 **CLI 先开 → MCP 后开**、**MCP 先开 → CLI 后开**、还是
     **同端重复打开同一目标**，均附着到同一个活跃 `OpenSession`。
2. **复用匹配键（全部支持）**：
   - 仅匹配 `mode === "open"` 且状态为活跃可复用（`active` /
     `detached`）的 Session；不复用 `finished`、`crashed` 或正在 `closing`
     的会话。
   - **URI 目标（`ipab://<swarm>/<path>`）**：按
     `规范化 Swarm 标识 + 规范化路径 + 解析后的 App 身份（App CID）`
     匹配；若显式指定不同 App（如 `--app` / `app` 参数不同），不复用。
   - **裸 Content Bundle CID 目标**：按
     `规范化 CID + 解析后的 App 身份（App CID）` 匹配。
   - **本地目录 / `.car` 文件目标**：按
     `规范化绝对路径 + 快照 CID + 解析后的 App 身份（App CID）`
     匹配（本地内容未变化时可复用，内容变化生成新快照 CID 时自动开启新会话，避免误附着旧快照）。
3. **多端内存状态实时同步与可观察反馈**：
   - 复用后，CLI 浏览器视图、MCP 嵌入式 Apps UI 与 MCP `session_call` 共享同一个
     `OpenSession` 进程与同一份内存模型（单一真源）。
   - 当任一端（如 MCP Agent 调用写工具，或另一端浏览器提交修改 / Save /
     Finish）导致 `OpenSession`
     内存状态（`revision`、保存基线或会话生命周期状态）发生变化时，所有已附着的 UI 端应**自动实时收到变更通知并同步更新展示**，无需用户手工刷新页面。
   - 若某端存在尚未提交的本地编辑态输入（dirty
     form），应保护用户输入不被静默覆盖，由 App 实时提示远端状态已更新供用户刷新或合并。
   - CLI 输出与 MCP `session_open` 返回结果明确标识本次为复用（如
     `reused: true`）或新建会话，并返回 `sessionId`、`webUrl` / `viewUri`
     等入口信息。
4. **显式新建独立会话选项**：
   - CLI `ipab open` 与 MCP `session_open` 提供显式开关（如 CLI `--new`、MCP
     `newSession: true`），允许显式绕过复用，启动新的独立 `OpenSession`。

### 目标二：CLI `ipab open` 与 `ipab exec` 统一改为 Daemon 托管即时返回

1. **默认立即返回**：
   - `ipab open` 与 `ipab exec` 均统一委托 Daemon 创建或复用托管 Session；
   - 启动/复用就绪并按需打开浏览器（除非
     `--no-open`）后，CLI 输出会话信息（`sessionId`、`webUrl`、`reused`
     等）并**立即以退出码 0 返回**，不再前台阻塞终端。
2. **显式等待模式（`--wait`）**：
   - 为需要脚本化等待退出或消费最终输出的场景提供 `--wait` 选项：传入 `--wait`
     时 CLI 阻塞等待该托管 Session 结束并返回其退出状态与结果。
3. **多端生命周期所有权解耦**：
   - 由于 Session 统一由 Daemon 托管，关闭终端、按 Ctrl+C、关闭浏览器标签页或断开 MCP
     Host 连接，均不会误杀正在活跃的共享 Session；
   - 仅通过显式 Finish、Cancel、MCP `session_close` 或 System
     Console 显式关闭操作，才会真正结束该 Session。

### 目标三：App 主动 Save 写回目标 URI（含冲突解决归属 App）

1. **最小权限的受控目标写回原语（Daemon `open-session` 扩展 +
   `@ipab/open-sdk`）**：
   - 当通过可写 `ipab://<swarm>/<path>` URI 打开 `OpenSession`
     时，Host 记录打开时的源 URI 与基线 CID，并向该 Session 授予**仅限于该目标 URI**的受控写回能力（不授予任意 Swarm 写权限）。
   - 非可写 URI 目标（裸 CID、本地目录 / `.car`
     文件）或显式禁用写回能力时，Host 不授予目标写回能力，App 可明确查询并感知当前会话不支持写回源目标（本地目录依然不写回本地文件系统）。
2. **Save 与 Finish 职责分离**：
   - **Save（主动写回）**：由 App（借助 Layer 2 `@ipab/open-sdk`
     提供的标准写回原语与 Save 能力）在会话运行期间主动调用：派生/保存当前模型的 Bundle
     CID，并通过 Host 受控原语携带期望基线
     `expectCid`（CAS 乐观锁）写回目标 URI。
     - Save 成功后，基线 CID 更新为新写入的 CID，**Session 保持活跃**，用户与 Agent 可继续编辑并多次 Save；
     - 后续再次打开同一 `ipab://<swarm>/<path>`
       URI，可自然加载最近一次 Save 写回的最新版本；
     - 若模型相对基线无变更，可跳过冗余写入或按原语返回无变更结果。
   - **Finish（结束会话）**：保持既有语义，仅负责结束会话、提交最终 `outputCid`
     并退出，**Host 不执行隐式自动回写**（App 可按自身交互设计决定是否在 Finish 前提示未保存或主动先调用 Save）。
3. **Conflict Resolution 归属 App**：
   - 当 App 主动调用写回原语时，若目标 URI 当前绑定 CID 与 `expectCid`
     不一致（打开或上次 Save 之后被其他协作者或工具更新），Host 拒绝静默覆盖，并向仍处于活跃状态的 App 返回结构化冲突结果（至少包含
     `expectedCid`、远端当前 `currentCid`
     及目标标识），同时保留已生成的候选 Bundle CID 不丢失。
   - App 在线收到冲突结果后，由 **App 自己 own 冲突解决流程**（例如：读取
     `currentCid`
     对应 Bundle 内容与当前草稿做对比/合并、向用户或 Agent 展示冲突并选择以最新
     `currentCid` 作为新 `expectCid` 强制覆盖、另存或放弃）。
   - `@ipab/open-sdk`
     提供清晰的默认冲突错误/状态表达与可覆盖的冲突处理接口，不强制单一合并算法。

## 范围与非目标

### 本次包含

- Open 语义层的同目标活跃 Session 自动复用（URI / 裸 CID
  / 本地路径+快照 CID，覆盖 CLI `ipab open` 与 MCP `session_open`
  双向互通）及显式新建选项。
- CLI `ipab open` 与 `ipab exec` 统一改为委托 Daemon 托管并默认立即返回，提供
  `--wait` 显式阻塞等待选项。
- Layer 2 Open 语义层（Daemon `open-session` 扩展 +
  `@ipab/open-sdk`）的受控目标 URI 主动 Save 写回原语、CAS 冲突信息返回与 App 侧冲突解决接入能力。
- 配套示例/内置 Open App 与 Demo 验证（如 `open-note` 或独立临时目录中的
  `open-memo` / `memo-doc`）对 Save 写回与复用的端到端验证。
- 直接相关的用户与架构文档更新（如 `docs/open-app.md`）。

### 明确非目标

- **不修改 Layer 0 `@ipab/app-sdk` 与 Layer 1 `@ipab/mcp-apps-sdk`**
  的底层协议或通用抽象。
- **不为 `exec`（`ipab exec` /
  `session_exec`）增加同目标复用或目标 URI 写回语义**。
- **不在 Host 侧实现 Finish 隐式自动回写**。
- **不在 Host 侧实现通用内容合并算法**：Host 只负责 CAS 校验、提供冲突元数据与远端
  `currentCid` 读取能力，conflict resolution 归属 App。
- **不写回本地文件系统**：本地目录或 `.car`
  打开仍为只读快照输入，不自动覆写本地源目录文件。
- **不引入跨主机分布式会话同步或新 CRDT 协同协议**：多端实时同步基于本机 Daemon 托管的单一活跃
  `OpenSession` 内存真源与事件推送/订阅机制。
- **不在 Checkpoint 时更新 Swarm URI**。

## 验收标准

1. **CLI ↔ MCP 双向自动复用**：
   - 先执行 `ipab open ipab://local/demo/memo-doc` 再通过 MCP
     `session_open("ipab://local/demo/memo-doc")`，两者返回同一个 `sessionId`
     且标记为复用；反向（先 MCP 后 CLI）亦然。
   - 裸 CID 目标与本地路径（内容未变、快照 CID 一致）同样按匹配键复用；本地文件内容变化产生新快照 CID 或显式指定不同 App 时不误复用。
   - 任一端修改内存状态（`revision`
     变化）、Save 或 Finish 后，其他已附着端无需手工刷新页面即可实时感知并同步更新展示；本地未提交输入（dirty）不被静默覆盖。
2. **显式新建隔离会话**：
   - CLI 传 `--new` 或 MCP 传 `newSession: true`
     时，即使同目标已有活跃 Session，也创建全新的独立 `sessionId` 与进程。
3. **CLI 统一即时返回与 `--wait`**：
   - 执行 `ipab open <target>` 或 `ipab exec <app>`
     时，命令在 Daemon 会话就绪后立即返回退出码 0，并输出 `sessionId` / `webUrl`
     / `reused` 等信息；关闭终端或浏览器标签页不会杀死托管中的 Session。
   - 传入 `--wait` 时，CLI 阻塞等待 Session 结束并返回最终退出状态。
   - `ipab exec` / `session_exec` 不参与同目标复用。
4. **App 主动 Save 写回与多次保存**：
   - 通过可写 `ipab://<swarm>/<path>`
     打开后，在 App 内主动触发 Save：目标 URI 更新为新产出的 Bundle CID，且
     **Session 保持活跃**，可继续编辑并再次 Save（第二次 Save 使用更新后的基线
     `expectCid` 成功写回）。
   - 之后重新打开同一 `ipab://<swarm>/<path>`
     URI，加载的是最新一次 Save 写回的版本。
   - 裸 CID 或本地目录打开时，App 明确感知无目标写回能力，不触发任何 URI 或本地目录写回。
5. **Finish 与 Checkpoint 保持纯净语义**：
   - 仅执行 Checkpoint 或未 Save 直接 Finish 时，Host 不会隐式修改目标 URI；Cancel
     / Crash 亦不修改目标 URI。
6. **CAS 冲突保护与 App 自主解决**：
   - 打开 `ipab://<swarm>/<path>`
     后，在 App 调用 Save 前外部将该 URI 更新为其他 CID；
   - App 调用 Save 时，Host 拒绝静默覆盖并返回结构化冲突信息（含 `expectedCid`
     与远端 `currentCid`），且 **Session 保持活跃**；
   - App 可读取 `currentCid` 内容并由自身 conflict
     resolution 逻辑完成合并或用户确认覆盖（传入最新 `currentCid` 作为新
     `expectCid` 重新 Save 成功）。

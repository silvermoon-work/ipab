# 需求规格：OS 风格的 App 协商退出（Graceful Shutdown Negotiation）

> Idea ID：`20261214132658cf`（alias：`graceful-shutdown-negotiation`）
> 本阶段默认 `consensus`：提交当前目录真实 Git tree
> ID 后，须向用户展示并获得明确接受。

## 问题背景

在验收 US-07（`202612140815732f` /
`console-us07-safe-close-and-cleanup`）过程中，暴露出 **System Console /
Daemon 控制面与 App 业务面的依赖方向反转** 问题：

1. **控制面越界理解了 App 类型与领域语义**：当前 System
   Console 与 Daemon 的受控关闭路径会主动判定目标 Session 是否为 `open`
   模式、是否可写（Editor）、是否处于脏态，以及是否暴露 `finish` / `save` /
   `discard` 等特定领域工具，并在 Console 层直接替用户触发 Open App 的
   `save`（甚至引发 Swarm CAS 写回）。
2. **协议演进导致控制面脆弱且补丁不断**：当 `@ipab/open-sdk` 从旧版 `finish`
   演进为新版 `save` + `close`
   时，Console 的「保存退出」直接执行失败（`Session does not expose a downstream finish tool.`）。每当出现新的 App 类型或 SDK 演化，Console 都需要不断追加特判。
3. **交互职责错位与冗余**：在 Console 中暴露 Open
   App 的保存/放弃草稿选项，相当于在手机的「多任务管理器」里替某个文档 App 决定是否保存并写回文件——既造成入口重复，也让控制面背负了本应由 App 自身承担的业务决策。

更合理的架构应类比
**手机/现代操作系统（OS）与应用（App）的生命周期边界**：当 OS（Daemon /
Console）需要关闭一个 App 时，向 App 发送统一的「预先退出通知」，由 App 自己在内部完成协商与收尾（如保存、暂存草稿、释放资源或回报无法退出原因），而不把 Open
App 的 `save` 等业务行为暴露到 Console 这一层。

## 目标与预期结果

1. **反转依赖方向，保持控制面 App 无关**：
   - System Console 与 Daemon 控制面不再判定目标是否为 Open
     App 或 Editor，也不再感知、暴露或调用 App 的领域保存动作（`save` / `finish`
     / `discard`）。
   - 控制面仅提供 OS 级通用生命周期原语：**关闭（协商退出）**、**强制终止（Force
     Kill）**，以及针对已结束会话的**记录清理**。
2. **建立统一的 Host ↔ App 协商退出协议**：
   - 当用户通过 Console（或 Host 触发关闭）请求关闭一个运行中 Session 时，Host 向该 App 发送统一的「预先退出通知」，并在约定宽限期内等待 App 自主收尾并退出。
   - Host 能够清晰区分并向用户诚实反馈协商结果：**已优雅退出**、**App 拒绝/暂不可安全退出（附 App 返回的原因）**、**等待退出超时**或**异常退出**。
3. **由 App（及对应 SDK）自主负责退出前收尾**：
   - Open App（经由 `@ipab/open-sdk`）以及其他类型 App（经由
     `@ipab/app-sdk`）各自在收到协商退出通知后，自主决定并执行内部收尾逻辑（例如安全保存或暂存本地草稿后再退出，或在无法安全自动处理时明确告知原因）。
   - 显式的业务保存、冲突解决与发布操作保留在 App 自身的交互边界内，不再上浮到 Console。
4. **守住数据安全与诚实反馈底线**：
   - 协商退出失败、被 App 拒绝或超时时，Host **绝不静默升级为 Force Kill**
     导致未保存数据静默丢失；用户可据此决定回到 App 处理、重试或显式执行 Force
     Kill。

## 范围与非目标

### 本次范围

- 定义 Host（Daemon）与下游 App 之间通用的「协商退出（预先通知 →
  App 自主收尾/响应 → 进程退出确认）」生命周期协议、状态与结果契约。
- 改造 Daemon 会话控制层与 System Console（前后端）：
  - 移除 Console/Daemon 受控关闭路径对 `open` / `readOnly` / `dirty` /
    `hasSaveTool` / `hasFinishTool` 与 `save` / `discard` 动作的业务耦合；
  - 将运行中会话的 Console 结束入口统一为 **关闭（协商退出）** 与
    **强制终止（Force Kill）**，并在 UI 中如实展示协商退出的结果与原因。
- 改造 `@ipab/app-sdk`、`@ipab/open-sdk` 及仓库内内置/示例 App（如
  `open-note`、`system-console`、`swarm-explorer`、`template-viewer`、`testcase-viewer`
  等），接入统一的协商退出通知处理与默认收尾策略。
- 明确对尚未接入新协商退出通知的存量/旧版 App 的兼容降级行为。
- 补充和更新相应的自动化测试（单元测试、集成测试、Console UI 测试）与相关文档。

### 非目标

- **不在 Console 中提供 App 业务级保存、编辑、CAS 冲突解决或 Swarm 发布能力**。
- **不改变既有安全红线**：关闭会话绝不自动向远端 Swarm 发布内容，也不修改独立 pin。
- **不重构已结束会话的历史记录清理与输出守卫语义**（`remove` /
  `remove-with-output` 的既有安全约束保持不变）。
- **不直接修改外部第三方仓库中的 App 源码**（通过清晰的协议文档与 Host 侧兼容降级保障平滑过渡）。

## 验收标准

1. **AC-01（控制面零 App 业务耦合）**：System
   Console 前后端及 Daemon 的受控关闭接口不再依据 App 是否为 Open /
   Editor 区分关闭动作，不再在 Console 暴露或调用 `save` / `finish` /
   `discard`；运行中非自身会话在 Console 中统一仅展示「关闭（协商退出）」与「强制终止（Force
   Kill）」。
2. **AC-02（统一协商退出闭环）**：在 Console 对运行中会话触发「关闭」时，Host 向 App 发送统一的预先退出通知并等待其收尾退出；UI 能够准确区分并诚实展示「已优雅退出」「App 拒绝/暂不可退出（显示 App 原因）」「等待超时（未强杀）」「进程异常退出」四种结果。
3. **AC-03（Open Editor App 自主收尾）**：以可编辑的 Open App（如
   `open-note`）为例，存在未保存编辑时通过 Console 触发「关闭」，不再出现
   `Session does not expose a downstream finish tool.`
   等错误，也不由 Console 越界调用业务
   `save`；由 App 自身按其 SDK 协商退出机制完成安全收尾（不静默丢失用户未保存改动，且不自动发布）。
4. **AC-04（全类型 App 一致体验）**：只读 Viewer、独立 `exec`
   App 以及存在嵌入式子 Session 的场景均遵循同一套协商退出与 Force
   Kill 语义；System Console 自身会话仍保持自关保护。
5. **AC-05（兼容降级与防误杀）**：对未注册协商退出处理器的存量 App，Host 提供明确且安全的兼容降级关闭路径；任何协商失败或超时均不得静默升级为 Force
   Kill，用户可通过显式 Force Kill 终结无响应进程。
6. **AC-06（测试与真实验收）**：相关自动化测试完整覆盖上述场景，仓库全量检查（`pnpm check`）通过，并在本机真实 Daemon +
   VS Code MCP Apps 环境中完成端到端人工验收。

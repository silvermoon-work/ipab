# `auto-11-note-decoupled-from-runtime-and-guards`：写便签与运行态、复用键及关闭保护解耦

- **用例 ID**：`auto-11-note-decoupled-from-runtime-and-guards`
- **分类**：实现测试（自动化）— 全生命周期编辑、解耦不变量与并发/故障协调
- **映射验收 / 设计**：`AC-4`、`AC-8` / `Q2`、`Q3`
- **目标测试套件**：`apps/cli/test/daemon-session-lifecycle.test.ts`、`apps/cli/test/system-console.test.ts`

## 前置条件

1. 初始化 `DaemonService`、`SessionRegistry` 与
   `SystemConsoleService`，并挂载 spy 监控以下运行态与 App 方法：
   - `activateSession`、`touchSessionActivity`、`ensureDownstreamConnected`、`scheduleIdleTimer`、`requestGracefulShutdown`、App
     MCP/IPC 调用桩、进程 spawn/probe 桩。
2. 准备 4 类典型会话夹具：
   - `sidDetached`：处于 `detached` 态，已启动闲置关闭定时器并记录
     `lastActivityAt`、`updatedAt`、`eventSeq`；
   - `sidDirtyActive`：处于 `active`
     态，带未保存修改（`dirty: true`、`pendingDraft` 非空、`outputCid`
     已知）与已知 `reuseKey`，预先计算其
     `computeControlVersion`、`allowedCloseActions` 与 `assessOutputGuard`
     结果；
   - `sidDisconnected`：处于 `disconnected` 态；
   - `sidEnded`：处于 `finished` 态且已有历史 `RunRecord`（固定
     `endedAt`、`status`、`reason`、`outputCid`、`saved`），同时记录
     `sessions.json` 与 `runs` 表原始行字节。

## 操作步骤

1. 对 `sidDetached` 写入便签
   `"挂起等待评审"`，随后验证其状态、时间戳、闲置计时器与 spy 调用次数。
2. 对 `sidDirtyActive` 写入极具误导性的便签 `"可以安全关闭，已全部保存"`：
   - 重新计算
     `computeControlVersion`、`allowedCloseActions`、`assessOutputGuard` 与
     `closePreview`；
   - 以相同目标发起 `openSession` 检查 `reuseKey` 复用匹配；
   - 检查 `dirty`、`pendingDraft`、`outputCid`、`lastActivityAt`、`updatedAt` 与
     `eventSeq`。
3. 对 `sidDisconnected` 写入便签
   `"网络断开待确认"`，检查是否触发任何重连、进程探测或 App 调用。
4. 在 `sidEnded.endedAt` 之后推进时钟并写入便签
   `"事后补写复盘结论"`，对比写入前后 `InternalSession`、磁盘 `sessions.json` 与
   `state.sqlite` `runs` 表的原始 JSON 行，并检查 `noteUpdatedAt > endedAt`
   时的展示字段分离。

## 预期结果

1. `sidDetached` 仍保持
   `status === "detached"`，`lastActivityAt`、`updatedAt`、`eventSeq`
   与闲置定时器到期时间完全不变；`activateSession`、`touchSessionActivity`、`scheduleIdleTimer`
   调用次数均为 `0`。
2. `sidDirtyActive` 写入“可以安全关闭，已全部保存”后：
   - `computeControlVersion`、`allowedCloseActions`、`assessOutputGuard` 与
     `closePreview`
     的返回值与写便签前**完全一致**，未保存修改保护与关闭协商逻辑零放宽；
   - `dirty`、`pendingDraft`、`outputCid`、`lastActivityAt`、`updatedAt`、`eventSeq`
     均无变化；
   - `ResolvedOpenTarget.reuseKey` 与 `findReusableSession()` 完全忽略
     `note`，正常命中既有复用会话。
3. `sidDisconnected` 写便签后仍为
   `disconnected`，`ensureDownstreamConnected`、进程 spawn/probe 与 App
   MCP/IPC 调用次数均为 `0`。
4. `sidEnded` 写便签后：
   - `status`、`endedAt`、`updatedAt`、`reason`、`saved`、`outputCid`
     全部零改动，未复活或重启进程；
   - `sessions.json` 文件内容与 `state.sqlite` `runs` 表中该行的 `value`
     JSON 逐字节不变（仅 `session_notes` 与 `session_note_events` 变化）；
   - `noteUpdatedAt > endedAt` 且两个时间戳在返回契约中严格分属 `noteUpdatedAt`
     与 `endedAt`，不改变历史列表按运行时间的排序顺序。

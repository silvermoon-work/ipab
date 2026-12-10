# 需求规格：执行结果的便捷访问（`ipab fs cat`、裸 CID 直读、`local` 实挂载与 MCP 对称性）

> **Idea ID**：`202612100543e9be` **承接背景**：Phase
> 1（`202612090906ae07`）已确立 **Local Swarm 是单机虚拟 OS 的根域（类比 Unix
> `/`）**。

## 问题背景

在实操验收 `ipab exec ipab://local/...` 时，检查与消费执行结果存在三类明显缺口：

1. **缺少直接读取普通 UnixFS 文件与裸 CID 的 `ipab fs` 能力**：
   - `ipab get <CID>` 强校验
     `.bundle.yaml`（Bundle 语义）并将整棵树解包到宿主机目录，无法直接查看普通 UnixFS 文件或原始块内容。
   - `ipab fs` 当前仅提供 `ls` / `stat` / `set` / `rm`，既没有 `cat`
     命令输出文件内容，也不支持直接对裸 `<CID>`（或 `<CID>/<subpath>`）与
     `ipab://` URI 执行 `ls` / `stat` / `cat`；用户只能先手动 `ipab fs set`
     挂载到某个 Swarm 路径后再查看。
2. **执行产出未挂载到 `local` FS，且 SQLite 持独立 retention hold**：
   - `ipab exec` / `ipab open` 结束后仅在终端打印 `Execution: <runId>` 与
     `Output: <cid>`，用户与 Agent 必须手工复制 CID 才能进一步检查产物。
   - 同时，SQLite `runs` 表目前为每条带 `outputCid` 的历史记录单独创建
     `history:<runId>` retention hold，导致本地 GC 强引用根分散在 `local`
     Swarm 与 SQLite 两处，增加状态机与清理复杂度。
3. **Daemon MCP `fs_*` 工具与 CLI 不对称**：
   - MCP 缺少 `fs_cat` 工具，Agent 无法直接读取普通 UnixFS 文件内容。
   - MCP `fs_stat`
     处理裸 CID 时默认按 Bundle 检查，对普通文件/目录会失败；`fs_ls`
     不支持裸 CID 与 `recursive`/`all`；`fs_history` 未关联 `local`
     FS 挂载路径。

## 目标与预期结果

围绕「**执行结果的便捷访问**」这一核心目标，完成后应达成以下可观察结果：

1. **执行产出实挂载到 `local` FS**：
   - 当 `exec` / `open` 产生有效 `outputCid` 时，将其真实挂载（bind）到 `local`
     Swarm UnixFS 树的 `runs/<runId>/output` 路径下。
   - 终端诊断输出、执行记录及 `history show` / `history list`
     等查询入口明确展示对应的 `local` 挂载路径，用户与 Agent 无需手动 `fs set`
     即可直接 `ls` / `stat` / `cat`。
2. **以 `local` 实挂载收敛 GC 根（SQLite 弱引用）**：
   - 借助 `local` Swarm 唯一的 HEAD
     retention 保护（`local-swarm-head`），新产生的执行记录在 SQLite `runs`
     表中对 `outputCid` 改为**弱引用**，不再为新记录创建独立的 `history:<runId>`
     retention hold/pin。
   - 用户只需通过 `ipab fs rm` 移除 `local`
     中的挂载路径即可释放对产物的强引用，让本地 GC 模型收敛为单一的「可达性即保留」。
   - 既有存量历史记录（仍带有 `retention.owned === true`
     的旧记录）保持向后兼容，可正常读取与释放旧 hold。
3. **`history remove` 默认不删挂载，支持额外参数连带删除**：
   - `ipab history remove` 默认仅删除 SQLite 执行审计记录与关联日志，不自动修改
     `local` Swarm 中的 `runs/<runId>/output` 挂载。
   - 提供显式参数（具体选项名在技术规格阶段确定），允许用户在删除历史记录时一并清理对应的
     `local`
     挂载路径（若挂载已被用户提前移除或覆盖，应安全处理而非破坏无关内容）。
4. **新增 `ipab fs cat` 并统一 `fs ls` / `fs stat` / `fs cat` 的直读寻址**：
   - 新增
     `ipab fs cat <TARGET>`，可直接读取普通 UnixFS 文件与原始块内容并输出到 stdout（支持管道流式透传、TTY 下的二进制安全保护、字节偏移/长度控制，以及
     `--json` 结构化输出）。
   - `ipab fs cat`、`ipab fs ls`、`ipab fs stat`
     统一支持三类目标寻址：当前/指定 Swarm 的普通路径、`ipab://<swarm>/<path>`
     URI，以及裸 `<CID>` / `<CID>/<subpath>`
     直接内容寻址（不要求先挂载到 Swarm）。
5. **MCP `fs_*` 工具与 CLI 保持对称**：
   - Daemon MCP 新增 `fs_cat` 只读工具；增强 `fs_ls` 与 `fs_stat`，使其同样支持
     `ipab://` URI、裸 `<CID>` / `<CID>/<subpath>`
     以及普通 UnixFS 文件/目录（不再假定裸 CID 必为 Bundle）；在 `fs_history`
     返回结果中关联对应的 `local` 挂载路径。

## 范围与非目标

### 本次范围

- `ipab fs cat` CLI 命令、Daemon HTTP 接口与客户端调用。
- `ipab fs ls` / `ipab fs stat` / `ipab fs cat`
  的统一目标解析（Swarm 路径、`ipab://` URI、裸 `<CID>` 与 `<CID>/<subpath>`）。
- `exec` / `open` 收尾阶段将 `outputCid` 实挂载到 `local` Swarm
  `runs/<runId>/output`（含并发写入串行化/重试及挂载失败时的容错与清晰提示）。
- 新执行记录在 SQLite `runs` 中改为弱引用（不再新建 `history:<runId>`
  hold），兼容存量带 hold 记录的读取与删除。
- `ipab history remove` 的默认行为调整与显式连带删除挂载参数。
- Daemon MCP `fs_cat`、`fs_ls`、`fs_stat`、`fs_history`
  对称性增强与相关 CLI 帮助文本更新。

### 明确非目标

- **不改变 `ipab get` 与 MCP `fs_get` 的 Bundle 语义**：`ipab get`
  继续负责校验并解包完整 Bundle 到本地目录；MCP `fs_get`
  继续负责读取 Bundle 结构与元数据。
- **不将 `runs/<runId>/output` 同步至 Remote Swarm**：执行产出挂载仅属于单机
  `local` Swarm（遵循 Phase 1 本地运行时态边界）。
- **不在本次引入 `runs/` 自动过期/配额 GC 调度器**：空间清理交由用户通过
  `ipab fs rm` 或带参数的 `ipab history remove` 显式触发。
- **不在 `runs/<runId>/` 下强制合成额外元数据/日志文件**（如
  `meta.json`、`stdout.log`），保留 `runs/<runId>/output` 层级以便未来平滑扩展。
- **不扩展 `ipab fs set` / `ipab fs rm`
  为裸 CID 写入**：写/删操作仍面向明确 Swarm 的命名空间路径。

## 验收标准

1. **裸 CID 与 `ipab://` 直读**：
   - 对任意未挂载到任何 Swarm 的普通 UnixFS 文件或目录 CID，可直接执行
     `ipab fs stat <CID>`、`ipab fs ls <CID>`、`ipab fs cat <CID>`
     以及带子路径的 `<CID>/<subpath>`，均无需先 `fs set` 且不要求存在
     `.bundle.yaml`。
   - 对 `ipab://<swarm>/<path>` URI 及常规 Swarm 路径，上述三个命令均行为一致。
2. **`ipab fs cat` 行为与边界**：
   - 文本文件直接输出原始内容；非 TTY 管道下可无损透传二进制字节；TTY 下遇到二进制内容默认拒绝并给出明确指引（支持显式强制输出）。
   - 支持按字节范围/上限读取；目标为目录时返回明确错误并提示改用
     `ipab fs ls`；支持 `--json` 输出结构化内容与截断标记。
3. **`exec` / `open` 实挂载与并发安全**：
   - 执行有产出的 App 后，可通过
     `ipab fs ls runs/<runId>/output`、`ipab fs stat runs/<runId>/output`、`ipab fs cat runs/<runId>/output/<file>`
     直接浏览与读取产物（含对应的 `ipab://local/runs/<runId>/output` 形式）。
   - 并发执行多个 `exec` 时，所有成功产出均能稳定挂载到各自的
     `runs/<runId>/output`，不因 `local` HEAD 竞争而静默丢失。
4. **SQLite 弱引用与 GC 简化**：
   - 新执行记录不再在 Store 中创建 `history:<runId>` 独立 retention hold；删除
     `runs/<runId>/output`（或
     `runs/<runId>`）后，若无其他引用或显式 pin，产物不再被系统强保留。
   - 存量带有 `retention.owned === true` 的旧历史记录仍可被
     `ipab history remove` 正确释放旧 hold。
5. **`history remove` 挂载联动边界**：
   - 默认执行 `ipab history remove` 仅删除 SQLite 记录与日志，`local` 中
     `runs/<runId>/output` 保持不变。
   - 传入显式连带删除参数时，同时移除对应 `local`
     挂载路径（若挂载已不存在则安全跳过）。
6. **MCP `fs_*` 对称性**：
   - MCP 客户端可通过 `fs_cat` 读取普通 UnixFS 文件（支持 `ipab://`、裸 `<CID>`
     与 `<CID>/<subpath>`），通过 `fs_stat` / `fs_ls` 检查任意非 Bundle CID 与
     `runs/<runId>/output`，并从 `fs_history` 获取对应挂载路径。

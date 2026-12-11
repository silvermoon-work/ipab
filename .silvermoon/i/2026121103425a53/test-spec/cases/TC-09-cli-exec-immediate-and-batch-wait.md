# TC-09-cli-exec-immediate-and-batch-wait：CLI `ipab exec` 即时返回与批处理 App `--wait` 兼容

## 对应需求/技术规格

- 需求规格：架构归属与核心原则 2；目标二第 1、2 条；验收标准 3
- 技术规格：`technical-spec/Supplemental.md` Q2（`POST /v1/sessions/exec`
  支持 MCP App 与无 `ipab.mcp` 通道的普通批处理 App，默认即时返回、`--wait`
  等待退出码与结果）

## 前置条件

1. 测试环境运行本地 Daemon。
2. 已准备两个独立可执行 App：
   - `mcpExecApp`：建立 `ipab.mcp` 通道并暴露工具与 UI 视图的交互式 App；
   - `batchExecApp`：不建立 `ipab.mcp`
     通道、快速执行后以指定退出码退出的普通批处理 App（支持正常退出 0 与失败退出非 0）。

## 操作步骤

1. 运行 `ipab exec <mcpExecApp> --no-open --json`（不传
   `--wait`），记录退出码与输出 JSON。
2. 验证 CLI 返回后，`mcpExecApp` 对应的 Daemon Session 仍保持活跃；再次运行
   `ipab exec <mcpExecApp> --no-open --json`，确认创建了新
   `sessionId`（不复用）。
3. 运行 `ipab exec <batchExecApp> --no-open --json`（不传
   `--wait`），记录退出码与输出 JSON。
4. 运行
   `ipab exec <batchExecApp> --no-open --wait --json`（正常退出场景），记录退出码与输出 JSON。
5. 运行 `ipab exec <batchExecApp> -- --fail`（搭配 `--no-open --wait`
   模拟非 0 退出），记录退出码与错误输出。

## 预期结果

1. 步骤 1 立即返回退出码 `0`，输出包含 `sessionId`、`runId`、`webUrl` 与
   `status`，且 Daemon 托管进程在 CLI 返回后持续运行。
2. 步骤 2 返回不同于步骤 1 的新 `sessionId`，验证 `exec` 不参与复用。
3. 步骤 3 中 `batchExecApp` 不因未建立 `ipab.mcp`
   通道而误报启动失败，CLI 正常返回退出码 `0`，返回
   `{ session, tools: [], views: [] }` 对应结构。
4. 步骤 4 中 `--wait` 等待 `batchExecApp` 完成，返回退出码 `0` 及最终结果（如
   `outputCid` / 状态）。
5. 步骤 5 中 `--wait` 准确透传批处理 App 的非 0 退出码与错误信息。

# deploy-01：全量质量门禁与真实 Daemon 构建切换

- **用例 ID**：`deploy-01-build-gate-and-local-daemon-refresh`
- **类别**：部署测试（构建门禁与本机真实 Daemon 升级）
- **映射 AC / 设计问题**：`AC-1`、`AC-2`、`AC-6`、`AC-7`、`AC-8` /
  `Q1`、`Q4`、`Q5`、`Q6`
- **执行载体**：本机工作区（`pnpm` + Node `.node-version`）+ 本机真实 IPAB
  Daemon

## 前置条件

- 工作区包含完整的统一 Session / Run 身份与便签实现代码，依赖已通过
  `pnpm install` 对齐。
- 本机已安装或可运行 `ipab` CLI，并已定位本机 Daemon 状态目录（默认数据目录下的
  `state.sqlite` 与 `sessions.json`）。

## 操作步骤

1. **执行根目录全量质量门禁与产物构建**：
   - 在仓库根目录运行 `pnpm check`（覆盖
     `format-check`、`build`、`lint-package`、`typecheck`、`lint`、`test-ci`）。
   - 确认 `bundles/system-console` 内置产物与 `apps/cli/dist`
     均为最新构建，且全局链接（如需运行 `pnpm link-cli`）指向当前构建产物。
2. **记录升级前状态快照**：
   - 备份当前真实数据目录中的 `state.sqlite`（含 `-wal`/`-shm` 如存在）与
     `sessions.json` 至测试备份目录。
   - 使用只读查询记录升级前 `state.sqlite` 的 `PRAGMA user_version`、`runs`
     行数、`holds` 行数，以及 `sessions.json` 的 `v` 字段与条目数。
3. **重启切换本机真实 Daemon**：
   - 执行 `ipab daemon restart`（若未运行则执行 `ipab daemon start`）。
   - 执行 `ipab daemon status` 与 `ipab doctor` 验证进程健康与存储状态。
4. **校验状态库与会话文件平滑升级至 v3**：
   - 检查
     `state.sqlite`：`PRAGMA user_version`、`PRAGMA journal_mode`、`sqlite_master`
     中 `session_notes` 与 `session_note_events` 建表定义，以及 `runs`、`holds`
     行数对比。
   - 检查 `sessions.json` 的顶层字段与会话条目结构。

## 预期结果

- `pnpm check` 全量零警告、零错误通过，`apps/cli` 与 `bundles/system-console`
  产物完整生成。
- `ipab daemon restart` 成功切换到新构建 Daemon，`ipab daemon status`
  显示健康运行，`ipab doctor` 无异常报错。
- `state.sqlite` 已无损升级至 `PRAGMA user_version = 3`，维持
  `journal_mode = wal`，存在 `session_notes` 与 `session_note_events`（主键
  `(session_id, seq)`），原有 `runs` 与 `holds` 数据行数与内容零丢失。
- `sessions.json` 已原子升级为 `v: 3`，不再包含
  `nextSessionNumber`，所有会话条目 `sessionId` 均为规范 UUID。

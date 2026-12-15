# deploy-03：重启持久化、多端冲突处理与删除拦截实测

- **用例 ID**：`deploy-03-daemon-restart-persistence-and-conflict-recovery`
- **类别**：部署测试（端到端实机验证）
- **映射 AC / 设计问题**：`AC-3`、`AC-6`、`AC-7` / `Q2`、`Q4`、`Q6`、`Q7`
- **执行载体**：本机真实 CLI + Daemon + System Console（浏览器 Web UI）+ 本机
  `state.sqlite`

## 前置条件

- 已完成 `deploy-01`，本机最新 Daemon 与 System Console 浏览器界面可用。
- 已新建一个测试会话 `<uuid>`（`ipab open <target>`）。

## 操作步骤

1. **多步变更后重启真实 Daemon 校验持久化**：
   - 通过 CLI 依次执行：
     1. `ipab session note <uuid> "步骤1：初始便签"`
     2. `ipab session note <uuid> "步骤2：修改内容"`
     3. `ipab session note <uuid> --clear`
     4. `ipab session note <uuid> "步骤4：清空后重设"`
   - 记录当前 `noteUpdatedAt` 与 `noteVersion = 4`。
   - 执行 `ipab daemon restart`。
   - 重启后运行
     `ipab session note <uuid> --json`、`ipab session note <uuid> --history --json`，并在 Console 刷新核对
     `<uuid>` 的当前便签与 `变更历史`。
2. **多端并发冲突恢复（路径一：`加载最新`）**：
   - 在 Console 打开 `<uuid>` 详情并点击 `编辑`（前端持有
     `noteVersion = 4`），输入草稿 `"Console 草稿 A"`（暂不保存）。
   - 在终端执行 `ipab session note <uuid> "CLI 并发写入 v5"`（服务端升级至
     `noteVersion = 5`）。
   - 回到 Console 点击 `保存`，观察冲突提示与草稿状态，随后点击 `加载最新`。
3. **多端并发冲突恢复（路径二：`覆盖保存`）**：
   - 在 Console 点击 `编辑`（此时持有 `noteVersion = 5`），输入草稿
     `"Console 草稿 B（强制保留）"`（暂不保存）。
   - 在终端执行 `ipab session note <uuid> "CLI 并发写入 v6"`（服务端升级至
     `noteVersion = 6`）。
   - 回到 Console 点击 `保存` 触发冲突，核对草稿保留后点击 `覆盖保存`。
   - 执行 `ipab session note <uuid> --history --limit 3` 核查最新事件链。
4. **显式删除拦截与无残留核验**：
   - 关闭会话并执行显式删除：`ipab session close <uuid>` 后执行
     `ipab session rm <uuid>`。
   - 尝试通过 CLI 写入 `ipab session note <uuid> "删后写入"`，并尝试调用 Daemon
     HTTP `PUT /v1/sessions/<uuid>/note`（`expectedNoteVersion: 7`）。
   - 运行 `ipab session list --all` 并只读查询本机 `state.sqlite` 中
     `session_notes` 与 `session_note_events` 针对 `<uuid>` 的记录数。

## 预期结果

- 步骤 1 中，重启前后
  `note === "步骤4：清空后重设"`、`noteUpdatedAt`、`noteVersion === 4` 以及
  `#1..#4`（含 `#3` 清空事件）全部完整无丢失。
- 步骤 2 中，Console 点击 `保存` 收到 `NOTE_VERSION_CONFLICT` 后保留
  `"Console 草稿 A"` 不丢失并展示服务端最新 `"CLI 并发写入 v5"`；点击 `加载最新`
  后编辑区更新为 `"CLI 并发写入 v5"`、版本号同步至 `5` 且冲突提示消除。
- 步骤 3 中，Console 点击 `保存` 触发冲突并保留
  `"Console 草稿 B（强制保留）"`；点击 `覆盖保存` 后携带
  `expectedNoteVersion = 6` 成功落盘至 `noteVersion = 7`，且事件 `#7` 记录
  `previousNote: "CLI 并发写入 v6"`、`nextNote: "Console 草稿 B（强制保留）"`。
- 步骤 4 中，删后 CLI 写入以非零退出码失败、HTTP 返回
  `404 SESSION_NOT_FOUND`；`session list --all` 未重建 `<uuid>`；`state.sqlite`
  中 `session_notes` 与 `session_note_events` 对应 `<uuid>` 均为 `0` 行。

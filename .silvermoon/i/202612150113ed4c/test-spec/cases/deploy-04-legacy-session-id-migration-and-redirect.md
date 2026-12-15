# deploy-04：旧 `sN` 状态迁移与 `/ui/sessions/sN` 重定向实测

- **用例 ID**：`deploy-04-legacy-session-id-migration-and-redirect`
- **类别**：部署测试（端到端实机验证）
- **映射 AC / 设计问题**：`AC-2`、`AC-3`、`AC-5` / `Q1`、`Q5`
- **执行载体**：独立隔离状态目录 + 本机真实构建的 Daemon + CLI + `curl`
  / 真实浏览器

## 前置条件

- 已完成 `deploy-01` 构建。
- 已准备一个独立临时隔离的 Daemon 状态目录（避免污染日常数据），并在其中构造：
  1. `state.sqlite`（v2）包含一条已有历史 `RunRecord`，主键
     `id = "<existing-uuid>"`（例如 `11111111-2222-4333-8444-555555555555`）；
  2. `sessions.json`（`v: 2`，含 `nextSessionNumber: 4`）包含两条旧记录：
     - `s1`：`sessionId: "s1"`, `runId: "<existing-uuid>"`,
       `status: "finished"`（或用于验证浏览器跳转的带有效 `uiToken`
       活跃/可达会话记录）；
     - `s2`：`sessionId: "s2"`, `runId: null`,
       `openedAt: "2026-12-10T08:00:00.000Z"`, `status: "finished"`（缺少
       `runId` 的旧记录）。

## 操作步骤

1. **启动真实 Daemon 触发 v2 → v3 自动迁移**：
   - 指向隔离状态目录启动真实 Daemon，等待就绪。
   - 检查回写后的 `sessions.json` 内容与 `state.sqlite` `runs` 表。
2. **验证旧 `sN` 在 CLI / HTTP / Console 中的兼容查找与便签写入**：
   - 执行 `ipab session show s1 --json` 与 `ipab session show s2 --json`。
   - 执行 `ipab session note s1 "旧编号迁移后补记"` 与
     `GET /v1/sessions/s1/note`。
   - 在 System Console 界面或 `console_session` 工具中分别通过 `s1` 与
     `<existing-uuid>` 查看详情。
3. **验证浏览器宿主旧链接 302 重定向**：
   - 使用 `curl -i`（不跟随重定向）请求
     `http://127.0.0.1:<port>/ui/sessions/s1?token=<uiToken>`。
   - 在真实浏览器地址栏打开上述旧链接
     `http://127.0.0.1:<port>/ui/sessions/s1?token=<uiToken>`，观察地址栏变化与页面加载结果。
4. **验证显式删除后旧别名立即失效**：
   - 执行 `ipab session rm s1`。
   - 再次运行 `ipab session show s1`、`GET /v1/sessions/s1/note` 与请求
     `/ui/sessions/s1?token=<uiToken>`。
   - 停止该隔离 Daemon 并清理临时测试目录。

## 预期结果

- 步骤 1 中，`sessions.json` 已原子迁移为 `v: 3` 且移除 `nextSessionNumber`：
  - 原 `s1` 迁移为规范 `sessionId = "<existing-uuid>"`（未生成新 UUID，原 `runs`
    与产物归属不变）并保留 `legacySessionId: "s1"`；
  - 原 `s2` 确定性派生出合法 RFC 4122 UUID、`runId` 仍为 `null`（`state.sqlite`
    `runs` 表绝不伪造新 `RunRecord`）并保留 `legacySessionId: "s2"`。
- 步骤 2 中，CLI、HTTP 与 Console 使用 `s1` / `s2`
  均可准确定位原记录，返回数据中的 `sessionId` 均已规范化为对应 UUID，对 `s1`
  写入的便签准确关联在 `<existing-uuid>` 上。
- 步骤 3 中，`curl -i` 返回 `302 Found` 且 `Location` 指向
  `/ui/sessions/<existing-uuid>?token=<uiToken>`；真实浏览器自动跳转至规范 UUID 地址并正常加载视图且设置
  `Path=/ui/sessions/<existing-uuid>` Cookie。
- 步骤 4 中，`session rm s1` 清理规范记录、旧别名映射及关联便签；删除后所有 `s1`
  查询与旧链接均明确返回 `404 SESSION_NOT_FOUND`，绝不误指向其他会话。

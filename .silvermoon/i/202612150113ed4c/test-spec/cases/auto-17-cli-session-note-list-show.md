# auto-17：CLI `session note` / `session list` / `session show` 契约

- **用例 ID**：`auto-17-cli-session-note-list-show`
- **类别**：自动化实现测试
- **映射 AC / 设计问题**：`AC-3`、`AC-5`、`AC-6`、`AC-7` / `Q3`、`Q6`、`Q7`
- **目标测试套件**：`apps/cli/test/cli-redesign.test.ts`、`apps/cli/test/cli-redesign-coverage.test.ts`

## 前置条件

- 已启动测试 Daemon（或注入测试 `DaemonClient`）并注册两条会话：
  - `S_a`：当前无便签（`note: null`, `noteUpdatedAt: null`, `noteVersion: 0`）；
  - `S_b`：已结束历史会话（含 `status: "finished"`,
    `endedAt: "2026-12-15T00:10:00.000Z"`）。

## 操作步骤

1. **查询空便签与设置（自动版本 CAS）**：
   - 运行 `ipab session note ${S_a}` 与 `ipab session note ${S_a} --json`。
   - 运行
     `ipab session note ${S_a} "第一行说明\n第二行超过四十字符的长便签内容用于验证列表单行截断效果"`（不传
     `--expect-version`）。
2. **显式 `--expect-version` 严格 CAS 与冲突处理**：
   - 运行 `ipab session note ${S_a} "版本一致更新" --expect-version 1`。
   - 运行
     `ipab session note ${S_a} "过期版本更新" --expect-version 1`（此时最新为
     `2`）。
3. **清空便签与历史分页查询**：
   - 运行 `ipab session note ${S_a} --clear --expect-version 2`。
   - 运行 `ipab session note ${S_a} --history --limit 2 --order desc` 与
     `--json`。
   - 使用上一页输出的 `nextCursorSeq` 运行
     `ipab session note ${S_a} --history --limit 2 --order desc --before-seq <nextCursorSeq>`。
4. **互斥参数校验**：
   - 依次运行：
     - `ipab session note ${S_a} "冲突" --clear`
     - `ipab session note ${S_a} "冲突" --history`
     - `ipab session note ${S_a} --clear --history`
     - `ipab session note ${S_a} --history --before-seq 3 --after-seq 1`
5. **`session list` 与 `session show` 展示契约**：
   - 为 `S_b` 写入超过 40 字符的多行便签，保持 `S_a`
     当前为已清空状态（`note: null`）。
   - 运行 `ipab session list --all` 与 `ipab session list --all --json`。
   - 分别运行 `ipab session show ${S_b}`、`ipab session show ${S_a}` 及对应
     `--json`。

## 预期结果

- 步骤 1 中，空便签文本输出 `No note set (version: 0).`，`--json` 返回
  `{ sessionId, note: null, noteUpdatedAt: null, noteVersion: 0 }`；未传
  `--expect-version` 时 CLI 先调用 `GET /note` 获取 `version = 0` 再提交
  `PUT /note` 成功写入 `noteVersion = 1`。
- 步骤 2 中，`--expect-version 1` 成功升级为 `2`；随后持过期
  `--expect-version 1` 写入返回非零退出码（`1`），`stderr` 明确报告
  `NOTE_VERSION_CONFLICT` 及服务端最新便签与版本号 `2`。
- 步骤 3 中，`--clear` 提交 `note: null` 升级为
  `noteVersion = 3`；`--history --limit 2` 按倒序输出
  `SEQ`、`TIME`、`BEFORE`、`AFTER`（含 `#3` 与 `#2`）以及翻页提示
  `--before-seq 2`，携带 `--before-seq 2` 查询返回 `#1` 且
  `nextCursorSeq: null`。
- 步骤 4 中，四条互斥命令均以非零退出码退出并输出参数校验错误，不发出写请求。
- 步骤 5 中：
  - `session list --all` 表头末尾含 `NOTE` 列：`S_b` 渲染为单行压缩且长度
    `<= 40` 字符的截断摘要，`S_a` 显示 `-`；`--json` 每条记录均含
    `note`、`noteUpdatedAt`、`noteVersion`。
  - `session show ${S_b}` 在基本信息后独立渲染
    `Note`、`Note Updated At`、`Note Version`，与 `Status`、`Ended At`、`Run`
    区块明确分离；
  - `session show ${S_a}`（无当前便签）的人类可读输出不渲染多余的空 `Note`
    噪音行，而 `--json` 完整包含
    `{ note: null, noteUpdatedAt, noteVersion: 3 }`。

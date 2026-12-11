# TC-07-cli-open-immediate-return-and-new：CLI `ipab open` Daemon 托管即时返回与 `--new`

## 对应需求/技术规格

- 需求规格：目标一第 4 条（`--new`）；目标二第 1、3 条（Daemon 托管默认立即返回）；验收标准 2、3
- 技术规格：`technical-spec/Supplemental.md` Q2、`technical-spec/Spec.md`
  Q6（`POST /v1/sessions/open`、`--json` 输出字段、人类可读 `(reused)` 提示）

## 前置条件

1. 测试环境运行本地 Daemon HTTP 服务（含 `/v1/sessions/open`）与本地 Swarm。
2. `ipab://local/demo/note` 已绑定有效 Content Bundle 与 Open App。
3. 浏览器打开逻辑已通过 `--no-open` 或测试桩隔离，不弹出真实系统浏览器。

## 操作步骤

1. 运行 CLI：`ipab open ipab://local/demo/note --no-open --json`，记录退出码、耗时与标准输出 JSON（结果 A）。
2. 在结果 A 对应 Session 仍活跃时，再次运行：`ipab open ipab://local/demo/note --no-open --json`，记录退出码与标准输出 JSON（结果 B）。
3. 再次运行不带 `--json`
   的人类可读输出：`ipab open ipab://local/demo/note --no-open`，记录标准输出文本。
4. 运行带 `--new`
   的命令：`ipab open ipab://local/demo/note --no-open --new --json`，记录结果 C。
5. 通过 Daemon 接口查询当前活跃 Session 列表。

## 预期结果

1. 步骤 1~4 的 CLI 进程均在会话就绪后立即退出，退出码均为 `0`（不前台阻塞）。
2. 结果 A JSON 包含
   `sessionId`、`mode: "open"`、`reused: false`、`status`、`target`、`bundleCid`、`appCid`、`webUrl`，且对应的 Daemon
   Session 在 CLI 退出后仍保持活跃。
3. 结果 B JSON 满足 `sessionId === A.sessionId` 且 `reused === true`。
4. 步骤 3 的人类可读输出明确包含 `A.sessionId`、`reused` 提示及可访问的
   `webUrl`。
5. 结果 C JSON 满足 `sessionId !== A.sessionId` 且
   `reused === false`；Daemon 中同时存在 2 个活跃独立 Open Session。

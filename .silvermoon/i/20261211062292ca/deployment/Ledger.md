# 部署记录（Ledger）

> 本文件是 `deployment`
> 阶段的主入口台账模板（非机器强制），用于记录“部署了哪些东西、验了哪些东西”，可按需调整或在本目录增设支撑文档。默认
> `consensus`：先在既有运维授权下由 Agent
> 自测实际部署结果，提交后由用户亲手操作验证并明确接受，再记录 `deployment` 的
> `accept`（`authority: "user"`）。Check 不会判断部署报告或运行结果的真实性。

## 部署内容（部署了哪些东西）

- **交付分支与提交**：已合入并推送至
  `origin/main`（`625e22ad7b2bb34653194e79078571a076cd3f1a`，包含代码实现提交
  `9f1dcfbc6061ca754ba813890c1794efd52edb56` 与 `implementation/Ledger.md` 提交
  `8b009467`）。
- **构建产物**：
  - `@ipab/hub`：`apps/hub/dist/main.js`（`ipab-hub`）
  - `@ipab/cli`：`apps/cli/dist/main.js`（`ipab` / `ipab daemon`）
  - `@ipab/open-note`：`bundles/open-note/dist/note.car` 与
    `bundles/open-note/dist/app.car`
- **关键变更**：
  - Daemon 进程内统一承载 Remote Hub
    Swarm 注册、签名验证、离线缓存（`hub-cache`）、健康状态与诊断事件写入（`console-diagnostics.sqlite`），通过
    `/v1/swarms/*` 提供 Swarm 中立的统一 API。
  - CLI（`swarm` / `fs` / `open`）、App Session 读写写回与 Daemon `/mcp`
    端点（含 `swarm_list`、`fs_ls`、`fs_cat`
    等工具）全链路统一经由本地 Daemon 访问 `local` 与 Remote Hub Swarm。
- **回滚说明**：如需回滚，可检出 `origin/main` 合入前的提交并重新执行
  `pnpm build`；本变更不破坏既有 `~/.ipab` 数据目录结构。

## Agent 自测记录（验了哪些东西）

在完全隔离的临时目录（未触碰 `~/.ipab`，独立 `HOME`、`--dir`、`--state-dir`
与本地 IPFS block store）使用最新构建产物执行 `TC-06` 端到端联调：

1. **启动自托管 `ipab-hub`**：
   - 执行
     `node apps/hub/dist/main.js init --dir <hubDir> --name "TC-06 Smoke Hub" --json`
     - 观测结果：`swarmId: "f2e6a9b1ed76c722"`,
       `owner: "3ZwhexSXJG7pjTF3C9bxIYln-wltK23hi-Kgy0_DJuo"`,
       `name: "TC-06 Smoke Hub"`
   - 执行
     `node apps/hub/dist/main.js serve --dir <hubDir> --listen 127.0.0.1:54538 --json`
     - 观测结果：Hub 进程（PID `21928`）在 `http://127.0.0.1:54538`
       正常就绪监听。
2. **真实 `ipab` CLI 全链路读写（按需自动拉起后台 `ipab daemon`）**：
   - `ipab --state-dir <stateDir> --json swarm connect http://127.0.0.1:54538 --owner <owner> --alias smoke`
     - 观测结果：自动拉起后台 `ipab daemon`（PID `12796`，端口
       `52442`），成功连接并绑定别名 `smoke`，返回
       `headCid: "bafyreib7nwfcp6hubxmvnb3vb4ckopko5gu4w27ur2jdctjlnyzlqln5zi"`。
   - `ipab --state-dir <stateDir> --json swarm list`
     - 观测结果：同时返回 `local`（`local: true`）与 `smoke`（`hub: true`,
       `http://127.0.0.1:54538`）。
   - `ipab --state-dir <stateDir> --json --swarm smoke swarm status`
     - 观测结果：`alias: "smoke"`, `seq: 1`,
       `headCid: "bafyreib7nwfcp6hubxmvnb3vb4ckopko5gu4w27ur2jdctjlnyzlqln5zi"`。
   - `ipab --state-dir <stateDir> --json --swarm smoke fs set notes/hello --source <hello.txt>`
     - 观测结果：`path: "notes/hello"`,
       `cid: "bafybeig725l7f4tmz3zsusnhej2lw2xyean4yeyccxyvwsrjr6kpxjjsji"`,
       `seq: 2`。
   - `ipab --state-dir <stateDir> fs cat ipab://smoke/notes/hello`
     - 观测结果：精确输出 `"Hello from TC-06 live smoke!"`。
   - `ipab --state-dir <stateDir> --json --swarm smoke fs ls notes`
     - 观测结果：返回
       `[{"name":"hello","kind":"directory","cid":"bafybeig725l7f4tmz3zsusnhej2lw2xyean4yeyccxyvwsrjr6kpxjjsji"}]`。
3. **Daemon `/mcp` 端点联调**：
   - 使用 `swarm-daemon/endpoint.json` 的 Bearer Token 调用 `POST /mcp` 完成
     `initialize` 后依次调用：
     - `swarm_list` -> HTTP `200`，返回 `["local", "smoke"]`。
     - `fs_ls`（`swarm: "smoke", path: "notes"`）-> HTTP `200`，返回
       `["hello"]`。
     - `fs_cat`（`swarm: "smoke", path: "notes/hello"`）-> HTTP `200`，返回
       `"Hello from TC-06 live smoke!"`。
4. **Daemon 状态入口验证**：
   - `ipab --state-dir <stateDir> --json daemon ui` -> 返回
     `url: "http://127.0.0.1:52442/"`, `pid: 12796`, `port: 52442`。
   - `GET /api/status` 与 `GET /v1/swarms` -> 均返回 HTTP
     `200`，确认 Daemon 运行状态、Swarm 列表与可观测性/诊断结构可用且无并发冲突。
5. **Remote Hub App Session 打开、编辑与写回**：
   - 发布 `bundles/open-note/dist/note.car` 至
     `ipab://smoke/notes/demo`（`cid: "bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm"`,
     `seq: 3`）。
   - 调用 `POST /v1/sessions/open` 打开
     `ipab://smoke/notes/demo`（`app: bundles/open-note/dist/app.car`）-> 返回
     `sessionId: "s1"`, `status: "active"`。
   - 通过 MCP `session_call` 调用 `update_note` 修改标题与正文 -> HTTP `200`
     成功。
   - 调用
     `POST /v1/sessions/s1/close`（`{ "save": true, "publishTarget": "/notes/demo" }`）-> 返回
     `status: "finished"`, `saved: true`,
     `outputCid: "bafybeidhdozmc3weyvlss4sjzagp4qow2xg2jc7hazcsgwsx5qaxshhtay"`,
     `published.target: "/notes/demo"`。
   - 再次执行 `ipab fs cat ipab://smoke/notes/demo/note.json`
     -> 返回更新后的 JSON（`"title": "TC-06 Updated Title"`,
     `"text": "Edited via Daemon App Session and written back to Remote Hub!"`），确认写回生效。
6. **Hub 离线回退与写保护**：
   - 停止临时 `ipab-hub serve` 进程后：
     - 只读查询 `ipab fs cat ipab://smoke/notes/hello`
       从已验证本地缓存成功回退，输出 `"Hello from TC-06 live smoke!"`。
     - 写入请求
       `ipab --json --swarm smoke fs set notes/offline-write --source <offline.txt>`
       明确失败（退出码 `1`），stderr 输出
       `Error: HUB_UNAVAILABLE: Hub unreachable at [redacted URL] fetch failed`。
7. **环境清理**：
   - 已按 PID 终止临时 `ipab-hub` 与临时 `ipab daemon`
     进程，并彻底删除隔离临时目录（确认无残留进程与目录）。

**自测结论**：`TC-06` 全链路 PASS。

## 用户验收指引

1. 如需本地复现，可在任意隔离目录启动自托管 Hub：
   - `ipab-hub init --dir <hubDir> --name "My Hub"`
   - `ipab-hub serve --dir <hubDir> --listen 127.0.0.1:8787`
2. 使用 `ipab swarm connect http://127.0.0.1:8787 --owner <owner> --alias work`
   连接并验证：
   - `ipab swarm list` 同时展示 `local` 与 `work [hub]`。
   - `ipab --swarm work fs set <path> --source <file>`、`ipab fs cat ipab://work/<path>`、`ipab open ipab://work/<path>`
     编辑写回及 `ipab daemon ui` 状态面板均正常工作。
   - 停止 `ipab-hub serve` 后，`ipab fs cat ipab://work/<path>`
     可从已验证缓存回退，而写操作返回 `HUB_UNAVAILABLE`。
3. 验收通过后，由用户明确确认并记录 `deployment` 的 `submit` 与
   `accept`（`authority: "user"`）。

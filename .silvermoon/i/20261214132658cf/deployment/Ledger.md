# 部署记录（Ledger）：OS 风格的 App 协商退出（Graceful Shutdown Negotiation）

> **Idea ID**：`20261214132658cf`（alias：`graceful-shutdown-negotiation`）
> **当前验收策略**：`consensus`（默认；待用户亲手操作验证并明确同意后再追加
> `deployment` 的 `accept` 事件）。

## 部署内容（部署了哪些东西）

### 1. 代码与构建产物

- **实现提交**：`cf98335d`、`1b415e46`、`0b1a7691`、`6543c075`、`a2c8b59b`、`f75d1425`、`da082abf`、`977a2726`、`eab3e0d2`、`b6819cde`（详见
  [implementation/Ledger.md](../implementation/Ledger.md)）。
- **构建产物精确 CID**：
  - `@ipab/system-console`（`bundles/system-console/dist/app.car` 与内嵌
    `apps/cli/dist/builtins/app.console.car`
    一致）：`bafybeifzmlsapiiy6a445yalsv6kzgti4dgbybmpeu5qzkvi5piz356hqu`
  - `@ipab/open-note`（`bundles/open-note/dist/app.car`）：`bafybeibbz27qdudk4ddzdcazde74gebqh6q4njgrixp7ozouonduplb6su`（绑定 Note
    Schema `bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi`）
  - `@ipab/swarm-explorer`（`bundles/swarm-explorer/dist/app.car`）：`bafybeihze4sxl33vp3jzbzx2olz7igp7bozquhorejoymly33kfsozxb34`
  - `@ipab/template-viewer`（`bundles/template-viewer/dist/app.car`）：`bafybeibdcsdf6mz32vorcrwykac6cj3leppq354e2aszcfrrdkutwrmy2a`
  - `@ipab/testcase-viewer`（`bundles/testcase-viewer/dist/app.car`）：`bafybeidiyvmtczbszlrq6xwna54ybxjv37lzfuu56wr7xg23slzcufb4gu`

### 2. 本机真实 Daemon 与 `local` Swarm 部署状态

- **本机链接与守护进程**：已执行 `pnpm link-cli` 与
  `ipab daemon restart --json`（PID `29872`，端口
  `52807`，`stateDir: C:\Users\leescott.REDMOND\AppData\Local\ipab`）。
- **已更新本机 `local` Swarm 映射与演示目标**：
  - `ipab://local/apps/system-console` →
    `bafybeifzmlsapiiy6a445yalsv6kzgti4dgbybmpeu5qzkvi5piz356hqu`
  - Note Schema `bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi` →
    `bafybeibbz27qdudk4ddzdcazde74gebqh6q4njgrixp7ozouonduplb6su`
  - 验收演示笔记：`ipab://local/demo/graceful-shutdown-negotiation/welcome-note`（Artifact
    CID：`bafybeig4wmcymydhmtiy6eiz4go2m2ygtjinlbwxggsyyu5cxnzpsyyuka`，Content
    CID：`bafybeic7kgk5udwcvj54qhemvqtd75wuej7znnlz3k7pupaswpazdkwsiy`）

## Agent 自测记录（验了哪些东西）

### 1. 全仓质量门禁（`TC-31`）— PASS

- 基于提交 `b6819cde` 运行 `VITEST_MAX_WORKERS=2 pnpm check` 退出码
  `0`：全仓 Prettier、`19/19` 构建、`20/20` `publint --strict`、`31/31`
  `typecheck`、`eslint --max-warnings=0` 与 `38/38` `test-ci` 全量通过。

### 2. 隔离真实 Daemon 端到端自测（`TC-32`–`TC-35`）— 4/4 PASS

在隔离临时 `stateDir`（独立 Daemon PID `2532`，环回端口
`51759`，测后已停止并清理）使用上述真实 CAR 产物完成全部 4 组实测：

1. **`TC-32`（`open-note` 脏态 Hot Exit 与草稿恢复）— PASS**
   - 打开测试笔记（`C0_content = bafybeievheah5axp3xon4co7rflcbm2x2nlw7jeuxuo77lcksx67hlnydm`），调用
     `update_note` 制造未保存修改（不调用 `save`）；
   - Console `console_session` 返回 `allowedCloseActions: ["close", "kill"]`（无
     `"save"` / `"discard"`）；
   - 执行 `console_close_preview({ action: "close" })` +
     `console_close_commit`：无任何 `finish`
     报错，`status: "completed"`，`negotiation: { outcome: "exited_gracefully", decision: "accepted", appCode: "DRAFT_SUSPENDED", usedLegacyFallback: false, exitCode: 0 }`，`outputCid === C0_content`（未泄漏草稿 CID），Swarm 目标 Artifact
     CID 未被改写；
   - 重开同一笔记自动检测到
     `pendingDraft`（`draftCid: bafybeig7lp2vilzfrtuejzo6yzdomcei25subnxftjapj4owpp77hfbdky`），调用
     `restore_draft` + `read_entry` 完整还原未保存正文；恢复清理后再次关闭返回
     `CLEAN_CLOSE`。
2. **`TC-33`（独立 MCP App 关闭与 Console 自关保护）— PASS**
   - `swarm-explorer` 运行态
     `allowedCloseActions: ["close", "kill"]`，经 Console 关闭返回
     `exited_gracefully`（`CLEAN_CLOSE`, `exitCode: 0`）；
   - System Console 自身会话 `isSelf: true`、`allowedCloseActions: []`，直接发起
     `console_close_preview` 被硬拦截拒绝。
3. **`TC-34`（嵌入式子 Session `negotiate-close` 与 `keep-detached`）— PASS**
   - 临时嵌入 `open-note` 产生脏编辑后以
     `dirtyPolicy: "negotiate-close", graceMs: 0` 分离：返回
     `{ kind: "closed" }`，子会话状态
     `finished`、`outputCid === C0_content`，且本机 Hot Exit 草稿完整保留；
   - 以 `dirtyPolicy: "keep-detached"` 分离：返回
     `{ kind: "kept-dirty-detached" }`，子会话 `ephemeralOwnerSessionId` 置
     `null` 提升为后台托管会话并持续存活，后续可从 Console 正常协商关闭。
4. **`TC-35`（App 拒绝退出、超时不强杀与显式 Force Kill）— PASS**
   - 真实拒绝 App（`onShutdownRequest` 返回
     `{ accepted: false, code: "BUSY_EXPORT", reason: "Export job in progress" }`）：Console 关闭返回
     `status: "rejected"`、`processExited: false`、`negotiation.appCode: "BUSY_EXPORT"`、`negotiation.appReason: "Export job in progress"`，进程仍存活且 MCP
     `ping` 正常；随后显式 `kill` 确认
     `processExited: true`、`status: "interrupted"`；
   - 真实阻塞超时 App（不响应协商请求）：Console 5s 宽限期后返回
     `status: "timed_out"`、`timeoutPhase: "negotiation_response"`、`processExited: false`，进程持续存活（**绝未静默 Force
     Kill**）且 `ping` 正常；随后显式 `kill` 确认进程退出。

---

## 用户验收指引（供你亲手操作验证）

当前本机 Daemon（端口 `52807`）已完成新版 CLI、内置 System Console、新版
`open-note` 绑定与验收演示笔记部署，请按以下 4 步体验验证：

### 场景 1：`open-note` 脏态关闭（Hot Exit 自动暂存草稿，无 `finish` 报错）

1. 打开演示笔记
   `ipab://local/demo/graceful-shutdown-negotiation/welcome-note`（可在 System
   Console 的 **Files → `demo/graceful-shutdown-negotiation/welcome-note`**
   打开，或通过
   `ipab open ipab://local/demo/graceful-shutdown-negotiation/welcome-note`
   打开独立会话）。
2. 在编辑器中修改几行正文，**不要点击 Save**。
3. 切换到 System Console 的 **Sessions** 面板选中该 `open-note` 会话：
   - [ ] 操作区仅显示 **「关闭」** 与
         **「强制终止」**（不再出现「先保存再关闭 / 放弃草稿关闭」或脏态三选一弹窗）；
   - [ ] 点击 **「关闭」** 并确认 OS 级协商退出弹窗；
   - [ ] 结果面板无 `Session does not expose a downstream finish tool.`
         错误，展示 **「已优雅退出」** 与 `DRAFT_SUSPENDED` 本机草稿暂存摘要，且
         `welcome-note` 在 Swarm 上的确认 CID 未被越界修改。
4. 重新打开 `ipab://local/demo/graceful-shutdown-negotiation/welcome-note`：
   - [ ] 编辑器检测到本机恢复草稿，可一键还原刚才未保存的正文修改。

### 场景 2：全类型 App 一致入口与 System Console 自关保护

1. 启动任意只读 Viewer 或独立 MCP App（如
   `ipab exec builtin://swarm-explorer`），在 Sessions 面板选中它：
   - [ ] 操作区同样仅展示 **「关闭」** 与 **「强制终止」**，点击 **「关闭」**
         正常优雅退出（`CLEAN_CLOSE`）。
2. 在 Sessions 面板选中 **System Console 自身会话**：
   - [ ] 自关保护生效，无破坏性关闭或强杀按钮。

### 场景 3：嵌入式子 Session 协商关闭与「保留在后台」

1. 在 System Console **Files** 面板中对
   `demo/graceful-shutdown-negotiation/welcome-note` 点击
   **「在面板中打开应用」**，修改内容但不保存。
2. 分别验证：
   - [ ] 直接关闭临时嵌入面板：不再弹出 Console 代管保存/丢弃条，由 `open-note`
         自动通过 `negotiate-close` 暂存草稿并优雅关闭；
   - [ ] 再次嵌入并点击面板头部
         **「保留在后台」**：面板关闭后该会话自动提升为后台受管会话并在 Sessions 列表中保持存活。

### 场景 4（可选）：跨设备同步验收步骤

若需在另一台设备验收，只需拉取最新 `origin/main` 并执行：

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm link-cli
ipab daemon restart --json
ipab bundle import apps/cli/dist/builtins/app.console.car --json
ipab bundle import bundles/open-note/dist/app.car --json
ipab binding set bafyreibjsgv6lx4gnz75ie5bufxy2akoiuewnwlmvwzopuhkpfr2iwupmi bafybeibbz27qdudk4ddzdcazde74gebqh6q4njgrixp7ozouonduplb6su --swarm local --replace --json
```

---

### 验收结论

完成上述场景检查后，直接回复 **「验收通过，可以记录 deployment
accept」**（或提出需要调整的细节），我将追加 `deployment` 的
`accept (authority: "user")` 事件并同步至 `origin/main`
完成本 Idea 全生命周期闭环。

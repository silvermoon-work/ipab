# 测试范围：Phase 3 — 既有 App SDK 收敛、Open 单轨化与本地浏览器 MCP App Host

## 实现测试（自动化）

- **`@ipab/open-sdk` 单轨重构与 Layer 0/1 收敛**
  - **依赖收敛与 Layer 0 存储上下文**
    - `TC-01：@ipab/open-sdk 依赖收敛与 Layer 0 上下文／目录遍历存储重构`：验证移除
      `@ipab/web-app-sdk` 依赖与旧双轨导出，`OpenHostContext` 对齐 Layer 0
      `IpabAppContext` + `open-session` 扩展，`createHostStorage` 基于
      `context.get` 递归目录遍历（零 `inspectBundle` 依赖）并委托
      `readBoundedStream`。
  - **零端口 `ipab.mcp` 接入与 `@ipab/mcp-apps-sdk` 委托**
    - `TC-02：@ipab/open-sdk/mcp-apps 零端口接入、服务端委托与 /view 纯重导出`：验证
      `createMcpAppServer` / `runOpenApp` / `runMcpApp` 委托
      `@ipab/mcp-apps-sdk` 通过 `openChannel("ipab.mcp")` 零端口启动（无回环
      HTTP `/mcp` 与 `stdout OpenDescriptor`），以及 `/view` 纯重导出并移除
      `toolMap`。
  - **Open 生命周期与可靠性语义**
    - `TC-03：Open 生命周期响应排空、取消竞态与保存重试语义`：验证
      `checkpoint`、`finish`、`cancel` 与保存重试语义，确保 `finish` / `cancel`
      在关闭 channel 前完成 JSON-RPC 响应排空，且 `SIGINT`/`SIGTERM`
      中断一致调用 `cancelOpenSession`。
- **`@ipab/web-app-sdk` Layer 0 向后兼容对齐**
  - **上下文兼容与既有能力保持**
    - `TC-04：@ipab/web-app-sdk Layer 0 IpabAppContext 对齐与旧 WebAppContext 向后兼容`：验证
      `runWebApp` 兼容 Layer 0 `IpabAppContext`、旧 `WebAppContext` 与省略
      `context`（默认 `getAppContext()`），且原有协议、Payload
      限制与断连宽限期行为无破坏性变更。
- **`IPAB Daemon` 本地浏览器伪 Agent Host 与 CLI `ipab open`**
  - **安全边界与沙箱承载**
    - `TC-05：Daemon Browser Host 页面渲染、per-session uiToken 与安全边界校验`：验证
      `/ui/sessions/:id` 与 `/ui/sessions/:id/rpc` 的独立
      `uiToken`、`HttpOnly; SameSite=Strict` Cookie、回环 Host/Origin
      校验、`<iframe sandbox="allow-scripts">` 沙箱与严格 nonce CSP。
  - **MCP Apps 协议桥接与 `ipab.mcp` 转发**
    - `TC-06：Daemon Browser Host 协议桥接与 tools/call、resources/read 转发`：验证外层宿主完成
      `ui/initialize` / `ui/update-model-context` / 视图发现与切换，并将
      `tools/call` 与 `resources/read` 保真转发至对应 Session 的 `ipab.mcp`
      信道。
  - **CLI 接入、关页保活与跨端共享会话**
    - `TC-07：CLI ipab open 浏览器打开、关页不终止会话与 MCP Host 共享状态`：验证
      `ipab open` 通过 Browser Host 打开纯 MCP App（支持
      `--no-open`），关闭标签页不终止 Session，且与 MCP Agent Host 共享同一
      `SessionRegistry` 会话与 `OpenSession` 状态。
- **`@ipab/bundle-viewer-sdk` 与 `templates/bundle-viewer` 下线清理**
  - **模板清单与交付配置收敛**
    - `TC-08：@ipab/bundle-viewer-sdk 与 templates/bundle-viewer 移除及清单同步`：验证包与模板目录彻底移除、`seedTemplateNames`
      收敛为 `["node", "web-app"]`、`scripts/package-smoke.mjs` 断言更新为 8
      包以及 `publish-npm.yaml` 无残留条目。
- **内置 Workspace Bundles 单轨迁移回归**
  - **Open App 与内置控制台迁移**
    - `TC-09：bundles/open-note 单轨 MCP App 迁移与完整编辑生命周期回归`：验证移除双轨
      Web UI 与 `@ipab/web-app-sdk` 依赖后，编辑、乐观锁冲突、Checkpoint /
      Finish / Cancel 与 `ipab.mcp` 集成测试全部通过。
    - `TC-10：bundles/swarm-explorer 与 bundles/system-console 单轨迁移回归`：验证移除冗余
      Web UI 与 `toolMap` 后，既有 `bootstrap` / `mcp-view` / `server`
      测试与内置 Bundle 打包回归通过。
    - `TC-11：bundles/testcase-viewer 与 bundles/template-viewer 迁移及本地目录预览回归`：验证移除
      `@ipab/bundle-viewer-sdk` 与 `--folder` Web 分支后，两个 Bundle 统一走
      `@ipab/open-sdk` 单轨并覆盖本地目录预览与模板测试回归。

## 部署测试（端到端／手工）

- **本地浏览器伪 Agent Host 端到端与全仓交付门禁**
  - **真实进程端到端验证**
    - `TC-12：CLI 本地浏览器伪 Agent Host 与 MCP Host 跨端协作端到端验证`：在隔离
      `state-dir` 启动真实 Daemon，验证 `ipab open`（`open-note` /
      `testcase-viewer`）、`ipab explore` 与 `ipab console`
      的浏览器交互、关页重开与 MCP Host 同源协作。
  - **全仓质量门禁与文档一致性**
    - `TC-13：全仓 pnpm check、lint-package（8 包冒烟）与文档同步验证`：验证仓库根
      `pnpm check`、交付包 `publint --strict`（8 包冒烟）以及根文档、SDK
      README 与 `skills/ipab/` 全量同步无断链。

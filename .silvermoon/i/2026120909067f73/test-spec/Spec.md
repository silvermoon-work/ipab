# 测试规格（索引）：Phase 3 — 既有 App SDK 收敛、Open 单轨化与本地浏览器 MCP App Host

## 公共测试环境与前置条件

- Node.js 版本符合根目录 `.node-version`，依赖通过 `pnpm install` 安装；
- Phase 1（`@ipab/app-sdk`）与 Phase 2（`@ipab/mcp-apps-sdk`、`ContextServer`
  `"ipab.mcp"` 子通道、`Session Shell`）已合入基线；
- 自动化测试通过 Vitest 单次运行（`pnpm test` /
  `pnpm check`），真实进程端到端测试在隔离临时 `state-dir` 中运行。

## 实现测试（自动化）

- **`@ipab/open-sdk` 单轨重构与 Layer 0/1 收敛**
  - [TC-01：@ipab/open-sdk 依赖收敛与 Layer 0 上下文／目录遍历存储重构](./cases/TC-01.md)
  - [TC-02：@ipab/open-sdk/mcp-apps 零端口接入、服务端委托与 /view 纯重导出](./cases/TC-02.md)
  - [TC-03：Open 生命周期响应排空、取消竞态与保存重试语义](./cases/TC-03.md)
- **`@ipab/web-app-sdk` Layer 0 向后兼容对齐**
  - [TC-04：@ipab/web-app-sdk Layer 0 IpabAppContext 对齐与旧 WebAppContext 向后兼容](./cases/TC-04.md)
- **`IPAB Daemon` 本地浏览器伪 Agent Host 与 CLI `ipab open`**
  - [TC-05：Daemon Browser Host 页面渲染、per-session uiToken 与安全边界校验](./cases/TC-05.md)
  - [TC-06：Daemon Browser Host 协议桥接与 tools/call、resources/read 转发](./cases/TC-06.md)
  - [TC-07：CLI ipab open 浏览器打开、关页不终止会话与 MCP Host 共享状态](./cases/TC-07.md)
- **`@ipab/bundle-viewer-sdk` 与 `templates/bundle-viewer` 下线清理**
  - [TC-08：@ipab/bundle-viewer-sdk 与 templates/bundle-viewer 移除及清单同步](./cases/TC-08.md)
- **内置 Workspace Bundles 单轨迁移回归**
  - [TC-09：bundles/open-note 单轨 MCP App 迁移与完整编辑生命周期回归](./cases/TC-09.md)
  - [TC-10：bundles/swarm-explorer 与 bundles/system-console 单轨迁移回归](./cases/TC-10.md)
  - [TC-11：bundles/testcase-viewer 与 bundles/template-viewer 迁移及本地目录预览回归](./cases/TC-11.md)

## 部署测试（端到端／手工）

- **本地浏览器伪 Agent Host 端到端与全仓交付门禁**
  - [TC-12：CLI 本地浏览器伪 Agent Host 与 MCP Host 跨端协作端到端验证](./cases/TC-12.md)
  - [TC-13：全仓 pnpm check、lint-package（8 包冒烟）与文档同步验证](./cases/TC-13.md)

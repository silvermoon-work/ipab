# 测试范围：App SDK Hierarchy 总追踪验收

> 本总追踪 Idea 的细粒度单元与集成用例分别沉淀于 Phase
> 1（`202612090906ae07`）、Phase 2（`202612090906962a`）与 Phase
> 3（`2026120909067f73`）；本处聚焦跨阶段架构约束与整仓集成收口验证。

## 实现测试（自动化）

- **三层 App SDK Hierarchy 与依赖单向性**
  - **包边界与单向依赖校验**
    - `TC-01`：验证
      `@ipab/app-sdk`、`@ipab/mcp-apps-sdk`、`@ipab/open-sdk`、`@ipab/web-app-sdk`
      的依赖方向严格单向，且已下线的 `@ipab/bundle-viewer-sdk` 与
      `templates/bundle-viewer` 无残留。
  - **全仓质量门禁与多包联调回归**
    - `TC-02`：验证根 `pnpm check`（含格式化、构建、类型检查、全仓 lint、交付包
      `publint --strict` 与 unit/mock 测试）在整合三阶段改动后的 `main`
      上全部通过。

## 部署测试（端到端／手工）

- **三阶段子 Idea 闭环与真实运行验证**
  - **跨阶段交付闭环核对**
    - `TC-03`：核对 Phase 1–3 三个子 Idea 在 `main` 上全部完成 `deployment`
      用户验收，且普通 App、零端口纯 MCP App 与单轨 Open
      App 在本地浏览器伪 Agent Host 及 Agent Host MCP 入口均已实测通过。

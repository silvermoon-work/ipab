# 补充设计

本轮 4 项调研问题均已被用户确认为关注项，结果全部收录于
[核心设计](./Spec.md)，不在此拆走 ABI、路由、协议或生命周期结论。

同时确认以下已拍板边界：

- MCP 子通道名称统一对齐 Phase 1 唯一 `ipab.*` 命名空间为 **`"ipab.mcp"`**；
- `App View` 严格隔离：仅访问标准 MCP Apps `ui/*` 宿主 `postMessage` 协议与所属
  `App Process` 后端声明的 MCP 工具/资源，不引入视图侧 `ipab/*`
  保留命名空间，也不支持 View 侧委托直连 `IPAB Daemon` 系统级 MCP；
- `Session Shell` 维持严格空域离线 CSP，超范围视图明确报错并回退
  `session_call`；
- Phase 2 不改动 `@ipab/open-sdk`、`open-note` 或其他既有 SDK（归属 Phase 3
  `2026120909067f73`）。

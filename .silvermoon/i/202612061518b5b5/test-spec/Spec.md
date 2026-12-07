# 测试规格：`@ipab/open-sdk` 引入 MCP Apps 支持（最小闭环）

> 所属 Idea：`202612061518b5b5`（`open-sdk-mcp-apps`），总追踪 Idea：`202612061518501a`（`ga-release-roadmap`
> / M2）。
> 本文件为 `test-spec` 阶段测试用例索引，与 `test-scope/Spec.md` 的
> `TC-01`–`TC-29`
> 一一对应；每条用例的详细前置条件、操作步骤与可验证断言位于独立文件
> `./cases/tc-01.md` 至 `./cases/tc-29.md`。

## 公共测试环境与前置条件

- **运行时与包管理**：Node.js 版本与根目录
  `.node-version`（`>=22.20.0`）一致，使用
  `package.json` 指定的 `pnpm` 版本完成依赖安装与构建。
- **自动化测试基线**：使用仓库共享 Vitest 配置运行单元/集成测试（浏览器视图用例使用
  `jsdom` 环境）；`packages/open-sdk`、`apps/cli`、`bundles/open-note`、
  `bundles/testcase-viewer` 均需通过 `typecheck`、`lint`、`format-check`、
  `test-coverage`（四项覆盖率
  `branches / functions / lines / statements >= 90%`），且
  `packages/open-sdk` 需通过 `build` 与 `publint --strict`。
- **部署与手工验收基线**：使用真实构建并打包的 `open-note`、`testcase-viewer`
  App Bundle CAR 及样例数据 CAR；参考宿主使用 `@modelcontextprotocol/ext-apps`
  官方
  `basic-host`（协议版本 `2026-01-26`）；真实宿主使用支持 MCP Apps 的 VS Code
  Copilot Chat，并通过 `.vscode/mcp.json` 配置固定 `ipab mcp` stdio 入口。

## 实现测试（自动化）

- **`@ipab/open-sdk/mcp-apps` 服务端协议与向后兼容**
  - **定义校验与包导出契约**
    - [TC-01：defineMcpApp 定义校验与冻结](./cases/tc-01.md)
    - [TC-02：同包多子路径导出与既有根导出向后兼容](./cases/tc-02.md)
  - **工具元数据与 `ui://` 资源契约**
    - [TC-03：工具 `_meta.ui` 双键兼容与 `visibility` 独立序列化](./cases/tc-03.md)
    - [TC-04：`ui://` 资源注册、MIME 类型与默认离线 CSP](./cases/tc-04.md)
  - **无状态回退、受限资源读取与生命周期**
    - [TC-05：Stateless `tools/call` 纯文本与 `structuredContent` 无损回退](./cases/tc-05.md)
    - [TC-06：`readAppAsset` 受限封装与内联 HTML 渲染来源](./cases/tc-06.md)
    - [TC-07：读写与只读 Session 生命周期工具边界及 `runMcpApp` 集成](./cases/tc-07.md)
- **`@ipab/open-sdk/mcp-apps/view` 浏览器视图客户端**
  - **握手、通知与工具名映射**
    - [TC-08：`ui/initialize` 握手流程与宿主通知分发](./cases/tc-08.md)
    - [TC-09：`#ipab-mcp-app-config` `toolMap` 映射与 `callTool` 代理](./cases/tc-09.md)
  - **上下文共振、轮询刷新与 Teardown 解耦**
    - [TC-10：`updateModelContext` 请求语义、错误处理与防抖去重](./cases/tc-10.md)
    - [TC-11：受控轮询刷新与页面可见性暂停恢复](./cases/tc-11.md)
    - [TC-12：`ui/resource-teardown` 资源清理与 Session 生命周期解耦](./cases/tc-12.md)
- **`apps/cli` `ipab mcp` 固定 stdio 桥接**
  - **协议洁净性与受管并发状态机**
    - [TC-13：stdio 协议洁净性与首行 `OpenDescriptor` 捕获](./cases/tc-13.md)
    - [TC-14：受管并发状态机、8 槽位原子预留与超时错误映射](./cases/tc-14.md)
  - **多会话路由、URI 改写与通知**
    - [TC-15：多会话工具前缀路由、`resources/read` 双向 URI 改写与 `toolMap` 注入](./cases/tc-15.md)
    - [TC-16：动态 `list_changed` 通知与已关闭会话前缀拒绝](./cases/tc-16.md)
  - **会话元工具与退出回收**
    - [TC-17：`ipab_list_sessions` / `ipab_close_session` 与宿主断连有序清理](./cases/tc-17.md)
- **`bundles/open-note` 读写闭环**
  - **Markdown 分块、原子冲突检测与服务端契约**
    - [TC-18：Markdown 分块解析与增强 `NoteDraft` 冲突状态机](./cases/tc-18.md)
    - [TC-19：`update_note` 串行原子 `expectedRevision` 冲突拒绝与 `force` 强制覆盖](./cases/tc-19.md)
    - [TC-20：`open-note` MCP 服务端工具、生命周期闭环与纯文本回退](./cases/tc-20.md)
  - **MCP Apps 视图、产物构建与既有兼容**
    - [TC-21：`open-note` MCP Apps 视图分块共振、轮询刷新与冲突条交互](./cases/tc-21.md)
    - [TC-22：`open-note` 双格式、独立 Web UI 回归与内联 HTML 产物校验](./cases/tc-22.md)
- **`bundles/testcase-viewer` 只读闭环**
  - **只读 Format、写入拒绝与纯文本回退**
    - [TC-23：`testcase-viewer` 只读 `OpenSession` 契约与写入拒绝](./cases/tc-23.md)
  - **MCP Apps 视图、双模式 Web 兼容与产物校验**
    - [TC-24：`testcase-viewer` MCP Apps 视图只读标识与拓扑/步骤/断言共振](./cases/tc-24.md)
    - [TC-25：`--folder` 兼容分支、CID 独立 Web SSR/hydrate 适配与内联产物校验](./cases/tc-25.md)

## 部署测试（端到端／手工）

- **真实打包 CAR 与 `ipab mcp` 联调**
  - **打包产物与多路径降级验证**
    - [TC-26：真实打包 CAR 经 `ipab mcp` 打开双样例及纯文本与 Web 回退联调](./cases/tc-26.md)
- **官方参考 Host（`@modelcontextprotocol/ext-apps` `basic-host`）实测**
  - **协议 `2026-01-26` 互操作验证**
    - [TC-27：`basic-host` 实测 `open-note` 与 `testcase-viewer` 协议互操作](./cases/tc-27.md)
- **VS Code 真实宿主端到端闭环实测**
  - **读写协作与生命周期解耦（`bundles/open-note`）**
    - [TC-28：VS Code 真实宿主 `open-note` 对话打开、共振迭代、冲突解决与 Finish 存回](./cases/tc-28.md)
  - **只读浏览与定位讨论（`bundles/testcase-viewer`）**
    - [TC-29：VS Code 真实宿主 `testcase-viewer` 对话打开、只读浏览共振与写入拒绝](./cases/tc-29.md)

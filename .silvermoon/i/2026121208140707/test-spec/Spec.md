# 测试规格（索引）：MCP Apps 薄壳嵌入 Daemon HTTP 只读静态资源宿主

> Idea ID：`2026121208140707`（`mcp-shell-http-host`）  
> 范围严格对应 [测试范围](../test-scope/Spec.md)
> 中的全部 15 条用例（`TC-01`–`TC-15`）；契约以
> [需求规格](../requirements/Spec.md)、[核心设计](../technical-spec/Spec.md) 与
> [补充设计](../technical-spec/Supplemental.md) 为准。

## 公共测试环境与前置条件

- **运行时与工具链**：使用根 `.node-version` 指定的 Node 与 `packageManager`
  指定的
  `pnpm`；单包自动化测试通过 Vitest（`--root . --config ../../vitest.config.ts`）执行，最终合并前执行根
  `pnpm check`。
- **隔离夹具**：凡涉及真实 Daemon、本地回环 HTTP、SQLite 状态目录、UnixFS
  Store 或子进程的集成用例，须为每例分配独立临时 `stateDir`（置于包内已忽略的
  `.test-work/` 下），不得读写默认 `~/.ipab`
  或共享 Swarm；测试结束后统一关闭所有会话与 Daemon。
- **验证层级**：
  - `unit`：纯 SDK 校验、薄壳状态机与协议桥接单测（使用假时钟与模拟
    `window`/`iframe` 对象，不启真实进程或端口）。
  - `integration`：真实本地回环 HTTP Server、不可变 UnixFS
    Store、`SessionRegistry` 与 `daemon-browser-host` / `daemon-mcp` 集成测试。
  - `deploy-e2e`：使用真实构建产物 `ipab` 与本地真实浏览器进行的端到端验收。
  - `deploy-manual`：在 VS Code Desktop 及受限外部 MCP
    Host 中执行的人工联调与边界验收。

## 实现测试（自动化，共 12 条）

### 1. `@ipab/mcp-apps-sdk` 静态入口元数据契约

| 用例                                                                          | 所属分组                       | 验证层级 |
| :---------------------------------------------------------------------------- | :----------------------------- | :------- |
| [TC-01：`assetEntry` 声明校验与 `_meta.ui.assetEntry` 输出](./cases/TC-01.md) | 视图 `assetEntry` 声明与规范化 | `unit`   |

### 2. `SessionRegistry` 活跃资产白名单与入口解析

| 用例                                                                                             | 所属分组                               | 验证层级      |
| :----------------------------------------------------------------------------------------------- | :------------------------------------- | :------------ |
| [TC-02：活跃 Session 的 `assetsBundleCids` 派生声明与终态释放](./cases/TC-02.md)                 | 活跃 `assetsBundleCids` 派生声明与释放 | `integration` |
| [TC-03：视图入口路径解析（`assetEntry` 与单 HTML 自动推导）及 `frameUrl` 下发](./cases/TC-03.md) | 入口路径解析与 `frameUrl` 下发         | `integration` |

### 3. Daemon `/ui/r/:assetsBundleCid/*` 只读静态资源路由

| 用例                                                                                 | 所属分组                        | 验证层级      |
| :----------------------------------------------------------------------------------- | :------------------------------ | :------------ |
| [TC-04：静态入口与相对路径子资源读取及 MIME 映射](./cases/TC-04.md)                  | 静态资源读取与 MIME 映射        | `integration` |
| [TC-05：CORS 预检、`405` 方法硬拦截与只读安全响应头](./cases/TC-05.md)               | 方法限制、CORS 与独立安全响应头 | `integration` |
| [TC-06：白名单隔离、目录禁列、路径穿越、`Host` 校验与文件大小上限](./cases/TC-06.md) | 安全隔离与滥用防护边界          | `integration` |

### 4. CLI 浏览器伪 Host（`daemon-browser-host.ts`）对齐与隔离

| 用例                                                                                      | 所属分组                 | 验证层级      |
| :---------------------------------------------------------------------------------------- | :----------------------- | :------------ |
| [TC-07：浏览器伪 Host 挂载 `/ui/r/:assetsBundleCid/` 与多视图 Tab 切换](./cases/TC-07.md) | 静态路由挂载与多视图切换 | `integration` |
| [TC-08：无 `assetsBundleCid` 遗留回退与控制面 Cookie/Origin 安全边界](./cases/TC-08.md)   | 遗留路径兼容与控制面保护 | `integration` |

### 5. MCP 薄壳（`daemon-mcp-shell.ts` 与 `daemon-mcp.ts`）双模加载与自动降级

| 用例                                                                                              | 所属分组                          | 验证层级 |
| :------------------------------------------------------------------------------------------------ | :-------------------------------- | :------- |
| [TC-09：`SESSION_HOST_CSP` 声明与 HTTP iframe 主路径零 `session_ui_fetch` 挂载](./cases/TC-09.md) | CSP 放行与 HTTP iframe 主路径     | `unit`   |
| [TC-10：`securitypolicyviolation` 立即降级与 `httpFrameBlocked` 会话记忆](./cases/TC-10.md)       | CSP 阻断即时降级与会话记忆        | `unit`   |
| [TC-11：2500ms 握手超时降级、初始消息保序与 `mountGeneration` 代际防串扰](./cases/TC-11.md)       | 超时降级、状态保序与代际防串扰    | `unit`   |
| [TC-12：HTTP 主路径与降级路径下的双向 MCP `postMessage` 全协议桥接](./cases/TC-12.md)             | 双向 MCP `postMessage` 全协议桥接 | `unit`   |

## 部署测试（端到端／手工，共 3 条）

| 用例                                                                                                       | 所属分组                      | 验证层级        |
| :--------------------------------------------------------------------------------------------------------- | :---------------------------- | :-------------- |
| [TC-13：本地浏览器宿主（`ipab open` / `ipab exec`）静态托管、现代前端能力与关闭失效验收](./cases/TC-13.md) | 本地浏览器宿主闭环            | `deploy-e2e`    |
| [TC-14：VS Code Desktop MCP Host 嵌入 Daemon HTTP iframe 与重启换端口弹性验收](./cases/TC-14.md)           | VS Code Desktop MCP Host 闭环 | `deploy-manual` |
| [TC-15：受限外部宿主阻断 `http://127.0.0.1:*` 时的自动降级无白屏验收](./cases/TC-15.md)                    | 受限宿主降级兜底              | `deploy-manual` |

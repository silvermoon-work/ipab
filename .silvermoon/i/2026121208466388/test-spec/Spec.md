# 测试规格（索引）

> **Idea ID**：`2026121208466388`（alias：`open-sdk-save-lifecycle-and-drafts`）
> **对齐范围**：[test-scope/Spec.md](../test-scope/Spec.md)

## 公共测试环境与前置条件

- Node.js 版本符合根目录 `.node-version`，依赖通过 `pnpm install`
  完成安装，工作区构建产物最新。
- 自动化实现测试使用 Vitest 在对应包内单次运行（不依赖外网在线 Swarm，使用内存/临时目录 Store 与受控 Mock/Fake
  Host 或本地回环 Daemon）。
- 涉及空闲超时回收的用例通过注入 `IPAB_SESSION_IDLE_TIMEOUT_MS`（如 `300`–`1000`
  ms）或受控时钟缩短等待窗口，避免慢测试与竞态抖动。
- 部署测试在独立临时 `IPAB_STATE_DIR` 下启动真实本地 Daemon 与
  `bundles/open-note`，避免污染开发机常规本地状态。

## 测试用例索引

| 用例编号 | 所属分类                 | 覆盖维度                                                                   | 用例文件                     |
| -------- | ------------------------ | -------------------------------------------------------------------------- | ---------------------------- |
| TC-01    | 实现测试（自动化）       | `@ipab/open-sdk` `defineEditor` / `runEditor` 核心契约与只读格式限制       | [TC-01.md](./cases/TC-01.md) |
| TC-02    | 实现测试（自动化）       | Browser 侧 `bootEditorView` / `EditorViewRuntime` / `EditorViewMount`      | [TC-02.md](./cases/TC-02.md) |
| TC-03    | 实现测试（自动化）       | 可写 Target URI 的 `save`（Checkpoint）CAS 写回与 `conflict` 处理          | [TC-03.md](./cases/TC-03.md) |
| TC-04    | 实现测试（自动化）       | 无可写 Target URI 的本地 Checkpoint 与无变更幂等                           | [TC-04.md](./cases/TC-04.md) |
| TC-05    | 实现测试（自动化）       | 统一优雅 `close` 与严格的 Confirmed `outputCid` 规则                       | [TC-05.md](./cases/TC-05.md) |
| TC-06    | 实现测试（自动化）       | 异常中止（`SIGINT`/`SIGTERM`/异常）与 `aborted` 语义                       | [TC-06.md](./cases/TC-06.md) |
| TC-07    | 实现测试（自动化）       | Daemon `detached` 活跃度判定与 `clean` 会话空闲超时回收                    | [TC-07.md](./cases/TC-07.md) |
| TC-08    | 实现测试（自动化）       | `dirty` 会话被动休眠、Daemon 优雅停机与 Host/IPC `saveOpenDraft`           | [TC-08.md](./cases/TC-08.md) |
| TC-09    | 实现测试（自动化）       | 本机私有草稿对称挂载（`ipab://local/.ipab/drafts/...`）、GC 保护与自动清理 | [TC-09.md](./cases/TC-09.md) |
| TC-10    | 实现测试（自动化）       | 重开检测草稿、无冲突恢复与远端变更三方冲突衔接                             | [TC-10.md](./cases/TC-10.md) |
| TC-11    | 实现测试（自动化）       | CLI / MCP / Browser Host 优雅关闭、`dirty` 确认交互与示例模板校验          | [TC-11.md](./cases/TC-11.md) |
| TC-12    | 部署测试（端到端／手工） | 全仓构建与真实 Daemon + `open-note` CLI / Browser Host 全流程验收          | [TC-12.md](./cases/TC-12.md) |

## 实现测试（自动化）

- **`@ipab/open-sdk` 极简 Editor API 与浏览器视图引导**
  - [TC-01：`defineEditor` / `runEditor` 核心契约与读写工具暴露](./cases/TC-01.md)
  - [TC-02：Browser 侧 `bootEditorView` / `EditorViewRuntime` / `EditorViewMount` 生命周期](./cases/TC-02.md)
- **统一 `save`（Checkpoint）与 `confirmedCid` 状态机**
  - [TC-03：绑定可写 Target URI 的 `save` 成功与 CAS `conflict` 处理](./cases/TC-03.md)
  - [TC-04：无可写 Target URI 的本地 Checkpoint 与无变更幂等](./cases/TC-04.md)
- **统一优雅 `close` 与严格的 Confirmed `outputCid`**
  - [TC-05：正常 `close` 的严格 Confirmed `outputCid` 规则](./cases/TC-05.md)
  - [TC-06：异常中止（`SIGINT`/`SIGTERM`/致命异常）与强杀边界](./cases/TC-06.md)
- **Daemon `detached` 活跃度判定、空闲回收与 Host/IPC `saveOpenDraft`**
  - [TC-07：Daemon 活跃度综合判定与 `clean` 会话空闲超时自动回收](./cases/TC-07.md)
  - [TC-08：`dirty` 会话被动休眠、Daemon 优雅停机与 Host/IPC `saveOpenDraft` 校验](./cases/TC-08.md)
- **本机私有草稿（Hot Exit）对称挂载、恢复与清理闭环**
  - [TC-09：草稿对称路径挂载、GC 保护与自动清理](./cases/TC-09.md)
  - [TC-10：再次 `open` 时的草稿检测、无冲突恢复与远端变更三方冲突衔接](./cases/TC-10.md)
- **CLI / MCP / Browser Host 优雅关闭与示例模板**
  - [TC-11：CLI `ipab session close`、MCP `session_close`、Browser Host 优雅关闭与示例模板校验](./cases/TC-11.md)

## 部署测试（端到端／手工）

- **真实构建与 Daemon + `open-note` CLI / Browser Host 全流程验收**
  - [TC-12：全仓构建与真实 Daemon + `open-note` CLI / Browser Host 端到端全流程验收](./cases/TC-12.md)

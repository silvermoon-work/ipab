# 测试规格（索引）：US-07 安全结束工作

> **Idea ID**：`202612140815732f`（`console-us07-safe-close-and-cleanup`）
>
> **上游依据**：[测试范围](../test-scope/Spec.md)、[需求规格](../requirements/Spec.md)（`AC-1`–`AC-7`）、[核心设计](../technical-spec/Spec.md)（`RQ-01`–`RQ-06`）与[补充设计](../technical-spec/Supplemental.md)（`RQ-07`–`RQ-09`）。

## 公共测试环境与前置条件

- **开发环境**：仓库根目录运行 `pnpm install --frozen-lockfile`，使用
  `.node-version` 指定的 Node.js 版本。
- **自动化测试执行**：
  - CLI 宿主与会话注册表测试：`pnpm --filter @ipab/cli test-coverage`（目标文件
    `apps/cli/test/system-console.test.ts`、`apps/cli/test/daemon-session-registry.test.ts`）。
  - System Console 服务端、MCP
    View 与前端测试：`pnpm --filter @ipab/system-console test-coverage`（目标文件
    `bundles/system-console/test/server.test.ts`、`bundles/system-console/test/mcp-view.test.tsx`、`bundles/system-console/test/console.test.tsx`）。
  - 根级完整门禁：`pnpm check`（typecheck / lint / format-check / test-coverage
    / build，四项覆盖率门禁 statements / branches / functions / lines 均 >=
    90%）。
- **部署测试前置**：完成全部自动化测试与 `pnpm check` 后，依次构建
  `@ipab/system-console` 与 `@ipab/cli` 以刷新内置
  `apps/cli/dist/builtins/app.console.car`，链接本机 CLI、重启 Daemon 并绑定
  `ipab://local/apps/system-console`。

## 测试用例索引

| 用例编号                  | 用例名称                                                                                                      | 类型     | 目标测试文件 / 执行方式                                                                         | 覆盖 AC                      | 覆盖 RQ                           |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------------- |
| [TC-01](./cases/TC-01.md) | 脏态三选一动作开放、保存失败中止与干净态 `close` 确认输出                                                     | 自动化   | `apps/cli/test/system-console.test.ts`, `apps/cli/test/daemon-session-registry.test.ts`         | AC-1, AC-2                   | RQ-01, RQ-09                      |
| [TC-02](./cases/TC-02.md) | `kill` 适用状态、进程树终止与 `interrupted` 语义                                                              | 自动化   | `apps/cli/test/system-console.test.ts`, `apps/cli/test/daemon-session-registry.test.ts`         | AC-2, AC-3                   | RQ-02, RQ-09                      |
| [TC-03](./cases/TC-03.md) | 纯历史 Run 解析、`remove` 仅删记录与保留 `local` Swarm 输出                                                   | 自动化   | `apps/cli/test/system-console.test.ts`, `apps/cli/test/daemon-session-registry.test.ts`         | AC-2, AC-4                   | RQ-03, RQ-09                      |
| [TC-04](./cases/TC-04.md) | `remove-with-output` 两阶段防误删守卫与原子顺序                                                               | 自动化   | `apps/cli/test/system-console.test.ts`, `apps/cli/test/daemon-session-registry.test.ts`         | AC-2, AC-4                   | RQ-03, RQ-09                      |
| [TC-05](./cases/TC-05.md) | 双层防自关硬拦截、精确内置 App CID 授权与不自动发布                                                           | 自动化   | `apps/cli/test/system-console.test.ts`                                                          | AC-5                         | RQ-04, RQ-08, RQ-09               |
| [TC-06](./cases/TC-06.md) | 全维度 `controlVersion` 漂移与 Ticket 过期／单次消费防重放                                                    | 自动化   | `apps/cli/test/system-console.test.ts`                                                          | AC-5                         | RQ-04, RQ-07, RQ-09               |
| [TC-07](./cases/TC-07.md) | 三维度诚实结果落盘与跨 Daemon 代际 `uncertain` 恢复                                                           | 自动化   | `apps/cli/test/system-console.test.ts`                                                          | AC-6                         | RQ-05, RQ-07, RQ-09               |
| [TC-08](./cases/TC-08.md) | 16 个内置 MCP 工具零增删改名与 7 动作契约透传                                                                 | 自动化   | `bundles/system-console/test/server.test.ts`, `bundles/system-console/test/mcp-view.test.tsx`   | AC-2, AC-4, AC-5, AC-6, AC-7 | RQ-08, RQ-09                      |
| [TC-09](./cases/TC-09.md) | 脏态三选一关闭交互、保存失败反馈与取消流程                                                                    | 自动化   | `bundles/system-console/test/console.test.tsx`                                                  | AC-1, AC-5                   | RQ-01, RQ-04, RQ-06, RQ-09        |
| [TC-10](./cases/TC-10.md) | 四类动作分组区分、预览后果文案与守卫拦截快捷切换                                                              | 自动化   | `bundles/system-console/test/console.test.tsx`                                                  | AC-2, AC-3, AC-4, AC-5       | RQ-02, RQ-03, RQ-04, RQ-06, RQ-09 |
| [TC-11](./cases/TC-11.md) | 三维度诚实结果面板与 `uncertain` 核查建议                                                                     | 自动化   | `bundles/system-console/test/console.test.tsx`                                                  | AC-6                         | RQ-05, RQ-06, RQ-09               |
| [TC-12](./cases/TC-12.md) | Web／MCP Apps 双入口一致、`Escape` 焦点恢复与窄屏无溢出                                                       | 自动化   | `bundles/system-console/test/console.test.tsx`, `bundles/system-console/test/mcp-view.test.tsx` | AC-7                         | RQ-06, RQ-09                      |
| [TC-13](./cases/TC-13.md) | 内置 `app.console.car` 构建、CLI 链接与 Daemon 重启、绑定 `ipab://local/apps/system-console` 及 MCP Apps 实测 | 部署手工 | 端到端 / 手工部署验证                                                                           | AC-1–AC-7                    | RQ-01–RQ-09                       |

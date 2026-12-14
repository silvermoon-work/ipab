# 测试规格（索引）：US-04 查看与理解全部 Sessions

> **Idea ID**：`2026121401347cb2`（`console-us04-session-overview`）
>
> **上游依据**：[测试范围](../test-scope/Spec.md)、[需求规格](../requirements/Spec.md)、[核心设计](../technical-spec/Spec.md)
> 与 [补充设计](../technical-spec/Supplemental.md)。

## 公共测试环境与前置条件

- **开发环境**：仓库根目录运行 `pnpm install --frozen-lockfile`，使用
  `.node-version` 指定的 Node.js 版本。
- **自动化测试执行**：
  - CLI 宿主测试：`pnpm --filter @ipab/cli test`（目标文件
    `apps/cli/test/system-console.test.ts`）。
  - System Console 服务端、MCP
    View 与前端测试：`pnpm --filter @ipab/system-console test`（目标文件
    `bundles/system-console/test/server.test.ts`、`bundles/system-console/test/mcp-view.test.tsx`、`bundles/system-console/test/console.test.tsx`）。
- **部署测试前置**：完成全部自动化测试、类型检查与 lint 后，分别构建
  `@ipab/system-console` 与 `@ipab/cli` 以刷新内置
  `apps/cli/dist/builtins/app.console.car`。

## 测试用例索引

| 用例编号                  | 用例名称                                                                                       | 类别   | 对应验收标准        | 目标测试文件 / 执行方式                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------- | ------ | ------------------- | --------------------------------------------------------------------------------------------- |
| [TC-01](./cases/TC-01.md) | 纯本地 Bundle 元数据解析与 LRU 缓存                                                            | 自动化 | AC-02, AC-05        | `apps/cli/test/system-console.test.ts`                                                        |
| [TC-02](./cases/TC-02.md) | `redactLaunchArgs` 敏感参数脱敏与空参数／未记录区分                                            | 自动化 | AC-09               | `apps/cli/test/system-console.test.ts`                                                        |
| [TC-03](./cases/TC-03.md) | `console_runs` 多视角查询、关联去重、样本计数与缺失时间排序                                    | 自动化 | AC-01, AC-06        | `apps/cli/test/system-console.test.ts`                                                        |
| [TC-04](./cases/TC-04.md) | 保存／草稿／发布／来源真实字段透传                                                             | 自动化 | AC-02, AC-03, AC-04 | `apps/cli/test/system-console.test.ts`                                                        |
| [TC-05](./cases/TC-05.md) | `console_runs` 工具 `scope: "all"` 扩展与既有视角兼容                                          | 自动化 | AC-01, AC-07        | `bundles/system-console/test/server.test.ts`, `bundles/system-console/test/mcp-view.test.tsx` |
| [TC-06](./cases/TC-06.md) | 双状态轴 `deriveRuntimeStatus` 与 `deriveSaveOutputStatus` 映射                                | 自动化 | AC-03, AC-04        | `bundles/system-console/test/console.test.tsx`                                                |
| [TC-07](./cases/TC-07.md) | Sessions 列表主信息辨认、缺名降级与同 App 区分                                                 | 自动化 | AC-02               | `bundles/system-console/test/console.test.tsx`                                                |
| [TC-08](./cases/TC-08.md) | 单行启动参数省略、详情键盘展开与零敏感泄漏                                                     | 自动化 | AC-07, AC-09        | `bundles/system-console/test/console.test.tsx`                                                |
| [TC-09](./cases/TC-09.md) | 本地查找、视角 Tabs、样本口径提示与顶栏 Swarm／Spotlight 隔离                                  | 自动化 | AC-01, AC-06        | `bundles/system-console/test/console.test.tsx`                                                |
| [TC-10](./cases/TC-10.md) | 详情成果分层、引用复制反馈、缺块提示与技术详情展开                                             | 自动化 | AC-04, AC-05        | `bundles/system-console/test/console.test.tsx`                                                |
| [TC-11](./cases/TC-11.md) | 日志分页、受控关闭确认流与非目标操作缺席                                                       | 自动化 | AC-05, AC-07, AC-08 | `bundles/system-console/test/console.test.tsx`                                                |
| [TC-12](./cases/TC-12.md) | 加载、空态、无匹配、错误重试、过期观测与窄屏无横向溢出                                         | 自动化 | AC-06, AC-07, AC-09 | `bundles/system-console/test/console.test.tsx`                                                |
| [TC-13](./cases/TC-13.md) | 内置 `app.console.car` 重建、`local` Swarm 同 CID 注入、Daemon 重启与 Web／MCP Apps 双入口验收 | 部署   | AC-01–AC-09         | 端到端 / 手工部署验证                                                                         |

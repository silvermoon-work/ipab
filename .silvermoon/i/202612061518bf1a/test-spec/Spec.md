# 测试规格：Hub Explorer

## 公共测试环境与前置条件

使用根指定 Node／pnpm、现有 Vitest 配置与单轮 runner。
宿主测试在 CLI package 运行，App 测试在 Explorer package 运行；
各自显式使用 root/config，不将配置复用误认为跨项目 runner。
所有真实进程使用隔离 HOME、state-dir、Store 与 loopback
Hub，测试只清理自身资源。
默认网络计数器必须覆盖 fetch、Hub 块请求及配置的 Store 上游。
当前已有的 Scope、预算、SSR、取消及真实 CAR 用例保留；新增用例覆盖本次行为，
不以断言常量代替行为验证。四项全局覆盖率均保持项目现有 90%。

## 实现测试（自动化）

- [TC-01：本地读取与授权隔离](./cases/TC-01.md)
- [TC-02：身份验证与 HEAD 观测](./cases/TC-02.md)
- [TC-03：固定根与显式切换](./cases/TC-03.md)
- [TC-04：Artifact 与本机状态](./cases/TC-04.md)
- [TC-05：预算与旧快照兼容](./cases/TC-05.md)
- [TC-06：通用 Built-in CAR 与 Registry 优先级](./cases/TC-06.md)
- [TC-07：MCP Apps、Web 与文本共享状态](./cases/TC-07.md)

## 部署测试（端到端／手工）

- [TC-08：CLI／Daemon MCP 零 Kubo 闭环](./cases/TC-08.md)
- [TC-09：托管生命周期](./cases/TC-09.md)
- [TC-10：VS Code MCP App UI 验收](./cases/TC-10.md)

## 委托评审

十项用例与 test-scope 一一对应，覆盖七条 requirements 验收。
前九项可由 Agent 真实执行；TC-10 的最终用户操作和 deployment accept 不能代替。
实施台账必须记录实际自动化文件、命令、准确 commit 与结果，未执行不写通过。

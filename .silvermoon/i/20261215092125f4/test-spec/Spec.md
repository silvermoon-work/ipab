# 测试规格：普通 Open App 的 session.embed

承接[测试范围](../test-scope/Spec.md)、[核心 Q1–7](../technical-spec/Spec.md)和[补充 Q8–9](../technical-spec/Supplemental.md)。下列是待执行的规格，不是通过记录。

## 共用夹具与判据

- 实现阶段在仓内提供普通容器 P、子容器 M（不同 App
  CID），都声明能力；另制 P0（无声明）、M0（声明但未列入），使 M/M0 的视图字节及资产 CID 相同。默认名单只含 P、M。容器支持带输入启动及无输入启动 MCP 后选取目标，能选择开流顺序；用各自 Node 通道暴露本层挂载、卸载、读取结果和可观察状态，不使用 Console 端口。
- 本机 `local` 导入兼容 `bundles/open-note`
  的笔记 N、编辑器 E 和夹具；配置 N 的 Schema →
  E，另备容器输入 X。记录各 CID，校验 N 初始正文及未改动的附属文件摘要。每轮独立 run、唯一正文标记；不同路径不得借用前轮存活的 session。
- **保存闭环 S**：父 `context.openChannel("ipab.embed/v1")`，`open` 传
  `kind: "target"` 和裸 N CID，按返回的 `frameUrl` 用
  `createEmbeddedSessionHostBridge` 加载；等编辑器显示初始正文，取 `events`
  基线。经本附件 `rpc` 调 `tools/call` 的 `update_note`（title、text）及
  `save`，核对非错误 `structuredContent.status=saved`、新 `bundleCid`
  不等于 N；等更高序号的快照 `retainedBundleCid`
  一致。父用自己的 Bundle 接口立即读回，再卸载发
  `detach`，等宽限结束并观察子终态、子 owner 释放，再按 TC-16 复读，最后关父。关闭而不先卸载的对照见 TC-15。
- 集成及部署使用当前工作树构建，独立、空的仓内忽略目录作为每轮
  `IPAB_STATE_DIR`，`IPAB_DAEMON_UI_PORT=0`，仅回环、独立浏览器配置，不用日常 Daemon、线上 Swarm、全局安装或发布。下文
  `ipab` 指
  `node .\apps\cli\dist\main.js`。每轮核对实际 state、端口、进程和构建 SHA；按事件等待并设明确超时（就绪 60 秒，回收为配置宽限加 60 秒），超时失败。结束关闭本轮会话、浏览器和
  `ipab daemon stop`，等进程退出再清理自建数据。
- 记录命令、选择器、版本、轮次、脱敏请求路径与状态、错误层、会话图与引用计数差值；浏览器留帧树与响应头。去掉票据、查询值和私有内容。缺夹具、浏览器或可观察证据记阻塞，不以 mock、未执行或单次根检查替代。

## 实现测试（自动化）

- 声明与授权（Q1、Q2）：[TC-01 声明构建](./cases/TC-01.md)、[TC-02 产物兼容](./cases/TC-02.md)、[TC-03 实例决策](./cases/TC-03.md)、[TC-04 Console 迁移](./cases/TC-04.md)
- 通道与作用域（Q3、Q4）：[TC-05 托管端到端](./cases/TC-05.md)、[TC-06 prepared 端到端](./cases/TC-06.md)、[TC-07 附件隔离](./cases/TC-07.md)、[TC-08 一次解析](./cases/TC-08.md)、[TC-09 复用隔离](./cases/TC-09.md)、[TC-10 只读协议](./cases/TC-10.md)
- 挂载图与浏览器（Q5、Q6）：[TC-11 图约束](./cases/TC-11.md)、[TC-12 视图缓存](./cases/TC-12.md)、[TC-13 浏览器多层桥](./cases/TC-13.md)
- 容量、释放与交接（Q7、Q8）：[TC-14 并发预占](./cases/TC-14.md)、[TC-15 撤销回收](./cases/TC-15.md)、[TC-16 保存交接](./cases/TC-16.md)、[TC-17 交接竞态](./cases/TC-17.md)
- 交付回归（Q9）：[TC-18 契约与门禁](./cases/TC-18.md)

## 部署测试（端到端／手工）

- 本地隔离构建与运行：[D-01 策略切换](./cases/D-01.md)、[D-02 双路径保存](./cases/D-02.md)
- 本地隔离浏览器：[D-03 嵌套与缓存](./cases/D-03.md)

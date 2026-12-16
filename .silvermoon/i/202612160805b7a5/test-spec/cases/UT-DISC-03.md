# UT-DISC-03：资源路径冲突检测

- 目标测试文件：`apps/cli/test/app-discovery.test.ts`

## 前置条件

准备声明了合法 `discovery` 的 `ipab.yaml` 源码目录，同时在其 `resources`
配置对应的源码路径中放置自定义 `ipab-discovery.v1.json`
文件（以及占据该路径的同名目录）。

## 操作步骤

1. 在 `ipab.yaml` 同时声明 `discovery` 与覆盖 `resources/ipab-discovery.v1.json`
   的 `resources` 条目，执行 `buildApp`。
2. 在 `ipab.yaml` 省略 `discovery` 但保留 `resources/ipab-discovery.v1.json`
   自定义文件，执行 `buildApp`。

## 预期结果

1. 同时声明 `discovery` 且存在资源路径冲突（同名文件或目录）时，`buildApp`
   失败并报明确的资源冲突错误，不静默覆盖。
2. 省略 `discovery` 时按普通资源文件复制语义处理，不误报冲突。

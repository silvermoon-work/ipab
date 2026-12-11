# 测试规格（索引）：将自托管 Hub 服务端拆分为独立 App（`@ipab/hub`）

> 对应测试范围：[test-scope/Spec.md](../test-scope/Spec.md)

## 公共测试环境与前置条件

- Node.js 版本符合根 `.node-version`（`>=22.20.0`），使用根 `package.json`
  声明的 `pnpm` 版本完成 `pnpm install`。
- 自动化用例运行前已在工作区完成构建或由 Vitest / 根 `pnpm check`
  触发对应包构建。
- 涉及文件与网络端口的测试均使用独立临时目录（由测试框架创建并在结束后清理）与回环随机端口（`127.0.0.1:0`），不污染用户主目录
  `~/.ipab`。

## 测试用例索引

| 用例 ID | 类型                     | 所属模块 / 场景                       | 用例名称                                              | 详情链接                           |
| ------- | ------------------------ | ------------------------------------- | ----------------------------------------------------- | ---------------------------------- |
| `TC-01` | 实现测试（自动化）       | `@ipab/hub-protocol`                  | 协议签名验签、重放保护与 CAR 编解码                   | [cases/TC-01.md](./cases/TC-01.md) |
| `TC-02` | 实现测试（自动化）       | `@ipab/hub-protocol/unixfs`           | 路径规范化与 UnixFS 树变更                            | [cases/TC-02.md](./cases/TC-02.md) |
| `TC-03` | 实现测试（自动化）       | `@ipab/hub`（`ipab-hub`）             | 精简 CLI 参数解析、环境变量优先级与非法参数校验       | [cases/TC-03.md](./cases/TC-03.md) |
| `TC-04` | 实现测试（自动化）       | `@ipab/hub`（`ipab-hub`）             | 优雅关闭信号处理与既有数据目录零迁移启动              | [cases/TC-04.md](./cases/TC-04.md) |
| `TC-05` | 实现测试（自动化）       | `@ipab/cli`（`ipab`）                 | 移除 `hub init`/`serve` 迁移提示与保留 Owner 远程命令 | [cases/TC-05.md](./cases/TC-05.md) |
| `TC-06` | 实现测试（自动化）       | 跨包协同（`@ipab/hub` + `@ipab/cli`） | 独立 Hub 与 CLI 端到端协作闭环与 `hub ui`             | [cases/TC-06.md](./cases/TC-06.md) |
| `TC-07` | 实现测试（自动化）       | 依赖隔离与交付门禁                    | 依赖隔离断言、`publint` 与 11 包 `package-smoke`      | [cases/TC-07.md](./cases/TC-07.md) |
| `TC-08` | 部署测试（端到端／手工） | 自托管部署与文档                      | 独立安装、HTTPS/反代接入与自托管文档走查              | [cases/TC-08.md](./cases/TC-08.md) |

## 实现测试（自动化）

- **`@ipab/hub-protocol` 共享协议与 UnixFS 核心**
  - [TC-01：`@ipab/hub-protocol` 协议签名验签、重放保护与 CAR 编解码](./cases/TC-01.md)
  - [TC-02：`@ipab/hub-protocol/unixfs` 路径规范化与 UnixFS 树变更](./cases/TC-02.md)
- **`@ipab/hub`（`ipab-hub`）独立服务端 CLI 与存储兼容**
  - [TC-03：`ipab-hub` 精简 CLI 参数解析、环境变量优先级与非法参数校验](./cases/TC-03.md)
  - [TC-04：`ipab-hub` 优雅关闭与既有数据目录零迁移启动](./cases/TC-04.md)
- **`@ipab/cli`（`ipab`）命令面变化与跨包协同闭环**
  - [TC-05：`@ipab/cli` 移除 `hub init`/`serve` 并保留 Owner 远程管理命令](./cases/TC-05.md)
  - [TC-06：独立 `@ipab/hub` 与 `@ipab/cli` 跨包协同闭环](./cases/TC-06.md)
- **依赖隔离、交付物校验与 Package Smoke**
  - [TC-07：依赖隔离断言、`publint` 与 11 包 `package-smoke` 验证](./cases/TC-07.md)

## 部署测试（端到端／手工）

- **自托管 Hub 独立部署、HTTPS/反代接入与文档走查**
  - [TC-08：独立安装 `ipab-hub`、HTTPS/反代模拟接入与自托管文档走查](./cases/TC-08.md)

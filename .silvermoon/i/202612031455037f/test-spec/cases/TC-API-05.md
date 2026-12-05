# TC-API-05: `daemon-auto-start-and-exemptions`

- **阶段**：实现测试（自动化）
- **所属模块**：`apps/cli`

## 前置条件

1. 准备全新空白临时 `stateDir`，确认该目录下不存在运行中的 Daemon 与
   `endpoint.json`。

## 操作步骤

1. 依次执行 `ipab --help`、`ipab --version`、`ipab doctor`。
2. 验证此时 `swarm-daemon/endpoint.json` 仍不存在。
3. 执行纯本地命令 `ipab config get history.limit` 或 `ipab daemon ui`。
4. 随后调用受鉴权 `POST /v1/daemon/shutdown` 关闭该临时 Daemon。

## 预期结果

1. `--help`、`--version`、`doctor` 均正常返回且不拉起后台 Daemon。
2. 执行 `config get` 或 `daemon ui` 时自动按需拉起本机 Daemon、生成
   `endpoint.json` 并正常返回结果；且未安装任何系统自启项。
3. `shutdown` 后 Daemon 优雅释放锁、关闭端口并删除 `endpoint.json`，无残留进程。

# TC-E2E-02: `e2e-daemon-ui-and-telemetry`

- **阶段**：部署测试（端到端／手工）
- **所属环境**：本机真实构建并链接的 `ipab` CLI 与浏览器

## 前置条件

1. 完成构建与 `pnpm link-cli`，先确认或停止旧 Daemon。

## 操作步骤

1. 运行 `ipab daemon ui --open`。
2. 在终端依次执行 `ipab config get`、`ipab pin list`、`ipab history list` 与一次
   `ipab open`。
3. 在浏览器中查看 Daemon 自带 WebUI 的「总览与观测」与各 Swarm 视图，并检查
   `<state-dir>/swarm-daemon/telemetry.log`（如有慢操作）。

## 预期结果

1. `ipab daemon ui --open` 自动确保本机 Daemon 运行并打开
   `http://127.0.0.1:<port>/`。
2. 页面实时展示活跃任务、最近 CLI 命令访问记录、SQL 指纹统计 Top、慢事件与既有 Swarm 状态；页面与日志均无任何 Token 或密钥泄漏。

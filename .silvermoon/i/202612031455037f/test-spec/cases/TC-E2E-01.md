# TC-E2E-01: `e2e-concurrent-sync-and-open`

- **阶段**：部署测试（端到端／手工）
- **所属环境**：本机真实构建并链接的 `ipab` CLI 与常驻本机 Daemon

## 前置条件

1. 完成构建与 `pnpm link-cli`，重启本机 Daemon。
2. 本机已加入至少一个远程 Swarm（或配置慢速同步场景），同时本机 Store 中已有可打开的 Content
   Bundle（或 `local` Swarm 内容）。

## 操作步骤

1. 触发本机 Daemon 对远程 Swarm 进行新一轮 HEAD 同步与内容拉取。
2. 在后台同步正在拉块期间，另开终端并发多次执行
   `ipab open <local-or-cached-ref>` 与 `ipab pin list`、`ipab history list`。

## 预期结果

1. 前台 `ipab open` 与查询命令迅速响应打开，不再等待 30 秒或出现
   `Error: Retention coordination is unavailable.`。
2. 后台 Swarm 同步完成后，所有内容完整保留且无数据损坏。

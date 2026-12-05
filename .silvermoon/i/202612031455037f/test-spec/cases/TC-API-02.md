# TC-API-02: `store-and-host-domain-apis`

- **阶段**：实现测试（自动化）
- **所属模块**：`apps/cli`

## 前置条件

1. 使用独立临时 `stateDir` 与受管 Daemon 实例。

## 操作步骤

1. 通过薄 CLI 依次执行：
   - `config set history.limit 50`、`config get history.limit`、`config reset history.limit`；
   - `swarm set s1 <url1>`、`swarm use s1`，再在不传 `--swarm` 时检查
     `config get swarm.default`；
   - `bundle import <car>`、`bundle inspect <cid>`、`pin <cid>`、`pin list`、`pin show <cid>`、`unpin <cid>`、`store usage`、`store gc`。
2. 直接请求 Daemon `POST /v1/swarms/fs/ls` 但省略 `swarm` 参数。

## 预期结果

1. 上述 CLI 命令全部经 `/v1/host/*` 与 `/v1/store/*`
   执行成功，输出格式与退出码与既有契约一致。
2. `swarm use` 仅更新 `swarm.default` 配置；Daemon 对省略 `swarm` 参数的 Swarm
   API 明确返回 400 参数错误，不读取隐式当前 Swarm。

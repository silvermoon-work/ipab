# TC-API-03: `swarms-fs-composition-and-cas`

- **阶段**：实现测试（自动化）
- **所属模块**：`apps/cli`

## 前置条件

1. 使用独立临时 `stateDir`（无任何远程 Swarm、无 Kubo），启用内置 `local`
   Swarm 与受管 Daemon。

## 操作步骤

1. 通过薄 CLI 在 `local`
   Swarm 执行：`publish`、`fs ls`、`fs stat`、`fs set`、`fs rm`、`register set/list/remove`、`templates set/list/remove`、`skills set/list/show/remove`、`search`。
2. 对同一路径发送带有过期 `expect` CID 的 `POST /v1/swarms/fs/set` 与
   `POST /v1/swarms/fs/rm`。
3. 核查 Daemon 运行期间未触发外部网络调用或 Kubo 启动。

## 预期结果

1. Registry、Templates、Skills 与 Publish 均正确复用 `/v1/swarms/fs/*` 与
   `/v1/store/inspect` 完成读写，结果与旧实现语义一致。
2. 过期 `expect`
   请求被 Daemon 原子拒绝并返回明确 CAS 冲突错误，未破坏当前 HEAD。
3. 全程保持纯本地零网络副作用。

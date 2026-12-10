# 测试规格（索引）：执行结果的便捷访问

> 本文件承接 `test-scope/Spec.md` 的分组结构，每条测试用例对应 `cases/`
> 下独立文件。

## 公共测试环境与前置条件

- 工作目录：`D:\Code\ipab.worktrees\exec-output-access`（Node.js
  `>=22.20.0`，`pnpm` 已安装）。
- 自动化测试基于 Vitest + 隔离临时 `stateDir` 与内存/本地测试 `IpfsStore` /
  `DaemonService` 运行，不污染宿主真实 `~/.ipab`。

## 实现测试（自动化）

- **只读目标解析（`fs cat` / `fs ls` / `fs stat`）**
  - [TC-01：`ipab://` URI、普通路径与 `--swarm` 冲突校验](./cases/TC-01.md)
  - [TC-02：`ipfs://<CID>[/<subpath>]` 直接内容寻址与裸 CID 提示](./cases/TC-02.md)
- **`ipab fs cat` 流式读取与安全边界**
  - [TC-03：`fs cat` 文本/raw 块读取、`--offset`/`--limit` 与 `--json` 拒绝](./cases/TC-03.md)
  - [TC-04：`fs cat` TTY 二进制保护与目录/非文件 IPLD 块处理](./cases/TC-04.md)
- **执行结果实挂载与 SQLite 弱引用**
  - [TC-05：`exec`/`open` 实挂载、并发安全与 SQLite 弱引用](./cases/TC-05.md)
  - [TC-06：`history remove` 默认保留、`--delete-output` 卸载与旧记录兼容](./cases/TC-06.md)
- **Daemon MCP `fs_*` 对称性**
  - [TC-07：MCP `fs_cat`、`fs_ls`、`fs_stat`、`fs_history` 对称性](./cases/TC-07.md)

## 部署测试（端到端／手工）

- **单机真实 `ipab exec` 到 `ipab fs` 访问闭环**
  - [TC-08：构建后 CLI 端到端实操验收](./cases/TC-08.md)

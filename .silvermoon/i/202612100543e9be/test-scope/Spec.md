# 测试范围：执行结果的便捷访问

> 本文件按「实现测试（自动化）」与「部署测试（端到端／手工）」两个顶层大类组织，仅列测试用例名称与简短描述；具体前置条件、步骤与预期结果见
> `test-spec`。

## 实现测试（自动化）

- **只读目标解析（`fs cat` / `fs ls` / `fs stat`）**
  - **URI 与路径解析**
    - `TC-01`：`ipab://<swarm>/<path>`、`ipab:///<path>` 与普通路径解析及与
      `--swarm` 冲突返回 `exit 2`。
    - `TC-02`：`ipfs://<CID>` 与 `ipfs://<CID>/<subpath>`
      直接内容寻址（含非法 IPFS URI 返回 `exit 2`、不存在路径返回
      `NOT_FOUND`、误传裸 CID 未命中时提示 `ipfs://`）。
- **`ipab fs cat` 流式读取与安全边界**
  - **基础读取与参数校验**
    - `TC-03`：读取普通 UnixFS 文件与 `raw` 块，`--offset` / `--limit`
      字节切片、越界返回空内容（`exit 0`）、禁用 `--json` 返回 `exit 2`
      与非法参数拒绝。
  - **TTY 二进制保护与非文件块**
    - `TC-04`：TTY 下拦截含 NUL 或非法 UTF-8 的二进制内容（0 字节写入 stdout、`exit 1`
      `BINARY_OUTPUT`），非 TTY 管道与 `--raw` 正常无损透传；目录报错
      `IS_DIRECTORY`；`dag-cbor` 需 `--raw` 方可输出。
- **执行结果实挂载与 SQLite 弱引用**
  - **实挂载与并发安全**
    - `TC-05`：`exec` / `open` 成功产出后挂载至 `local`
      `runs/<runId>/output`，终端打印 `Mounted:`、`history list/show` 展示
      `Mount:` / `outputPath`，多路并发 `exec`
      全部稳定挂载无丢失，且新记录不再创建 `history:<runId>` hold。
  - **`history remove` 与挂载联动及旧记录兼容**
    - `TC-06`：`history remove` 默认仅删 SQLite 记录与日志并保留 `local`
      挂载；传入 `--delete-output` 时原子卸载未修改的
      `runs/<runId>/output`，安全跳过已缺失或已被用户覆盖的路径；存量
      `retention.owned === true` 旧记录照常释放旧 hold。
- **Daemon MCP `fs_*` 对称性**
  - **工具调用与契约**
    - `TC-07`：MCP `fs_cat` 读取文本/二进制（`utf8`/`base64`、`maxBytes`
      截断、`offset`、`raw`），`fs_ls` 支持 `ipfs://` 与
      `recursive`/`all`，`fs_stat` 修复非 Bundle CID 查询，`fs_history` 返回
      `outputPath`。

## 部署测试（端到端／手工）

- **单机真实 `ipab exec` 到 `ipab fs` 访问闭环**
  - **构建后 CLI 实操验收**
    - `TC-08`：使用构建后的 `ipab` CLI 执行真实 App，验证终端 `Mounted:`
      输出，直接用 `ipab fs ls` / `fs stat` / `fs cat` 访问
      `runs/<runId>/output` 与 `ipfs://<outputCid>`，并验证 `history remove`
      默认保留与 `--delete-output` 卸载行为。

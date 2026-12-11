# 核心设计：拆分后 `@ipab/cli`（`ipab`）与 `@ipab/hub`（`ipab-hub`）的 CLI 命令面、参数精简与多 Hub 演进预留

> 配套补充设计见 [Supplemental.md](./Supplemental.md)（涵盖共享协议包
> `@ipab/hub-protocol`、存储兼容、最小依赖与 Trusted
> Publishing、CI/Smoke、跨包测试与自托管 HTTPS 文档设计）。

## 1. 拆分后两个程序的 CLI 命令面变化（原 `ipab` 减少哪些）

### 1.1 `@ipab/cli`（`ipab`）移除的命令与参数

`@ipab/cli` 移除全部 Hub 服务端生命周期逻辑，仅精简以下
**2 个子命令及其专属参数**：

| 原命令           | 移除的参数                                                                                   | 拆分后的处理策略                                                                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ipab hub init`  | `--name NAME`、`--dir DIR`、`--max-history N`                                                | 从 `ipab --help` 与 `ipab hub --help` 移除；若用户仍执行 `ipab hub init ...`，返回明确的迁移引导错误（退出码 `2`）：提示安装 `@ipab/hub` 并改用 `ipab-hub init`。   |
| `ipab hub serve` | `--dir DIR`、`--listen HOST:PORT`、`--trust-proxy`、`--join-code CODE`、`--no-join-requests` | 从 `ipab --help` 与 `ipab hub --help` 移除；若用户仍执行 `ipab hub serve ...`，返回明确的迁移引导错误（退出码 `2`）：提示安装 `@ipab/hub` 并改用 `ipab-hub serve`。 |

### 1.2 `@ipab/cli`（`ipab`）保留不变的命令与参数

所有 **Owner 远程管理命令**与 **客户端 Swarm 读写命令** 均保留在 `ipab`
中，参数签名**零破坏性变更**：

- `ipab hub`
  组描述更新为：`Administer a self-hosted Swarm Hub remotely (Owner commands & local Web UI)`。
- **保留的 Owner 远程管理命令**：
  - `ipab hub request list [--url HUB_URL] [--owner OWNER_PUBLIC_KEY]`
  - `ipab hub request review REQUEST_ID (--approve | --reject) [--permissions PERMS] [--url HUB_URL] [--owner OWNER_PUBLIC_KEY]`
  - `ipab hub member list [--url HUB_URL] [--owner OWNER_PUBLIC_KEY]`
  - `ipab hub member add PUBLIC_KEY [--permissions PERMS] [--url HUB_URL] [--owner OWNER_PUBLIC_KEY]`
  - `ipab hub member remove PUBLIC_KEY [--url HUB_URL] [--owner OWNER_PUBLIC_KEY]`
  - `ipab hub authority update [HUB_PUBLIC_KEY...] [--hub-key KEY...] [--url HUB_URL] [--owner OWNER_PUBLIC_KEY]`
  - `ipab hub ui [HUB_URL] [--hub-url URL] [--owner OWNER_PUBLIC_KEY] [--swarm ALIAS] [--hub-dir DIR] [--port PORT] [--open] [--read-only]`
- **保留的客户端 Swarm 命令**：`swarm join` / `swarm connect` / `swarm use` /
  `swarm list` / `swarm profile`、`publish` / `get` / `fs` / `open` / `daemon` /
  `mcp` / `skills` 等全部不变。

---

## 2. `ipab-hub` 参数必要性审视与精简设计

围绕“`ipab-hub` 的核心场景就是**极简、好记地把自托管 Hub 跑起来**”，对原
`hub init` / `hub serve`
的所有参数逐项审视，严格区分“必要参数”与“非必要噪音参数”：

| 参数                                      | 归属             | 必要性判断                                                                                       | 决策                                                                                                                                                 |
| ----------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dir DIR`                               | `init` / `serve` | **必要**（决定数据存放在哪，且常挂独立数据盘）                                                   | **保留**（默认 `IPAB_HUB_DIR` 或 `<HOME>/.ipab/hub`，零参数也能直接跑）                                                                              |
| `--name NAME`                             | `init`           | **必要**（给新 Swarm 起一个可读名字）                                                            | **保留**（默认 `ipab-hub`）                                                                                                                          |
| `--listen HOST:PORT`                      | `serve`          | **必要**（决定绑定本机回环还是局域网/反代端口）                                                  | **保留**（默认 `IPAB_HUB_LISTEN` 或 `127.0.0.1:8787`）                                                                                               |
| `--trust-proxy`                           | `serve`          | **必要（公网反代场景）**（Cloudflare Tunnel / Caddy 下限流必须识别真实来源 IP）                  | **保留**（默认 `false`，支持 `IPAB_HUB_TRUST_PROXY=1`）                                                                                              |
| `--join-code CODE` / `--no-join-requests` | `serve`          | **必要（安全准入控制）**（防止公网暴露的 Hub 被陌生人刷入群请求）                                | **保留**（默认开放申请；支持 `IPAB_HUB_JOIN_CODE` / `IPAB_HUB_NO_JOIN_REQUESTS=1`）                                                                  |
| `--json` / `--help` / `--version`         | 全局             | **必要（CLI 基础规范与自动化脚本）**                                                             | **保留**                                                                                                                                             |
| `--max-history N`                         | 原 `init`        | **非必要**（底层快照保留窗口调优，99% 用户不关心）                                               | **从 CLI 参数移除**（固定默认 `30`，仅保留高级环境变量 `IPAB_HUB_MAX_HISTORY` 与 JS API 参数）                                                       |
| `--swarm-id ID`                           | 原 `init`        | **非必要**（新建 Swarm 永远应自动随机生成 16 位 hex）                                            | **从 CLI 参数移除**（仅保留 JS API 参数供测试/灾备工具调用）                                                                                         |
| `--owner-key-file PATH`                   | 草案新增         | **非必要（高频噪音）**（单机自动复用 `~/.ipab/identity/key.json`，无头服务器可通过环境变量注入） | **不作为 CLI 参数**（默认读写 `<HOME>/.ipab/identity/key.json`，支持高级环境变量 `IPAB_HUB_OWNER_KEY_FILE` 覆盖；`serve` 运行期绝不读取 Owner 私钥） |

### 2.1 精简后的最终 CLI 签名（极简好记）

```text
# 1. 初始化一个新 Hub（零参数即可开箱使用）
ipab-hub init [--dir DIR] [--name NAME] [--json]

# 2. 启动 Hub HTTP 服务（纯无头 API，永不挂载 Web UI）
ipab-hub serve [--dir DIR] [--listen HOST:PORT] [--trust-proxy] [--join-code CODE | --no-join-requests] [--json]

# 全局：-h/--help、-v/--version、--json
# 退出码：0 成功 / 1 运行错误 / 2 参数或互斥冲突错误
```

### 2.2 核心使用场景（2 步跑起来）

- **场景 A：本机 / Tailscale 快速起一个 Hub**
  ```sh
  ipab-hub init --name "My Team"
  ipab-hub serve
  ```
- **场景 B：服务器 / NAS + Cloudflare Tunnel 或 Caddy（systemd / Docker 友好）**
  ```sh
  IPAB_HUB_DIR=/var/lib/ipab-hub \
  IPAB_HUB_LISTEN=127.0.0.1:8787 \
  IPAB_HUB_TRUST_PROXY=1 \
  IPAB_HUB_JOIN_CODE=secret-code \
  ipab-hub serve
  ```
  - 参数优先级统一为：**显式 CLI 参数 > 环境变量 > 默认值**；
  - 收到 `SIGINT` / `SIGTERM` 时优雅停止监听并关闭 `IpfsStore`（退出码 `0`）。

---

## 3. 未来演进对齐：让新 `ipab-hub` 加入 Existing Swarm 并通过 IPFS/P2P 做备份

> 注：多 Hub P2P 同步与切主的完整实现归属 Post-GA Idea
> `2026120604142a25`（`backbone-hub-failover`），不在本 Idea 中实现；但本 Idea 在命令面与存储结构上提前对齐，确保后续平滑演进、不推翻现有参数。

### 3.1 目标命令模型（与 `init` 对称的 `join`）

当用户已有运行中的 Swarm，希望在另一台服务器/NAS 上部署一台备用 `ipab-hub`
并通过 IPFS/P2P 持续同步备份时，命令面设计为与 `init` 对称的
**`ipab-hub join`**：

```text
# 未来 Post-GA 新增子命令（与 ipab-hub init 并列）：
ipab-hub join <HUB_URL> --owner <OWNER_PUBLIC_KEY> [--dir DIR] [--json]
```

完整闭环流程：

1. **接入并拉取初始快照（`ipab-hub join`）**：
   - 在新机器生成独立的 `hub-identity.json`（新的
     `hubPublicKey`，**不需要 Owner 私钥**）；
   - 连接 `<HUB_URL>` 验证 `Owner -> HubAuthority -> Hub`
     双跳信任链，校验并拉取当前 `HEAD` 及其完整 UnixFS Merkle DAG 块到本地
     `<dir>/blocks`（`@ipab/ipfs-store` 标准内容寻址块存储）；
   - 将本机 `hub-state.json`
     标记为备用角色（`role: "standby"`，只读备份、不接受客户端直写，防止双主脑裂），并记录对等 Hub 同步源。
2. **持续 IPFS / P2P 备份同步（`ipab-hub serve`）**：
   - 运行同一条 `ipab-hub serve` 启动备用节点；
   - 备用节点基于标准内容寻址 CID，通过 Hub 间 P2P 同步通道（IPFS Bitswap /
     libp2p 或增量 CAR 同步）持续追平主 Hub 的最新 `HEAD`
     与新增数据块，并在本地按 CID 哈希自验证，形成完整异地备份。
3. **安全切主（无脑裂接管）**：
   - Owner 在个人设备上通过既有远程命令
     **`ipab hub authority update <NEW_PRIMARY_HUB_PUBKEY>`** 递增
     `authorityEpoch` 授权备用节点（同时吊销旧主节点签发权）；
   - 备用节点提升为主角色并更新 DNS / Swarm 入口指向，所有客户端自动校验新
     `authorityEpoch` 无缝切换。

### 3.2 本 Idea（`split-hub-app`）为此做的最小架构预留

1. **子命令可扩展**：`ipab-hub` 顶层采用 `init` / `serve`
   子命令结构，未来直接平行新增 `join`（及切主管理命令），不影响已有 `init` /
   `serve` 任何参数。
2. **存储格式向前兼容**：`hub-state.json`（`v: 1`）默认表示单主模式，未来新增可选
   `role` / `peers` 字段可零迁移兼容；底层块存储统一使用 `@ipab/ipfs-store`
   标准 CID 块，天然可直接接入 IPFS/P2P 块级复制而无需重做存储层。
3. **无状态信任锚复用**：`ipab hub authority update` 已保留在 `@ipab/cli`
   中，天然支持未来多 Hub 密钥授权与轮换。

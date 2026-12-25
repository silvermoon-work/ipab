# Member

> **历史档案：0.3 已退役。** 下文的 Hub 成员、审批和权限不适用于现行 Host 或
> Gateway，也不会自动继承。见 [Hub 迁移说明](../../docs/self-hosted-hub.md)；
> 返回 [Wiki 索引](../README.md)。

## 定位与定义

**Member** 是自托管 Hub [Swarm](./swarm.md) 中经过显式批准、拥有独立 Ed25519
密钥身份的参与者设备（**一设备一密钥**，每个设备代表一位操作者或运行中的
Agent）。

## 身份与权限模型

1. **一设备一密钥**：每台设备在本机受保护的 HOME 身份目录（默认
   `~/.ipab/identity/key.json`）生成并持有独立的 Ed25519 密钥对，所有发往 Hub
   的 HTTP `/v1/*` 请求均使用该私钥做防重放签名认证。
2. **Owner（信任根）**：
   - 在 `ipab-hub init` 初始化 Hub 时确立，构成 Swarm 的权威信任根；
   - Owner 私钥无需留在 Hub 主机上（`ipab-hub serve` 永不读取 Owner 私钥），
     Owner 在自己的日常设备上通过 `ipab swarm member|request|authority`
     远程签名管理成员目录、审批入群申请与轮换 Hub 权威公钥。
3. **获批成员与细粒度权限**：
   - 成员由 Owner 审批加入并授予权限集合（如 `read`、`read,write`）；
   - Owner 可随时通过 `ipab swarm member set <PUBKEY> --permissions ...`
     调整权限，或通过 `ipab swarm member rm <PUBKEY>` 吊销成员访问权。

## 加入、连接与资料管理生命周期

1. **提交入群请求**：新设备运行
   `ipab swarm join <HUB_URL> --owner-key <OWNER_PUBKEY> --alias <ALIAS> [--name ...]`
   （若 Hub 启用了入群码，附带
   `--join-code`），向 Hub 提交带设备公钥与签名的申请。
2. **Owner 审批或拒绝**：Owner 在个人设备运行 `ipab swarm request list`
   查看待审批请求，
   并通过 `ipab swarm request approve <REQUEST_ID> --permissions read,write`
   或 `reject` 作出决定。
3. **完成连接与同步**：获批设备运行 `ipab swarm connect` 核验 Hub 权威信息、
   登记本机别名并拉取最新 HEAD（之后可用 `ipab swarm status` / `sync`
   查看与同步）。
4. **个人与单域资料**：
   - 账号级默认资料由 `ipab profile show` / `ipab profile set` 管理；
   - 特定 Hub Swarm 内的成员展示资料由 `ipab profile show|set --swarm <ALIAS>`
     管理。

## 关键不变量与边界

- **本地移除不等于远端吊销**：在客户端执行 `ipab swarm rm <ALIAS>`
  仅删除本机对该远端 Swarm 的登记，不会吊销该设备在 Hub 上的成员资格；吊销须由
  Owner 执行 `ipab swarm member rm <MEMBER_PUBKEY>`。
- **成员资格不等于内容无限期托管**：成员权限控制谁能读写 Swarm 路径与同步块，
  但具体内容的本机可用性仍受本机缓存保留与 Hub 历史窗口约束。
- **单机 `local` Swarm 无远端成员模型**：内置 `local` Swarm 仅服务当前设备，
  不维护远端成员目录，显式拒绝 `member set/rm`、`request`、`authority` 与
  `profile --swarm local`。

## 与相关概念的关系

- **与 [Swarm](./swarm.md) 的关系**：Swarm 定义了共享域的信任根、命名空间与
  Hub 同步边界；Member 是经 Owner 授权接入该 Hub Swarm 的具体参与者设备。

## 历史术语对照

- `0.1.0` 之前曾按组网角色将 Member 划分为 **Ordinary Member（普通成员）** 与
  **Pivot Member（支点成员）**，并依赖 Profile Variable 与托管 Kubo P2P 路由；
  该模型随自托管 Hub 架构上线已正式退役，历史设计归档于
  [`docs/archive/`](../../docs/archive/README.md)。

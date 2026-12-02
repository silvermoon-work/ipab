# Swarm

## 定位与定义

**Swarm** 是人与多个 Agents 共同参与的**私有信息共享域**。

在一个 Swarm 内，所有获准加入的 [Member](./member.md) 共享同一个命名空间（Swarm
Names）与内容分发私网，使文档、数据、应用、模板、Skills 和工作成果能够以
[Artifact Bundle](./artifact-bundle.md) 与
[Version Bundle](./version-bundle.md) 的形式跨设备、跨会话被发现、获取和持续迭
代。

一个 Swarm 在架构上严格对应：

- **一个控制层 Scope**：持有不可变的 Owner 信任根，承载成员名册、授权与最新
  HEAD 指针。
- **一个独立的 IPFS 私有网络**：由该 Swarm 专属的预共享密钥（PSK /
  `swarm.key`）与 `LIBP2P_FORCE_PNET=1` 强制隔离。

## 两层结构：控制层与数据层

Swarm 将自身的状态划分为**控制层**与**数据层**两层：

1. **控制层（Scope / `2N + 1` 个 Variables）**
   负责成员身份、授权包、公开资料与最新指针的发现与一致性更新，不存放业务内容
   本身。对包含 Owner 在内的 `N` 个成员，一个正常 Swarm 的控制层由 **`2N + 1`
   个存活 Variable** 组成（1 Config + 1 HEAD + `N` Profile + `N - 1` Approval；
   Scope 本身持有不可变 Owner 信任根，不计入 Variable，Owner 自身不需要
   Approval Variable）：

   | 名称                                                       | Description（记录信息）                                                                                                                                                                                                    | 谁可以写                                                                                                                             |
   | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
   | [**Config Variable**](./config-variable.md)（`configUrl`） | Swarm 全局配置与跨设备稳定入口：不可变 `scopeId` / Owner 绑定、名称与描述、当前 `headId`、`epoch` 与拍平的成员目录（`publicKey`/`role`/`profileId`/`approvalId`，`peerId` 由 `publicKey` 确定性推导）；成员轮换时 URL 不变 | 仅 **Owner**（直接签名）                                                                                                             |
   | [**HEAD Variable**](./head-variable.md)                    | 指向当前最新 Publication CID 的可变指针（`{ root: PUBLICATION_CID }`），通过 content-CID CAS 更新                                                                                                                          | **Owner**、**Pivot Member**（持含 `headId` 证书），或持 Pivot 签发 `ScopeWriteReceipt` 的 **Ordinary Member**（冻结/轮换仅限 Owner） |
   | [**Approval Variable**](./approval-variable.md)            | 单名非 Owner 成员的 2 字段 `{ v: 2, ciphertext }` 双 ECDH 认证加密信封（隐式绑定 Config 上下文保护 Swarm PSK 与按 `role` 签发的写证书）；Owner 无此 Variable（`approvalId: null`）                                         | 仅 **Owner**（直接签名）                                                                                                             |
   | [**Profile Variable**](./profile-variable.md)              | 单名成员的公开资料（`name`、`description`）、候选监听地址快照（`addresses`，绑定 `peerId`）、`pivot` 声明与 `updatedAt`                                                                                                    | **Owner** 及**该 Profile 对应的 Member 本人**（持精确 `profileId` 证书，仅限写自身 Profile）                                         |

2. **数据层（IPFS 私有网络与 State Bundle）**
   负责实际 Artifact Bundle 字节块的传输与存储。HEAD 指向的 Publication 关联准确
   的 **Swarm State Bundle**（一个普通 Artifact Bundle，包含根配置与完整的
   `Name → CID` 映射）。

```text
Config Variable (configUrl)
  ├── members[].profileId  ──▶ Profile Variables（公开资料、候选地址与 Pivot 声明；0 次读 Approval）
  ├── members[].approvalId ──▶ Approval Variables（仅成员本人首次/轮换解封，或 Owner 轮换重加密）
  └── headId               ──▶ HEAD Variable ──▶ Publication ──▶ Swarm State Bundle (Name → CID)
```

## 跨设备身份与本机别名

- **规范身份（`configUrl`）**：形如 `https://<service>/v1/<scopeId>/<configId>`
  的完整 Config Variable URL，是 Swarm 跨设备的唯一规范标识。
- **本机别名（Local Alias）**：用户可以在某台设备上通过 `swarm set` 为某个
  `configUrl` 设置短名（如 `work`）或设为默认 Swarm。本机别名仅保存在本地，不
  是跨设备身份，也不会写入共享的 State Bundle。

## 私网组网模型

Swarm 采用**“Pivot 自声明 + 私网路由 + 本机协调守护进程”**的私有组网模型，而非
全员常驻全连接：

- **严格私网隔离**：每个 Swarm 拥有独立 PSK，禁用公共 Bootstrap、公共 HTTP 路由、
  AutoConf、AutoTLS、AutoNAT 与 mDNS，不接入公网 IPFS 路由。
- **按需连接，成员不等于常驻连接**：取消全员常驻 Peering；
  [Ordinary Member](./member.md#ordinary-member普通成员) 通过少量健康的
  [Pivot Member](./member.md#pivot-member支点成员) 接入私网路由，按需发现并连
  接内容提供者。
- **协调层与传输层分离**：IPAB 协调守护进程负责从控制层发现 Pivot、有界探活、
  本机降级冷却与 Kubo 拓扑同步；节点间路由、中继 reservation、打洞升级与
  Bitswap 块传输由私网 Kubo 负责。

## 关键不变量与边界

- **域间严格隔离**：不同 Swarm 各自独立，不共享默认命名表或私网 PSK，不会把个
  人域与团队域的同名内容混为一谈。
- **控制层公开元数据不存秘密**：Variables 公开可读，仅承载公开元数据、加密后的
  授权包与候选地址，严禁写入明文 PSK、私钥或高频心跳。
- **成员移除触发原子轮换**：移除成员时，Owner 冻结旧 HEAD，轮换新的 HEAD、PSK
  与 `epoch`，仅为剩余成员重加密授权包并发布新 Config；被移除成员不会从旧缓存
  中复活。
- **入网不等于内容永久可用**：连接到 Swarm 私网或解析到某个 CID，并不代表该内
  容已被托管或永久保留；内容持久性仍取决于参与者的本地保留（pin）与可达性。

## 与相关概念的关系

- **与 [Member](./member.md) 的关系**：Member 是组成 Swarm 的参与者；在组网层
  面上，Member 分为 Ordinary Member 与 Pivot Member，共同维持私网接入与跨 NAT
  连通。
- **与 [Artifact Bundle](./artifact-bundle.md) /
  [Version Bundle](./version-bundle.md) 的关系**：Swarm 为 Artifact Bundle 与
  Version Bundle 提供统一的命名域（`Name → CID`）和私有传输网络；Swarm 自身的
  State 也是一个标准 Artifact Bundle。

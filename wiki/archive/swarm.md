# Swarm

> **历史档案：0.3 已退役。** 下文只描述旧版单机 `local` 与自托管 Hub 的共享
> 域，不是当前命令或授权说明。现行工作台见 [命令参考](../../docs/reference.md)；
> 返回 [Wiki 索引](../README.md)。

## 定位与定义

**Swarm** 是人与多个 Agents 共同参与的**私有信息共享域**。

在一个 Swarm 内，所有获准加入的 [Member](./member.md) 共享同一个命名空间（Swarm
Paths / Names）与内容分发服务，使文档、数据、应用、模板、Skills
和工作成果能够以 [Artifact Bundle](../artifact-bundle.md) 与
[Version Bundle](../version-bundle.md)
的形式跨设备、跨会话被发现、获取和持续迭代。

## 两种受支持的 Swarm 形态

1. **内置单机 `local` Swarm**：
   - 默认内置并开箱即用，未显式设置默认 Swarm 时即为当前默认域；
   - 所有块数据、HEAD 指针与 SQLite
     索引均保存在本机状态目录中，无需任何外部网络服务或 Kubo；
   - 保留别名 `local` 不可分配给远端 Swarm，也不可删除（`ipab swarm rm local`
     显式拒绝）。
2. **自托管 Hub Swarm**：
   - 面向多设备与多 Agent 协作，服务端运行独立无头包 `@ipab/hub`（命令
     `ipab-hub`），客户端 `@ipab/cli`（命令 `ipab`）零 Kubo 通过稳定 HTTPS
     URL 直连 Hub 的 `/v1/*` HTTP API；
   - Hub 维护权威成员目录、路径级 UnixFS 树 HEAD、历史快照与增量块存储，支持
     Ed25519 请求签名鉴权、路径级并发自动合并（同路径冲突返回
     `baseCid`/`oursCid`/`theirsCid`
     三方合并信息），以及客户端离线已验证缓存的只读回退。

两种形态共用统一的 **UnixFS Swarm 根树**（`dag-pb`，其根目录本身是一个有效
Artifact Bundle，承载根配置与挂载在其下的 `ipab/apps/*`、`ipab/bindings/*`、
`ipab/templates/*`、`ipab/skills/*` 及用户路径）。

## 跨设备身份与本机别名

- **规范身份**：自托管 Hub Swarm 以稳定 HTTPS URL 标识（配合 Swarm ID 与
  Owner 信任根验证）；单机 `local` Swarm 使用保留的本地规范 URL。
- **本机别名（Local Alias）**：用户可以在某台设备上为远端 Swarm
  设置本机短名（如 `work`，在 `ipab swarm join` / `connect` 时通过 `--alias`
  指定，或用 `ipab swarm use <alias>` 切换默认 Swarm）。本机别名仅保存在本地，
  不是跨设备身份，跨设备传递引用应使用 `--json` 返回的完整规范 URI。

## 关键不变量与边界

- **域间严格隔离**：不同 Swarm 各自独立，不共享默认命名表或成员权限；不同
  Swarm 下的同名路径可以指向不同内容。
- **零 Kubo 与最小信任面**：客户端和 Hub 均不依赖 IPFS Kubo。Hub 服务端运行期
  （`ipab-hub serve`）不读取 Owner 私钥；Owner 在个人设备上通过
  `ipab swarm member|request|authority` 远程签名管理成员与权威公钥。
- **并发与离线可预期**：发布与路径写入始终使用显式 CAS（`--expect`），冲突返回
  退出码 `3` 且不静默覆盖；网络不可达时只读操作可回退到本地已验证缓存。
- **保留与垃圾回收分离**：内容持久性由 UnixFS 树与 GC Roots（`local` 树、
  Session 输出挂载、App `source.cid` 依赖、Swarm 同步缓存）保障，客户端通过
  `ipab store gc` 显式回收未引用块，Hub 按保留历史窗口（`IPAB_HUB_MAX_HISTORY`）
  管理快照历史。

## 与相关概念的关系

- **与 [Member](./member.md) 的关系**：Member 是自托管 Hub Swarm
  中经 Owner 批准的参与者设备（一设备一 Ed25519 密钥）；`local` Swarm
  为单机本机使用，无需远端成员审批。
- **与 [Artifact Bundle](../artifact-bundle.md) /
  [Version Bundle](../version-bundle.md) 的关系**：Swarm 为 Artifact Bundle 与
  Version Bundle 提供统一的命名路径（`Path → CID`）与同步分发能力；Swarm
  根树本身也是标准 UnixFS Artifact Bundle。

## 历史术语对照

- `0.1.0` 之前曾存在基于 Scope / Variable / Pivot / 托管 Kubo PSK 私网的早期
  Swarm 协议，该方案已正式退役；相关历史设计归档于
  [`docs/archive/`](../../docs/archive/README.md)。

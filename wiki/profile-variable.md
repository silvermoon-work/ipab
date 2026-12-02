# Profile Variable

## 定位与定义

**Profile Variable** 用于在 [Swarm](./swarm.md) 控制层存放单名
[Member](./member.md) 的**公开资料**、**候选网络地址快照**以及 **Pivot 组网角
色声明**。对包含 Owner 在内的 `N` 个成员，一个正常 Swarm 共有 `N` 个存活的
Profile Variable，每条记录直接由
[Config Variable](./config-variable.md) 的 `members[].profileId` 字段指向。

## 存储内容

Profile Variable 存储单名成员的公开资料与组网声明：

```json
{
  "name": "Alice",
  "description": "Workstation",
  "pivot": true,
  "addresses": ["/ip4/203.0.113.10/tcp/4001/p2p/12D3KooW..."],
  "updatedAt": "2026-12-01T05:00:00.000Z"
}
```

字段说明：

- `name`（必填）：成员的展示名称（可变标签，不作为身份认证依据，不同成员可重
  名）。
- `description`（可选）：成员补充说明（旧版省略时读取为空字符串）。
- `pivot`（可选布尔值）：节点本地就绪状态声明。在 Config v3 中，成员是否具有
  Pivot 权限以 [Config Variable](./config-variable.md) 中 Owner 锚定的
  `role === "pivot"` 为权威依据（`ordinary` 成员无法通过修改自身 Profile 自声明
  成为 Pivot；`pivot` 成员可将 `pivot` 设为 `false` 临时暂停地址广播）。旧版
  Config v1/v2 中省略 `pivot` 的 Profile 一律视为普通成员。
- `addresses`（数组，上限 16 条）：候选 IPv4 TCP multiaddr 列表（格式
  `/ip4/<ip>/tcp/<port>/p2p/<peerId>`）。每条地址末尾的 PeerID 必须与该成员在
  [Config Variable](./config-variable.md) 中 `publicKey` 确定性推导出的
  `peerId` 一致。
  - Pivot Member 会合并“手动配置地址（`swarm profile --address`）+ 本机网卡快
    照”并写回。
  - Ordinary Member 不自动登记本机网卡 IP，也不写入中继 reservation 地址。
- `updatedAt`：该 Profile 内容的更新时间（RFC 3339 / ISO 8601）。

## 鉴权与写入规则

| 操作                                        | 鉴权要求                                                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 读取（`GET /v1/<scopeId>/<profileId>`）     | **公开可读**（无需认证）                                                                                        |
| 分配（`POST /v1/<scopeId>`）                | **仅 Owner** 直接签名（审批成员或创建 Swarm 时）                                                                |
| CAS 更新（`PUT /v1/<scopeId>/<profileId>`） | **该 Profile 对应的 Member 本人**（持精确 `profileId` 证书 + 自身 Ed25519 subject 签名），或 **Owner** 直接签名 |
| 冻结 / 删除（`POST .../freeze` / `DELETE`） | **仅 Owner** 直接签名（移除成员时清理）                                                                         |

具体校验机制：

- **单成员隔离写入**：每名成员的 Owner 证书仅授权写入当前 `headId` 与**自己的那
  一个 `profileId`**，无法修改其他成员的 Profile Variable。
- **按变化写回，禁止心跳**：仅当 `name`、`description`、`pivot` 或合并后的
  `addresses` 与远端当前值真正发生变化时才执行 `If-Match` CAS 写回；不向控制层
  发送高频心跳。
- **成员移除自动清理**：移除成员时，Owner 会冻结并删除该成员的 Profile
  Variable，并从 Config 中移除该成员。

## 关键不变量与边界

- **公开元数据，严禁存秘密**：Profile Variable 公开可读，严禁写入 PSK、私钥或
  任何鉴权凭据。
- **声明不等于在线或可达**：`pivot: true` 与 `addresses` 仅是该成员发布的候选快
  照，不证明当前在线或在所有外部网络均可入站；连通性由其他成员的协调守护进程通
  过实际拨号判断。
- **PeerID 强制绑定校验**：任何末尾 PeerID 与该成员已批准 `peerId` 不符的地址
  都会被读取方拒绝，防止成员冒充或指向他人节点。

## 与相关概念的关系

- **与 [Member](./member.md) 的关系**：Profile Variable 中的 `pivot` 字段是区分
  Ordinary Member 与 Pivot Member 的控制层依据。
- **与 [Config Variable](./config-variable.md) 的关系**：直接由 Config v3 的
  `members[].profileId` 索引，并受由 `members[].publicKey` 推导出的 `peerId`
  绑定约束，读取 Profile 时无需读取任何
  [Approval Variable](./approval-variable.md)。
- **与 [Swarm](./swarm.md) 的关系**：其他成员的协调守护进程读取已批准成员的
  Profile Variable 来发现健康的 Pivot 候选并同步本机 Kubo 的 `Bootstrap` /
  `StaticRelays`。

# Member（Ordinary Member & Pivot Member）

## 定位与定义

**Member** 是 [Swarm](./swarm.md) 中经过显式批准、拥有独立身份与节点归属的参与
者（人或设备上的 Agent 节点）。

每个已批准的 Member 在 Swarm 控制层中采用**账号 Ed25519 一钥三用**：

- 单一账号 Ed25519 密钥同时承担：① 控制层签名与 Request 签名、② 托管 Kubo 节点
  身份（`PeerID` 由 `publicKey` 确定性推导）、③ 经双有理映射转换为 X25519 用于
  解封 [Approval Variable](./approval-variable.md)
- 在 [Config Variable](./config-variable.md) 中直接拍平登记 `publicKey`、
  `role`（`"ordinary" | "pivot"`，由 Owner 权威锚定）、`profileId` 与
  `approvalId`（Owner 为 `approvalId: null`）
- 各自的 [**Profile Variable**](./profile-variable.md)（公开资料、候选地址与
  `pivot` 声明），以及非 Owner 成员专属的
  [**Approval Variable**](./approval-variable.md)（2 字段 `{ v: 2, ciphertext }`
  双 ECDH 认证加密信封，按 `role` 分别授予 `[profileId]` 或
  `[headId, profileId]`
  写证书与 Swarm PSK）

## 两个正交维度：权限角色 vs. 组网角色

理解 Member 时，需要将**权限维度**与**组网维度**分开：

1. **权限维度（谁能管理 Swarm）**
   - **Owner**：Swarm 的不可变信任根，直接签名审批新成员、移除成员与执行
     HEAD / PSK / epoch 轮换。
   - **授权成员**：持有 Owner 签发的精确 ID 非过期证书，获准更新 Swarm HEAD 与
     自身的 Profile Variable。
2. **组网维度（节点如何参与私网连通）**
   - **Ordinary Member（普通成员）**
   - **Pivot Member（支点成员）**

**权限与组网完全正交**：是否成为 Pivot 由每个已批准成员按本机配置自主声明，不
需要 Owner 中心化指派；Owner 可以是普通成员，非 Owner 成员也可以作为 Pivot。

## Ordinary Member（普通成员）

**Ordinary Member** 是 Swarm 中的默认组网角色（本机 `swarm.pivot = false`）。

- **最小暴露与零中继负担**：不自动将本机网卡 IP 登记到 Profile Variable，也不
  向控制层写入中继 reservation 地址，不对外承担 Bootstrap 或 Relay 服务。
- **按需接入私网**：数据层以 `dhtclient` 模式运行，仅将少量健康的 Pivot Member
  写入本机 Kubo 的 `Bootstrap` 与 `StaticRelays`，按需通过私网路由发现并连接内
  容提供者，不与所有成员维持全员常驻连接。
- **兼容规则**：旧版 Profile 中省略 `pivot` 字段的成员一律视为 Ordinary Member，
  即使其 Profile 曾保留历史 `addresses`，也绝不会被隐式当作 Pivot 候选。

## Pivot Member（支点成员）

**Pivot Member** 是通过本机配置（`swarm.pivot = true`）在自身 Profile Variable
中显式声明 `pivot: true` 的已批准成员，充当 Swarm 私网的**引导与中继支点**。

- **双职责支点**：向 Swarm 内其他成员同时提供私网 **Bootstrap（入网引导）** 与
  **Hop Relay（跨 NAT 中继）** 能力，并在数据层以 `dhtserver` 模式参与私网路由。
- **发布候选地址快照**：收集本机可用 IPv4 TCP multiaddr（可与用户通过
  `swarm profile --address` 设置的手动地址合并，最多 16 条，且每条均绑定该成员
  已批准的 `peerId`），写入自己的 Profile Variable。仅在 `pivot` 标志或地址快
  照实际变化时写回，不做远端心跳。
- **随时可撤回**：关闭 `swarm.pivot` 后撤回声明，不再作为其他成员的 Bootstrap /
  Relay 候选。
- **调用方自主探活与本机降级**：其他成员的协调守护进程会按 `peerId` 对已批准的
  Pivot 候选执行有界拨号探活；连续失败达到阈值后，仅在**本机**将其移出活跃
  `Bootstrap` / `StaticRelays` 并进入退避冷却，**不会修改远端其他成员的
  Profile**。

### 公开声明与本机状态的区分

在成员检查与连接诊断中，必须严格区分 **Pivot 的公开声明** 与 **本机观测状态**：

- **`pivot: true`（公开声明）**：仅表示该成员在 Profile 中声明愿意充当 Pivot，
  **不等于**该节点当前在线、可达或已被本机选中。
- **本机状态（`localStatus`）**：由本机守护进程基于最新观测给出（仅适用于声明
  了 `pivot: true` 的成员，Ordinary Member 恒为 `null`）：
  - `self`：当前账号自己声明的 Pivot。
  - `selected`：已被成功写入本机活跃 `Bootstrap` / `StaticRelays`（不直接等同
    于当前拨号已连通）。
  - `cooldown`：连续探活失败，正处于本机指数退避冷却期。
  - `candidate`：已知 Pivot，但当前未入选也未冷却（例如暂无可用地址）。
  - `unknown`：缺少、过期或绑定不匹配的本机观测，无法证明当前应用状态。

## 关键不变量与边界

- **成员不等于常驻连接**：成员名册只定义谁被授权加入 Swarm，不意味着任意两个成
  员之间维持常驻直连，也不存在“全员在线榜”。
- **发布候选快照，不承诺全网可达**：Pivot 无法替调用方证明自己的地址在所有外部
  网络环境下都可入站；实际连通性由调用方拨号验证。
- **Pivot 不等于内容存储**：提供引导与中继服务的 Pivot Member 不默认 pin 或托
  管其他成员发布的 Artifact Bundle；内容是否可用仍取决于实际持有者的保留状态。
- **严格身份绑定**：成员地址必须与已批准的 `peerId` 匹配；成员被移除或 Swarm
  发生 `epoch` 轮换后，其 Pivot 候选资格立即失效，不会被陈旧缓存复活。

## 与相关概念的关系

- **与 [Swarm](./swarm.md) 的关系**：Swarm 定义了共享域的信任根、命名空间与私
  网隔离边界；Member 是 Swarm 的具体参与者，通过 Ordinary Member 与 Pivot
  Member 的分工实现跨 NAT 私有组网。

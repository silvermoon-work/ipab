# Membership Request（加入申请）

## 定位与定义

**Membership Request（简称 Request，当前为 Request v2）** 是未加入成员向
[Swarm](./swarm.md) 的 Owner 提交的自包含、离线签名加入申请（JSON，最大 16
KiB）。

IPAB 不使用中心化邀请码、密码或交互式“Join”流程：申请方通过 `ipab swarm request`
在本地生成并签名 Request，经由独立可信渠道（如聊天工具、邮件或面交）发送给
Owner；Owner 验证申请方身份与 `configUrl` 后执行 `ipab swarm approve`，即在控制
层为其签发 [Approval Variable](./approval-variable.md) 与
[Profile Variable](./profile-variable.md)。

## 存储内容（Request v2）

依托**账号 Ed25519 一钥三用**（同时用于账号签名、托管 Kubo 节点 `PeerID` 推导
以及经双有理映射转换为 X25519 用于 Approval 加密），Request v2 包含 **7 个字段**
（含显式申请角色 `role`）：

```json
{
  "v": 2,
  "requestedAt": "2026-12-02T08:00:00.000Z",
  "configUrl": "https://<service>/v1/<scopeId>/<configId>",
  "owner": "<Owner Ed25519 publicKey>",
  "member": "<Applicant Ed25519 publicKey>",
  "role": "ordinary",
  "signature": "<Applicant account Ed25519 signature>"
}
```

字段说明：

- `v`：Request 格式版本，固定为 `2`。
- `requestedAt`：申请生成时间（RFC 3339 / ISO 8601）；审批历史仅作提示，不构
  成自动过期或吊销边界。
- `configUrl`：目标 Swarm 的规范 [Config Variable](./config-variable.md)
  URL（从中可解析 `service`、`scopeId` 与 `configId`）。
- `owner`：申请方在生成 Request 时从目标 Config 钉住（pinned）的 Owner Ed25519
  公钥。
- `member`：申请方的账号 Ed25519 公钥。Owner 与其他成员可直接由此确定性推导出
  其 Kubo `PeerID` 与 X25519 加密公钥。
- `role`：申请加入的成员角色，取值为 `"ordinary"`（默认）或 `"pivot"`（通过
  `ipab swarm request --pivot` 申请）；Owner 在 `swarm approve` 时会清晰看到该角
  色并按角色签发对应权限的证书（`ordinary` 仅 `[profileId]`，`pivot` 为
  `[headId, profileId]`）。
- `signature`：申请方使用账号 Ed25519 私钥对
  `["IPAB-REQUEST/2", body]`（不含 `signature` 的 JSON 序列化，包含 `role`）生成
  的签名，证明申请方持有该账号私钥并意图以该角色加入精确的 `configUrl` 与
  `owner`。

## 生命周期与行为边界

- **生成阶段零副作用**：`swarm request` 仅读取目标 Swarm 的公开 Config 以钉住
  `owner`，签名并持久化本机 Request，**不初始化托管 Kubo repo**、**不修改本机
  Swarm 注册表或别名**、**不生成独立的 X25519 密钥**。
- **可重复导出**：对同一 Swarm 重复执行 `swarm request` 或 `swarm export` 会原
  样导出已保存的同一份 Request，不会产生新身份或新 PeerID。
- **不内嵌展示名**：成员展示名（`name`）与描述（`description`）由
  [Profile Variable](./profile-variable.md) 维护；Owner 审批时为其创建默认空
  名称（`""`）的 Profile，成员首次激活或运行 `ipab profile` 时自动同步个人资料。
- **审批后无须单独 Join**：Owner 审批发布后，成员在下次正常使用 Swarm 时自动读
  取 [Config Variable](./config-variable.md) 并用自身账号 Ed25519 私钥解封
  [Approval Variable](./approval-variable.md) 即可入网。

## 历史术语对照

- **Request v1（历史格式）**：旧版 Request 包含 13 个字段（额外携带 `id`、
  `scopeId`、`name`、`encryptionKey`、`peerId`、`peerPublicKey` 与
  `peerSignature`），并在申请阶段提前初始化独立随机密钥的 Kubo repo。方案 A
  采用账号 Ed25519 一钥三用后，上述 7 个字段全部消除；审批端不再接受旧版
  Request v1，需申请方使用新版 `swarm request` 重新生成 Request v2。

# Request（加入申请）

## 定位与定义

**Request** 是待加入 [Swarm](./swarm.md) 的设备/账号离线生成的**自包含签名申请
文件**（例如 `request.json`）。

申请方在尚未接入 Swarm 私网、也没有私网 PSK 的情况下，只需知道目标 Swarm 的
`configUrl`，即可生成一份经账号私钥与本机 Kubo 节点私钥**双重签名**的
Request，经由带外可信渠道（如 IM、面对面等）发送给 Owner 进行身份核实与审批。

生成 Request **不会**自动发送给 Owner，也**不会**授予任何成员资格。

## 数据结构

Request 为纯 JSON 文件（体积上限 16 KiB），当前协议（`v: 1`）包含以下 13 个必
填字段，不允许未知字段：

```json
{
  "v": 1,
  "id": "<Request ID>",
  "requestedAt": "2026-12-02T08:00:00.000Z",
  "configUrl": "https://<service>/v1/<scopeId>/<configId>",
  "scopeId": "0123456789abcdef",
  "owner": "<Owner Ed25519 publicKey>",
  "name": "Wei",
  "member": "<Applicant Ed25519 publicKey>",
  "encryptionKey": "<Applicant X25519 publicKey (SPKI DER base64url)>",
  "peerId": "<Applicant Kubo PeerID>",
  "peerPublicKey": "<Applicant Kubo Ed25519 publicKey>",
  "peerSignature": "<Kubo node Ed25519 signature>",
  "signature": "<Applicant account Ed25519 signature>"
}
```

字段说明：

| 字段            | 含义                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------- |
| `v`             | 协议版本，固定为 `1`                                                                      |
| `id`            | 申请唯一标识（`requestId`），用于申请方本机核对审批包归属，不可用于反查远端记录           |
| `requestedAt`   | 申请生成时间（RFC 3339 / ISO 8601）；Request 本身无过期时间                               |
| `configUrl`     | 目标 Swarm 的规范 Config Variable URL                                                     |
| `scopeId`       | 目标 Swarm 的 Scope ID（校验时须与 `configUrl` 中的 `scopeId` 一致）                      |
| `owner`         | 目标 Swarm 的 Owner Ed25519 公钥（绑定申请方认可的 Owner 信任根）                         |
| `name`          | 申请人的展示名称（上限 256 字符）                                                         |
| `member`        | 申请人的账号 Ed25519 签名公钥                                                             |
| `encryptionKey` | 申请人为此 Swarm 独立生成的 X25519 加密公钥（用于接收加密后的 [Approval](./approval.md)） |
| `peerId`        | 申请人本机托管 Kubo 节点的 PeerID（校验时须与 `peerPublicKey` 推导结果一致）              |
| `peerPublicKey` | 申请人本机托管 Kubo 节点的 Ed25519 公钥                                                   |
| `peerSignature` | Kubo 节点私钥对申请主体的持有性签名（证明申请人实际控制该 `peerId`）                      |
| `signature`     | 申请人账号私钥对 `["IPAB-REQUEST-MEMBER/1", body, peerSignature]` 的签名                  |

## 签名与验证规则

Request 采用**双持有性证明（Dual Possession Proof）**：

1. **节点持有性签名（`peerSignature`）**：使用本机 Kubo 节点的 Ed25519 私钥签
   名申请主体，证明申请人确实拥有 `peerId` 对应的节点私钥。
2. **账号持有性签名（`signature`）**：使用申请人的账号 Ed25519 私钥签名申请主
   体与 `peerSignature`，将账号身份、节点身份、加密公钥与目标 Swarm 绑定在一起。

Owner 在审批时（`swarm approve`）会离线校验：

- 文件大小 ≤ 16 KiB、字段集合严格匹配、`v === 1`；
- `scopeId` 与 `configUrl` 一致；
- `peerId` 与 `peerPublicKey` 推导结果一致；
- `peerSignature` 与 `signature` 两层 Ed25519 签名全部通过；
- 由 Owner 通过独立带外渠道人工确认申请人真实身份。

## 关键不变量与边界

- **本地持久化与幂等重导出**：生成后的 Request、X25519 加密密钥对与 Kubo
  PeerID 绑定会保存在申请方本机；重复导出不会轮换密钥、节点或 `requestId`。
- **无过期时间**：Request 仅记录申请时间 `requestedAt`，不设自动过期。
- **不绑定本机别名**：Request 内只记录规范 `configUrl`，不记录申请方的本机
  Swarm alias。

## 与相关概念的关系

- **与 [Approval](./approval.md) 的关系**：Request 是申请方交给 Owner 的输入；
  Owner 核实通过后，使用 Request 中的 `member`、`encryptionKey`、`peerId` 与
  `id` 签发加密的 Approval。
- **与 [Member](./member.md) / [Member Variable](./member-variable.md) 的关
  系**：审批通过后，Request 中的身份绑定写入控制层，申请方成为正式 Member。

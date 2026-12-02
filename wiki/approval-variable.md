# Approval Variable

## 定位与定义

**Approval Variable** 用于在 [Swarm](./swarm.md) 控制层存放单名非 Owner
[Member](./member.md) 的**加密授权信封（`Envelope`）**。对包含 Owner 在内的
`N` 个成员，一个正常 Swarm 共有 **`N - 1`** 个存活的 Approval Variable，并由
[Config Variable](./config-variable.md) 的 `members[].approvalId` 索引（Owner
自身不需要授权包，在 Config 中 `approvalId` 为 `null`，不分配空 Variable）。

之所以将每名非 Owner 成员的授权信封拆分为独立 Variable（而非内联在 Config 中），
是为了在 64 KiB 单 Variable 体积上限内支持最多 256 名成员，同时让公开资料读取
（`swarm members`、`swarm status`、daemon 发现 Pivot 与 `doctor`）完全无需读取
任何成员的加密授权信封——仅需 `Config → Profiles` 一步到位。

## 存储内容

每条 Approval Variable 直接存储单名非 Owner 成员的纯加密授权信封（`Envelope`，约
1.4 KiB），外层不再重复存放 `publicKey`、`peerId`、`profileId`、
`encryptionKey`、`requestId` 等字段：

```json
{
  "binding": {
    "configUrl": "https://<service>/v1/<scopeId>/<configId>",
    "scopeId": "0123456789abcdef",
    "owner": "<Owner Ed25519 publicKey>",
    "member": "<Member Ed25519 publicKey>",
    "requestId": "<Signed Request ID>",
    "peerId": "<Approved Kubo PeerID>",
    "profileId": "a1b2c3d4e5f60718",
    "headId": "fedcba9876543210",
    "epoch": 1,
    "encryptionKey": "<Member X25519 encryptionKey>"
  },
  "ephemeral": "<Ephemeral X25519 publicKey>",
  "salt": "<32-byte base64url salt>",
  "iv": "<12-byte base64url IV>",
  "ciphertext": "<AES-256-GCM ciphertext>",
  "tag": "<16-byte base64url auth tag>",
  "signature": "<Owner Ed25519 signature over IPAB-APPROVAL/1>"
}
```

核心结构说明：

- **`binding`（受 Owner 签名与 AEAD AAD 双重保护的精确上下文绑定）**：
  - 同时绑定精确 `configUrl`、`scopeId`、`owner`、`member`、`requestId`、
    `peerId`、`profileId`、`headId`、`epoch` 与 `encryptionKey`，防止跨 Swarm、
    跨成员或跨代际重放。
  - 在 `epoch` 轮换（移除其他成员）时，Owner 会读取剩余成员的当前 Approval
    Variable，先验证 Owner 自身签名与精确绑定，再从中安全提取
    `binding.encryptionKey` 与 `binding.requestId` 用于新一代 `sealApproval`。
- **加密方案**：临时 X25519 密钥 + HKDF-SHA-256（随机 32 字节 `salt`）+
  AES-256-GCM（随机 12 字节 `iv`）。
- **密文明文内容**：仅包含两项——该成员的 **Owner 证书**（授权写当前 `headId`
  与自身 `profileId`）以及当前 `epoch` 的 **Swarm PSK**。

## 鉴权与写入规则

| 操作                                        | 鉴权要求                                           |
| ------------------------------------------- | -------------------------------------------------- |
| 读取（`GET /v1/<scopeId>/<approvalId>`）    | **公开可读**（无需认证；密文仅目标成员私钥可解封） |
| 创建 / 更新（`POST` / `PUT`）               | **仅 Owner** 直接签名                              |
| 冻结 / 删除（`POST .../freeze` / `DELETE`） | **仅 Owner** 直接签名                              |

具体校验与访问模式：

- **成员无权写任何 Approval Variable**：Owner 签发给成员的证书只包含当前
  `headId` 与该成员自己的 `profileId`，**绝不包含 `approvalId`**。
- **最小读取边界**：
  - **成员本人**：仅在首次加入、`epoch` / `headId` / `profileId` / `approvalId`
    变化时读取自己的 `approvalId` 并解封，之后常驻刷新与日常同步不再重复读取；
    普通成员与 daemon **永远不读取**其他成员的 Approval Variable。
  - **Owner**：仅在审批、移除成员及 `epoch` 轮换重加密时创建、读取或清理
    Approval Variable；Owner 自身无 Approval Variable（`approvalId: null`）。
- **生命周期管理**：
  - 审批新成员时，Owner 分配新的 Profile Variable 与 Approval Variable，随后 CAS
    更新 Config v3（若为重复审批或从 Config v2 升级，则在发布新 Config 后冻结并
    删除被替换的旧 Variable）。
  - 移除成员或执行 `epoch` 轮换时，Owner 为剩余非 Owner 成员分配新一代 Approval
    Variable 并发布新 Config v3，待新配置与新私网确认后再冻结并删除被移除或被
    替换的旧 Approval Variable。

## 关键不变量与边界

- **公开可读但机密受保护**：敏感的 PSK 与写证书仅以针对目标成员 `encryptionKey`
  加密的密文形式存在，服务端和其他成员均无法解密。
- **公开成员目录与授权包彻底解耦**：`publicKey`、`peerId` 与 `profileId` 已直接
  拍平在 [Config Variable](./config-variable.md) 中，Approval Variable 只负责承
  载受签名保护的加密授权信封本身。
- **不可原地恢复丢失私钥**：若成员丢失账号私钥或本机 Request 密钥，无法通过修
  改旧记录找回，必须在 Owner 确认身份后重新发起加入申请。

## 与相关概念的关系

- **与 [Config Variable](./config-variable.md) 的关系**：由 Config v3 的
  `members[].approvalId` 索引；Owner 对应条目的 `approvalId` 恒为 `null`。
- **与 [Profile Variable](./profile-variable.md) 的关系**：成员资料与地址发现
  直接走 `Config → Profiles`，不经过 Approval Variable；Approval 内的 Owner 证
  书赋予该成员写入自身 `profileId` 的权限。
- **与 [HEAD Variable](./head-variable.md) 的关系**：加密授权包内嵌的 Owner 证
  书赋予成员写入当前活跃 `headId` 的权限。

## 历史术语对照

- **Member Variable（Config v2 历史概念）**：Config v2 时代曾为包含 Owner 在内的
  每名成员分配一条
  `memberId`（`{ publicKey, encryptionKey, peerId, profileId, requestId, approval }`），导致读取其他成员 Profile 前必须先读
  `N` 次 Member Variable，且存活 Variable 为 `2N + 2`。Config
  v3 将公开字段拍平进 Config，并
  将每名非 Owner 成员的独立 Variable 精简为纯 **Approval Variable**，存活
  Variable 降为 `2N + 1`。客户端仍对已有 Config v2（及 v1）保持只读兼容，并在
  Owner 审批或移除成员时自动迁移至 Config v3 + Approval Variable。

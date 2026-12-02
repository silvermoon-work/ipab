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

## 存储内容（Approval v2）

每条 Approval Variable 仅包含 **2 个字段**（`v` 与 `ciphertext`，约 0.5
KiB），采用
**双 ECDH 发送方认证加密 + 二进制打包**，彻底省略外层 `binding`、`signature`、
`salt`、`ephemeral`、`iv` 与 `tag` 字段：

```json
{
  "v": 2,
  "ciphertext": "<base64url(ephemeral_32B || iv_12B || tag_16B || aes_gcm_ciphertext)>"
}
```

密码学规范与隐式绑定说明：

- **双 ECDH 密钥材料（前向安全 + Zero-Trust Owner 来源认证）**：
  - 借助 Ed25519 ↔ X25519 双有理映射（`@noble/curves/ed25519.js` 的
    `ed25519.utils.toMontgomery` / `ed25519.utils.toMontgomerySecret`），将
    Owner 与 Member 的账号 Ed25519 密钥转换为 X25519；成员本机不再需要额外保存
    每 Swarm 独立的 X25519 私钥。
  - 每次签发生成一对全新的临时 X25519 密钥对（`ephemeral`，32 字节原始公钥）。
  - 加密侧计算
    `IKM = ECDH(ephemeral_priv, member_x25519_pub) || ECDH(owner_x25519_priv, member_x25519_pub)`；
    解密侧等价计算
    `IKM = ECDH(member_x25519_priv, ephemeral_pub) || ECDH(member_x25519_priv, owner_x25519_pub)`。
  - 非 Owner 攻击者无法持有 `owner_x25519_priv`，因此无法伪造能通过 AEAD 认证的
    密文，省去外层 `signature` 与独立 `salt`。
- **隐式上下文绑定（Implicit Binding）**：
  - 加解密双方基于已验证的 [Config Variable](./config-variable.md) 独立构造隐
    式绑定上下文：
    ```json
    ["IPAB-APPROVAL/2", configUrl, owner, member, role, profileId, headId, epoch]
    ```
  - `key = HKDF-SHA-256(ikm, salt = ephemeral_pub_32B, info = Buffer.from(context), length = 32)`。
  - `AES-256-GCM(key, iv_12B, plaintext = JSON.stringify({ certificate, swarmKey }), aad = Buffer.from(context))`。
  - 任何跨 Swarm、跨 `role`、跨 `profileId`、跨 `headId`、跨 `epoch`
    的重放或篡改
    均会被 AEAD 认证直接拒绝。
- **二进制打包**：`Buffer.concat([ephemeral_pub_32B, iv_12B, auth_tag_16B, encrypted_bytes])`
  经 `base64url` 编码写入 `ciphertext`。
- **密文明文内容（按 `role` 严格签发）**：
  - `swarmKey`：当前 `epoch` 的 Swarm PSK。
  - `certificate`：Owner 签发的精确 ID 写证书，严格按成员 `role` 收敛权限：
    - `role: "pivot"`：`write: [headId, profileId]`（可直接写 HEAD 并签发
      `ScopeWriteReceipt`）。
    - `role: "ordinary"`：**仅 `write: [profileId]`（不含 `headId`）**，服务端密
      码学禁止直写 HEAD。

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
  - **Owner**：仅在审批、移除成员及 `epoch` 轮换时创建或清理 Approval
    Variable；由于 `peerId` 与 X25519 加密公钥均可直接从 Config 中的
    `publicKey` 推导，Owner 在 `epoch` 轮换重加密时甚至**无需读取**任何旧的
    Approval Variable；Owner 自身无 Approval Variable（`approvalId: null`）。
- **生命周期管理**：
  - 审批新成员时，Owner 分配新的 Profile Variable 与 Approval Variable，随后 CAS
    更新 Config v3（若为重复审批或从 Config v2 升级，则在发布新 Config 后冻结并
    删除被替换的旧 Variable）。
  - 移除成员或执行 `epoch` 轮换时，Owner 为剩余非 Owner 成员分配新一代 Approval
    Variable 并发布新 Config v3，待新配置与新私网确认后再冻结并删除被移除或被
    替换的旧 Approval Variable。

## 关键不变量与边界

- **公开可读但机密受保护**：敏感的 PSK 与写证书仅以针对目标成员账号 Ed25519 公
  钥映射得到的 X25519 公钥加密的密文形式存在，服务端和其他成员均无法解密。
- **公开成员目录与授权包彻底解耦**：`publicKey`、`profileId` 与 `approvalId` 已
  直接拍平在 [Config Variable](./config-variable.md) 中（`peerId` 由
  `publicKey` 确定性推导），Approval Variable 只负责承载 7 字段加密授权信封本
  身。
- **不可原地恢复丢失私钥**：若成员丢失账号 Ed25519 私钥，无法通过修改旧记录找
  回，必须在 Owner 确认新身份后重新发起 [Membership Request](./request.md)。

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

# Approval（审批授权包）

## 定位与定义

**Approval** 是 [Swarm](./swarm.md) Owner 在核实申请方的 [Request](./request.md)
后，为其签发的**定向加密授权信封（Envelope）**。

它存放在控制层的 [Member Variable](./member-variable.md) 中，公开可读但仅目标
成员本机持有的 X25519 私钥可以解封。成员在正常使用时自动发现并解封自己的
Approval，即可获取接入私网与写入控制层所需的全部秘密材料。

## 数据结构

Approval 由三部分构成：**明文上下文绑定（`binding`）**、**加密信封参数与密文**，
以及 **Owner 签名（`signature`）**：

```json
{
  "binding": {
    "configUrl": "https://<service>/v1/<scopeId>/<configId>",
    "scopeId": "0123456789abcdef",
    "owner": "<Owner Ed25519 publicKey>",
    "member": "<Member Ed25519 publicKey>",
    "requestId": "<Request ID>",
    "peerId": "<Approved Kubo PeerID>",
    "profileId": "a1b2c3d4e5f60718",
    "headId": "fedcba9876543210",
    "epoch": 1,
    "encryptionKey": "<Member X25519 publicKey>"
  },
  "ephemeral": "<Owner ephemeral X25519 publicKey>",
  "salt": "<32-byte random salt (base64url, 43 chars)>",
  "iv": "<12-byte random IV (base64url, 16 chars)>",
  "ciphertext": "<AES-256-GCM ciphertext (base64url, <= 8192 chars)>",
  "tag": "<16-byte GCM auth tag (base64url, 22 chars)>",
  "signature": "<Owner Ed25519 signature (base64url, 86 chars)>"
}
```

### 密文明文内容（`MembershipSecret`）

解封 `ciphertext` 后得到一个仅包含两个字段的 JSON 对象：

```json
{
  "certificate": {
    "body": {
      "v": 1,
      "service": "https://<service>",
      "scopeId": "0123456789abcdef",
      "subject": "<Member Ed25519 publicKey>",
      "write": ["<headId>", "<profileId>"]
    },
    "signature": "<Owner Ed25519 signature>"
  },
  "swarmKey": "<64-char lowercase hex PSK>"
}
```

- `certificate`：Owner 签发的精确 ID 非过期证书，仅授权该成员写入当前 `headId`
  与自身 `profileId`（写操作时还须成员自身 Ed25519 签名，证书不是无记名令
  牌）。
- `swarmKey`：当前 `epoch` 下该 Swarm 私有 IPFS 网络的 32 字节预共享密钥
  （PSK）。

## 加密与签名机制

1. **密钥派生（X25519 + HKDF-SHA-256）**：
   - Owner 为每次签发生成一对全新临时 X25519 密钥（`ephemeral`）与 32 字节随机
     `salt`。
   - 使用 `ECDH(ephemeral.privateKey, binding.encryptionKey)` 作为输入密钥材料，
     以 `salt` 和 `["IPAB-ENVELOPE/1", binding]` 作为 info，通过 HKDF-SHA-256 派
     生 32 字节对称密钥。
2. **认证加密（AES-256-GCM）**：
   - 使用 12 字节随机 `iv`，以 `JSON.stringify(binding)` 作为关联数据（AAD），对
     `MembershipSecret` JSON 加密，输出 `ciphertext` 与 16 字节 `tag`。
3. **外层签名（Ed25519）**：
   - Owner 使用自身账号私钥对
     `["IPAB-APPROVAL/1", binding, ephemeral, salt, iv, ciphertext, tag]` 签名，
     写入 `signature`。

## 解封与验证规则

成员解封 Approval 时执行严格比对：

1. 根据已验证的本地记录与远端 [Config Variable](./config-variable.md) 独立构造期
   望的 `expected` binding，要求与 `envelope.binding` **完全一致**，且
   `expected.encryptionKey` 等于本机保存的 X25519 公钥。
2. 使用 `expected.owner` 公钥验证外层 `signature`。
3. 使用本机 X25519 私钥与 `ephemeral`、`salt`、`expected` 重新派生对称密钥，验
   证 AAD 与 GCM `tag` 后解密得到 `{ certificate, swarmKey }`。
4. 进一步校验 `certificate` 的 Owner 签名、作用域、主体公钥及精确写权限（仅当前
   `headId` 与自身 `profileId`）。

## 关键不变量与边界

- **防跨上下文重放**：`binding` 同时锚定 `configUrl`、`scopeId`、`owner`、
  `member`、`requestId`、`peerId`、`profileId`、`headId`、`epoch` 与
  `encryptionKey`，任何一项变更都会导致签密校验失败。
- **成员移除与代际轮换**：移除其他成员时，Owner 递增 `epoch`、生成新的
  `swarmKey`
  与 `headId`，并为所有剩余成员重新签发新的 Approval。
- **Owner 自身无需 Approval**：Owner 直接持有私钥与 Swarm PSK，不需要为自己生
  成加密 Approval（当前记录中为 `null`）。

## 与相关概念的关系

- **与 [Request](./request.md) 的关系**：Approval 是 Owner 审核 Request 后的产
  出，加密目标是 Request 中声明的 `encryptionKey`。
- **与 [Member Variable](./member-variable.md) 的关系**：Approval 目前存放在控制
  层的 Member Variable 中，供成员自动发现。
- **与 [HEAD Variable](./head-variable.md) /
  [Profile Variable](./profile-variable.md) 的关系**：Approval 解封出的
  `certificate` 是成员写入当前 HEAD 与自身 Profile 的授权凭证。

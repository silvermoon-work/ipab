# Approval（审批授权包）

## 定位与定义

**Approval（当前为 Approval v2）** 是 [Swarm](./swarm.md) Owner 在核实申请方
的 [Request](./request.md) 后，为其签发的**定向双 ECDH 认证加密授权信封**。

它直接存放在控制层的 [Approval Variable](./approval-variable.md) 中，公开可
读但仅目标成员的账号 Ed25519 私钥可以解封（且非 Owner 无法伪造）。成员在正常
使用时自动发现并解封自己的 Approval，即可获取接入私网与写入控制层所需的全部
秘密材料。

## 数据结构（Approval v2）

Approval v2 精简为 **2 个字段**，采用双 ECDH 认证加密与二进制打包，省去外层
`binding`、`signature`、`salt`、`ephemeral`、`iv` 与 `tag`：

```json
{
  "v": 2,
  "ciphertext": "<base64url(ephemeral_32B || iv_12B || tag_16B || aes_gcm_ciphertext)>"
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
      "write": ["<profileId>"]
    },
    "sig": "<Owner Ed25519 signature>"
  },
  "swarmKey": "<64-char lowercase hex PSK>"
}
```

- `certificate`：Owner 签发的精确 ID 非过期证书，按成员 `role` 严格收敛权限：
  - `role: "pivot"`：`write: [headId, profileId]`（可直接写 HEAD 并签发
    `ScopeWriteReceipt`）。
  - `role: "ordinary"`：仅 `write: [profileId]`（不含 `headId`，更新 HEAD 须向
    Pivot 申请 `ScopeWriteReceipt`）。
- `swarmKey`：当前 `epoch` 下该 Swarm 私有 IPFS 网络的 32 字节预共享密钥
  （PSK）。

## 加密与认证机制（双 ECDH + 隐式 AAD）

1. **双 ECDH 密钥派生（X25519 + HKDF-SHA-256）**：
   - 通过 `@noble/curves/ed25519.js` 将 Owner 与 Member 的账号 Ed25519 密钥转
     换为 X25519。
   - Owner 每次签发生成一对全新临时 X25519 密钥（`ephemeral`，32 字节公钥）。
   - `IKM = ECDH(ephemeral_priv, member_x25519_pub) || ECDH(owner_x25519_priv, member_x25519_pub)`
     （解密侧等价计算
     `ECDH(member_x25519_priv, ephemeral_pub) || ECDH(member_x25519_priv, owner_x25519_pub)`）。
   - 双方基于已验证的 [Config Variable](./config-variable.md) 独立构造隐式绑定
     `context = JSON.stringify(["IPAB-APPROVAL/2", configUrl, owner, member, role, profileId, headId, epoch])`。
   - `key = HKDF-SHA-256(ikm, salt = ephemeral_pub_32B, info = Buffer.from(context), length = 32)`。
2. **认证加密（AES-256-GCM）**：
   - 使用 12 字节随机 `iv`，以 `Buffer.from(context)` 作为关联数据（AAD），对
     `MembershipSecret` JSON 加密，打包
     `ephemeral_32B || iv_12B || tag_16B || ciphertext`
     并编码为 `base64url` 写入 `ciphertext`。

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

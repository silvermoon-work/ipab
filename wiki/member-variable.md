# Member Variable

## 定位与定义

**Member Variable** 用于在 [Swarm](./swarm.md) 控制层记录单名已批准
[Member](./member.md) 的**身份绑定**与**加密授权包**。对包含 Owner 在内的 `N`
个成员，一个正常 Swarm 共有 `N` 个存活的 Member Variable，并由
[Config Variable](./config-variable.md) 的 `members` 目录索引。

之所以将每名成员的记录拆分为独立 Variable（而非全部内联在 Config 中），是为了
在 64 KiB 单 Variable 体积上限内支持最多 256 名成员，同时让每名成员在加入私网
前即可通过公开 HTTPS 读取并自动发现自己的授权包。

## 存储内容

每条 Member Variable 存储单名成员的身份绑定与加密信封（约 1.6 KiB）：

```json
{
  "publicKey": "<Member Ed25519 publicKey>",
  "encryptionKey": "<Member X25519 encryptionKey>",
  "peerId": "<Approved Kubo PeerID>",
  "profileId": "a1b2c3d4e5f60718",
  "requestId": "<Signed Request ID>",
  "approval": {
    "...": "Owner 签名的 X25519 + HKDF-SHA-256 + AES-256-GCM 加密授权包"
  }
}
```

字段说明：

- `publicKey`：成员的账号 Ed25519 签名公钥。
- `encryptionKey`：成员在申请时生成的 X25519 加密公钥。
- `peerId`：该成员获批绑定的私网 Kubo 节点 PeerID（后续用于校验其
  [Profile Variable](./profile-variable.md) 地址归属）。
- `profileId`：该成员专属的 [Profile Variable](./profile-variable.md) 的 16 位
  十六进制 ID。
- `requestId`：该成员离线签名加入申请（Request）的唯一标识。
- `approval`：由 Owner 签发并加密的授权信封（对 Owner 自身记录可为 `null`）。
  - **加密方案**：临时 X25519 密钥 + HKDF-SHA-256（随机 32 字节 salt）+
    AES-256-GCM（随机 12 字节 IV）。
  - **严格上下文绑定**：AAD、HKDF info 与 Owner 签名同时绑定精确 `configUrl`、
    `scopeId`、`owner`、`member`、`encryptionKey`、`requestId`、`peerId`、
    `profileId`、`headId` 与 `epoch`，防止跨 Swarm、跨成员或跨代际重放。
  - **密文明文内容**：仅包含两项——该成员的 **Owner 证书**（授权写当前 `headId`
    与自身 `profileId`）以及当前 `epoch` 的 **Swarm PSK**。

## 鉴权与写入规则

| 操作                                        | 鉴权要求                                           |
| ------------------------------------------- | -------------------------------------------------- |
| 读取（`GET /v1/<scopeId>/<memberId>`）      | **公开可读**（无需认证；密文仅目标成员私钥可解封） |
| 创建 / 更新（`POST` / `PUT`）               | **仅 Owner** 直接签名                              |
| 冻结 / 删除（`POST .../freeze` / `DELETE`） | **仅 Owner** 直接签名                              |

具体校验机制：

- **成员无权写任何 Member Variable**：Owner 签发给成员的证书只包含当前 `headId`
  与该成员自己的 `profileId`，**绝不包含 `memberId`**。
- **生命周期管理**：
  - 审批新成员时，Owner 创建新的 Member Variable 与 Profile Variable，随后更新
    Config 目录。
  - 移除成员或执行 `epoch` 轮换时，Owner 为剩余成员创建新一代加密授权包并发布
    新 Config，待新配置与新私网确认后再冻结并删除被移除或被替换的旧 Member
    Variable。

## 关键不变量与边界

- **公开可读但机密受保护**：成员身份字段（公钥、PeerID、`profileId`）是公开元
  数据；敏感的 PSK 与写证书仅以针对目标成员 `encryptionKey` 加密的密文形式存
  在，服务端和其他成员均无法解密。
- **成员身份与节点强绑定**：`publicKey`、`peerId` 与 `profileId` 在 Member
  Variable 中由 Owner 锚定，客户端检查或连接任何成员时都以此为权威依据。
- **不可原地恢复丢失私钥**：若成员丢失账号私钥或本机 Request 密钥，无法通过修
  改旧记录找回，必须在 Owner 确认身份后重新发起加入申请。

## 与相关概念的关系

- **与 [Config Variable](./config-variable.md) 的关系**：由 Config 的 `members`
  目录按 `memberId` 索引。
- **与 [Profile Variable](./profile-variable.md) 的关系**：通过 `profileId` 指
  向该成员的公开资料与网络地址快照，并通过 `peerId` 约束其地址合法性。
- **与 [HEAD Variable](./head-variable.md) 的关系**：加密授权包内嵌的 Owner 证
  书赋予成员写入当前活跃 `headId` 的权限。

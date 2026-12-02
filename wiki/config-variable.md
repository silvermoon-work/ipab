# Config Variable

## 定位与定义

**Config Variable** 是 [Swarm](./swarm.md) 控制层的全局配置入口，每个 Swarm 恰
有 1 个存活的 Config Variable。

它的完整 URL（`configUrl`，形如
`https://<service>/v1/<scopeId>/<configId>`）是 Swarm 跨设备的**唯一规范身份**。
即使成员发生增减、HEAD 切换或 PSK / `epoch` 轮换，`configUrl` 依然保持不变，
外部只需持有这一个稳定地址即可发现整个 Swarm 的最新配置与成员目录。

## 存储内容

Config Variable（当前为 Config v3）以纯 JSON 存储，通过响应头 `ETag` 承载规范
DAG-CBOR 内容 CID，整体不超过 64 KiB。

```json
{
  "v": 3,
  "scopeId": "0123456789abcdef",
  "owner": "<Owner Ed25519 publicKey>",
  "name": "Team",
  "description": "Shared workspace",
  "headId": "fedcba9876543210",
  "epoch": 1,
  "bootstrap": [],
  "members": [
    {
      "publicKey": "<Owner Ed25519 publicKey>",
      "role": "pivot",
      "profileId": "a1b2c3d4e5f60718",
      "approvalId": null
    },
    {
      "publicKey": "<Member Ed25519 publicKey>",
      "role": "ordinary",
      "profileId": "1122334455667788",
      "approvalId": "99aabbccddeeff00"
    }
  ]
}
```

字段说明：

- `v`：配置格式版本（新 Swarm 为 `3`；旧版 `v: 2`（独立 Member Variable）与
  `v: 1`（内联成员）仍保持只读兼容，Owner 执行审批或移除成员时会自动迁移至
  `v: 3`）。
- `scopeId` / `owner`：不可变的 Scope ID 与 Owner 公钥绑定；客户端读取时会校验
  与 Scope 信任根一致。
- `name` / `description`：Swarm 的展示名称与描述。
- `headId`：当前活跃的 [HEAD Variable](./head-variable.md) 的 16 位十六进制 ID。
- `epoch`：私网代际编号，每次移除成员并轮换 PSK / HEAD 时递增。
- `bootstrap`：可选引导地址列表（上限 64 条）。
- `members`：拍平后的公开成员目录（上限 256 名成员，含 Owner），每条记录保存
  `publicKey`、`role`（`"ordinary" | "pivot"`，由 Owner 权威锚定）、`profileId`
  与 `approvalId`（Owner 为 `null`，非 Owner 成员指向其
  [Approval Variable](./approval-variable.md) 的 16 位十六进制 ID）。由于托管
  Kubo 节点直接复用账号 Ed25519 密钥，成员 `peerId` 由 `publicKey` 确定性推导，
  无需在 Config 中重复存储。客户端与 daemon 发现 Pivot、校验 `ScopeWriteReceipt`
  签发资格时均以 Config 中的 `role === "pivot"` 为权威依据。在 256 成员极限场景
  下仍远低于 64 KiB 上限，且读取其他成员 Profile 与校验地址末尾 PeerID 时 **0
  次读取**其他成员的 Approval Variable。

> 创建阶段说明：新建 Swarm 时会先分配一个类型为 `ipab-config-reservation` 的占
> 位 Variable 以锁定 `configUrl`；待初始 State 种子、HEAD 与成员记录全部就绪后，
> 再通过精确占位 CID CAS 替换为正式 Config，不发布半成品配置。

## 鉴权与写入规则

| 操作                                        | 鉴权要求                               |
| ------------------------------------------- | -------------------------------------- |
| 读取（`GET /v1/<scopeId>/<configId>`）      | **公开可读**（无需认证）               |
| 创建 / 更新（`POST` / `PUT`）               | **仅 Owner** 直接签名（Ed25519 proof） |
| 冻结 / 删除（`POST .../freeze` / `DELETE`） | **仅 Owner** 直接签名                  |

具体校验机制：

- **成员证书绝不包含 `configId`**：普通成员或 Pivot 成员均无权修改 Config
  Variable。
- **签名绑定**：每次写操作须携带 `Ed25519` 签名、`x-ipab-subject`、
  `x-ipab-timestamp`（±60 秒）、`x-ipab-nonce`（130 秒防重放）与
  `idempotency-key`，绑定协议、服务源、Scope、Variable、方法、路径、Body 哈希
  与 CAS 条件。
- **CAS 并发控制**：更新须携带 `If-Match: "<VALUE_CID>"`，避免静默覆盖并发修改。
- **不可逆生命周期**：`writable → frozen → deleted`；冻结后连 Owner 也无法再改
  写。

## 关键不变量与边界

- **只存公开目录，不存秘密**：Config Variable 公开可读，严禁写入明文 PSK、私钥
  或未加密凭据。
- **先建新记录，再切目录**：Owner 在审批新成员或执行 `epoch` 轮换时，必须先写
  好新的 Approval / HEAD Variable，最后才 CAS 更新 Config，防止读者把新成员与
  旧代际混用。
- **不含具体业务 Names**：Swarm 的 `Name → CID` 映射位于数据层的 Swarm State
  Bundle，不放在 Config Variable 中。

## 与相关概念的关系

- **与 [Swarm](./swarm.md) 的关系**：`configUrl` 是 Swarm 跨设备的规范身份与所
  有控制层读取的起点。
- **与 [HEAD Variable](./head-variable.md) 的关系**：Config 通过 `headId` 指向
  当前活跃的 HEAD Variable。
- **与 [Profile Variable](./profile-variable.md) 的关系**：Config 直接持有每名
  成员的 `publicKey` 与 `profileId`（`peerId` 由 `publicKey` 确定性推导），读
  完 Config 后可直接并发读取各成员 Profile 并校验地址归属，无需经过 Approval
  Variable。
- **与 [Approval Variable](./approval-variable.md) 的关系**：Config 通过
  `members[].approvalId` 索引每名非 Owner 成员的加密授权信封（Owner 为
  `null`）。

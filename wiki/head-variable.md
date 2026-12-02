# HEAD Variable

## 定位与定义

**HEAD Variable** 是 [Swarm](./swarm.md) 控制层指向数据层最新状态的可变指针，
每个 Swarm 在当前 `epoch` 下恰有 1 个活跃的 HEAD Variable，其 ID 由
[Config Variable](./config-variable.md) 的 `headId` 字段声明。

它是连接“控制层可变指针”与“数据层不可变内容快照”的唯一桥梁：每当成员发布新内
容、更新 Swarm Name、变更模板或修改 Registry 时，都会先在数据层生成新的不可变
Swarm State Bundle 与 Publication，再通过 CAS 更新 HEAD Variable。

## 存储内容

HEAD Variable 以极简 JSON 存储，内容仅包含当前最新 Publication 的规范 CID：

```json
{
  "root": "<PUBLICATION_CID>"
}
```

解析链条：

```text
HEAD Variable ({ "root": PUBLICATION_CID })
  └── Publication ({ "v": 1, "state": STATE_CID })
        └── Swarm State Bundle (v6 Artifact Bundle，含 configUrl 与完整 Name → CID 映射)
```

此外，服务端在每次成功分配或 CAS 写入时，会通过响应头 `x-ipab-update` 原子记录
最近一次写入的 `subject`（Ed25519 公钥）与服务端 UTC 时间 `updatedAt`，用于读
取失败时的排查提示（注：该信息是 HTTPS 服务端断言，不构成内容当前仍在线或可获
取的保证）。

## 鉴权与写入规则

| 操作                                        | 鉴权要求                                                                                                                                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 读取（`GET /v1/<scopeId>/<headId>`）        | **公开可读**（无需认证）                                                                                                                                                                                |
| 分配新 HEAD（`POST /v1/<scopeId>`）         | **仅 Owner** 直接签名                                                                                                                                                                                   |
| CAS 更新（`PUT /v1/<scopeId>/<headId>`）    | **Owner** 直接签名；**Pivot Member**（持含 `headId` 的 Owner 证书 + 自身签名）；或 **Ordinary Member**（自身证书仅含 `profileId`，须附带 Pivot / Owner 签发的精确 `valueCid` 短期 `ScopeWriteReceipt`） |
| 冻结 / 删除（`POST .../freeze` / `DELETE`） | **仅 Owner** 直接签名                                                                                                                                                                                   |

具体校验机制：

- **按角色收敛证书权限**：
  - **Owner**：直接签名，无需证书，可直接写 HEAD 或作为 Pivot 签发
    `ScopeWriteReceipt`。
  - **Pivot Member（`role: "pivot"`）**：持 Owner 签发证书
    `write: [headId, profileId]`，可直接写 HEAD；在验证 Ordinary 成员身份并拉取
    完整 pin 候选内容后，可用自身密钥与证书签发 `ScopeWriteReceipt`。
  - **Ordinary Member（`role: "ordinary"`）**：证书**仅包含 `write: [profileId]`
    （不含 `headId`）**，服务端密码学层面禁止其直写 HEAD；更新 HEAD 时必须通过
    请求头 `x-ipab-write-receipt` 提交由 Owner 或持有 `headId` 证书的 Pivot 签发
    的 `ScopeWriteReceipt`（绑定精确 `service`、`scopeId`、`variableId`、
    `subject`、`valueCid` 与短期 `expiresAt`），同时仍需携带 Ordinary 本人的
    Ed25519 subject 签名（因此 `x-ipab-update` 仍准确记录 Ordinary 成员为实际写
    入者）。
- **content-CID CAS**：每次 `PUT` 必须携带 `If-Match: "<VALUE_CID>"`（对应当前
  HEAD JSON 的规范 DAG-CBOR CID）。冲突时调用方读取最新 State 合并后重试，不会
  静默覆盖其他成员的发布。
- **轮换即自然失效**：成员移除时，Owner 先原子冻结旧 HEAD（写请求返回 HTTP
  423，但旧值在删除前仍可读以便恢复最终快照），再分配新 `headId` 并更新
  [Config Variable](./config-variable.md)。由于证书绑定精确旧 `headId`，被移除
  成员的旧证书自然失效，无需额外的全局吊销列表。

## 关键不变量与边界

- **先落数据，再改 HEAD**：写入者必须先在本地/私网确认新 Publication、State 及
  本次操作依赖的 Artifact Bundle 已保留并提供，最后才执行 HEAD CAS。
- **不承担内容保留承诺**：HEAD 只记录一个 CID 字符串；读取到新 HEAD 不保证对应
  数据块当前全网可达，也不自动 pin 被替换的历史 State。
- **无服务端版本号历史**：CAS 仅基于当前值 CID（遵循 ABA 语义），服务端不维护
  HEAD 修改历史；内容级版本链由数据层的 [Version Bundle](./version-bundle.md)
  表达。

## 与相关概念的关系

- **与 [Config Variable](./config-variable.md) 的关系**：由 Config 的 `headId`
  定位当前活跃的 HEAD Variable。
- **与 [Approval Variable](./approval-variable.md) 的关系**：非 Owner Member 解
  封自己 Approval Variable 中的加密授权包后，获得允许写入当前 `headId` 的 Owner
  证书。
- **与 [Artifact Bundle](./artifact-bundle.md) /
  [Version Bundle](./version-bundle.md) 的关系**：HEAD 指向的 State Bundle 是
  标准 Artifact Bundle，其 `names` 映射可以指向 Artifact Bundle 或 Version
  Bundle。

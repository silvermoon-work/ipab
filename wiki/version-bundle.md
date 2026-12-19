# Version Bundle

> **历史术语对照**：在仓库较早期的愿景、文档与代码中，本概念曾称为 **Artifact
> Bundle**（代码中如 `artifactType`）。随着原 Content Bundle 正式更名为
> [Artifact Bundle](./artifact-bundle.md)，本概念现统一改名为 **Version
> Bundle**。

## 定位与定义

**Version Bundle** 是一种**特定精确类型的
[Artifact Bundle](./artifact-bundle.md)**，用于记录内容发布的版本演进关系。

由于每个 Artifact Bundle 都是不可变快照，直接修改内容只会产生新的 CID，本身不
包含“上一版是谁、何时发布”的上下文。Version Bundle 在内容快照之外增加了一层轻
量、不可变的版本节点，将同一对象的历次发布串联成可追溯、可校验的版本链。

## 数据结构与精确类型

Version Bundle 复用普通的 Artifact Bundle 机制（`.bundle.yaml` +
`.bundle-type.yaml` + JSON entry），通过其精确 **TID** 识别。

其纯类型定义为：

```yaml
contentType: application/json
schema:
  type: object
  additionalProperties: false
  required: [value, timestamp]
  properties:
    value:
      type: string
      minLength: 1
      maxLength: 128
    previous:
      type: string
      minLength: 1
      maxLength: 128
    timestamp:
      type: string
      format: date-time
```

其 JSON entry 形状为：

```json
{
  "value": "<本次发布的内容 Artifact Bundle CID>",
  "previous": "<上一次发布的 Version Bundle CID>",
  "timestamp": "2026-12-02T06:00:00.000Z"
}
```

字段语义：

- `value`（必填）：本次发布所指向的目标内容 CID（规范 CID 字符串）。
- `previous`（可选）：指向前一个 **Version Bundle** 的 CID；**首个版本省略该
  字段**。
- `timestamp`（必填）：RFC 3339 / ISO 8601 格式的发布时间。

## 版本链规则与解析展开

- **同质节点链**：版本链中的所有节点都是同一种精确类型的 Version Bundle，不把
  普通内容 Artifact Bundle 当作特殊的链尾；链尾是省略了 `previous` 的首个
  Version Bundle。
- **单向不可变**：每个节点及其指向的 `value` 与 `previous` 均通过精确 CID 锚定，
  发布新版本只会创建新的 Version Bundle 并把新节点的 `previous` 指向旧节点，不
  会改写任何历史版本。
- **上层协议而非当前内核自动解包**：在 0.2.0 起直接绑定内核中，Swarm Name
  直接指向目标 Bundle CID，内核**不再**自动生成、解包或遍历 Version Bundle
  链；遗留 Version Bundle 仅作为普通 Bundle 读取。若上层应用/协议采用本模型，
  其展开与版本链维护由上层协议自行负责（历史 0.1.x 内核曾支持按 `value`
  自动解包，上限 64 层）。

```text
Swarm Name ──▶ Version Bundle (v2)
                  ├── value ────▶ Artifact Bundle (内容 v2)
                  └── previous ─▶ Version Bundle (v1)
                                     └── value ─▶ Artifact Bundle (内容 v1)
```

## 与发布、命名及保留的关系

- **与 Swarm Name**：Swarm Name 可以直接指向一个普通 Artifact Bundle，也可以指
  向一个 Version Bundle。发布迭代成果时，通常会生成新的 Version Bundle（以当前
  目标作为 `previous`）并更新原 Name 的指向，从而同时保留“名称跟踪最新版”与“按
  历史 CID 复核旧版”两种引用方式。
- **与工作副本**：多轮编辑过程中的中间草稿或 Checkpoint 不会自动写入 Version
  Bundle，只有经过确认的发布才会生成新的版本节点。
- **与内容保留（Retention）**：Version Bundle 的 `value` 和 `previous` 在 JSON
  entry 中是字符串字段，**不是原生 IPLD DAG 链接**；因此仅固定单个 Version
  Bundle 的根并不足以自动覆盖其引用的所有历史目标，发布与归档闭包会显式处理所
  需的依赖保留，而本地 `pin` 也不会无边界地自动保留整条 `previous` 历史。

## 与相关概念的关系

- **与 [Artifact Bundle](./artifact-bundle.md) 的关系**：Version Bundle 本身也是
  一个合法的 Artifact Bundle，但它不直接存放业务正文，而是专门承载版本元数据与
  前后继关系；`value` 指向真正的业务 Artifact Bundle。

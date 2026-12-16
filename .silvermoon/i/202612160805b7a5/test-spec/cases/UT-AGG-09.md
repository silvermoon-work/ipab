# UT-AGG-09：残缺元数据平滑降级

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

构造包含以下 4 类残缺元数据的 Swarm 夹具：

1. 缺失 `resources/supported-schemas.car` 的 App 与损坏
   `resources/supported-schemas.car` 的 App；
2. 无 `title` 与 `description` 的合法 JSON Schema；
3. 无 `skillPath/types/<schemaCid>` 关联的类型；
4. `skillPath/types/<schemaCid>` 块缺失或损坏的类型。

## 操作步骤

1. 运行聚合器生成 `app_list` 与 `binding_list`。
2. 逐项核对 4 类场景的
   `metadataAvailable`、`degradedReason`、`schemaTitle`/`schemaDescription` 与
   `skill` 字段。

## 预期结果

1. 缺失 `supported-schemas.car`
   的 App：`metadataAvailable: true`、`degradedReason: null`、`supportedTypes`
   仅含已绑定项或空数组；损坏 `supported-schemas.car`
   的 App：`metadataAvailable: false`、`degradedReason: "SUPPORTED_SCHEMAS_UNREADABLE"`，标题与描述仍正常显示。
2. 无 `title`/`description`
   的 Schema：`metadataAvailable: true`、`schemaTitle: null`、`schemaDescription: null`。
3. 无 Type Skill 的类型：`metadataAvailable: true`、`skill: null`。
4. Skill 缺块或损坏的类型：仅 `skill.metadataAvailable === false`（`name` 回退
   `cid`、`description: ""`），Binding 主体 `metadataAvailable`
   不受影响且不隐藏该类型。

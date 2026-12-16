# UT-AGG-04：Type Skill 关联与显示名回退

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

准备：

- `S1` 在 `skillPath/types/<S1>` 存在合法 Type Skill Bundle；
- 默认 App 与候选 App 均包含 `S1` 的
  `supported-schemas.car`（用于验证来源优先级），另有仅存在于本地 `store` 的
  `S2` Schema 块；
- 三个 App：含 `app.json.name` 的 `appA`、缺 `app.json.name`（或离线降级）但有
  `appName` 的 `appB`、既无可读标题又无 `appName` 的 `registry-only` 缺块
  `appC`。

## 操作步骤

1. 运行 `swarm-directory` 聚合器生成 App 视角与 Binding 视角快照。
2. 检查 `S1` 的 `skill` 摘要与 `schema` 元数据来源优先级、`S2` 的 `store`
   回退解码，以及 `appA`/`appB`/`appC` 的 `name` 字段。

## 预期结果

1. `S1` 在 Binding 视角与对应 App 的 `supportedTypes` 中均关联
   `{ cid, name, description, path, metadataAvailable: true }` 的 `skill` 摘要。
2. `schema` 元数据优先取 `defaultApp` 解码结果，其次按 `appCid`
   排序首个候选 App，最后回退本地 `store` 直接解码 `schemaCid` 块。
3. 显示名 `name` 严格遵循：`app.json.name`（或 `.bundle.yaml` `title`）->
   `appName` -> `cid` 回退链。

# UT-AGG-05：`query` 离线多词元 AND 过滤

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

在聚合快照中准备多个 App、支持类型与 Type
Skill，分别在 App 标题／`discovery.mode`／`discovery.capabilities`／`discovery.tags`／`discovery.summary`、类型
`schemaTitle`／`contentType` 及 Type Skill `name`／`description`
上设置区分性关键词。

## 操作步骤

1. 分别对 `app_list` 与 `binding_list` 传入 `undefined`、`""`、纯空白 `"   "`
   执行查询。
2. 传入大小写混合、多空白分隔的跨字段多词元查询（如
   `"  EDITOR   markdown   collab-skill  "`，其中词元分别命中 App
   `discovery.mode`、类型标题与 Type Skill 描述）。
3. 传入部分词元命中但其中 1 个词元未命中的查询。
4. 传入超过 16 个词元的查询字符串（前 16 个词元均命中、第 17 个词元故意不命中）。

## 预期结果

1. 空或纯空白查询返回全量条目。
2. 多词元跨字段查询按大小写不敏感 AND 语义精确命中同时满足全部词元的条目；任一词元未命中则排除。
3. 超过 16 个词元时仅取前 16 个词元参与匹配（第 17 个词元被截断忽略），且全程零网络／外部依赖。

# UT-AGG-11：Tier 1 缓存与缺块自愈

- 目标测试文件：`apps/cli/test/swarm-directory.test.ts`

## 前置条件

准备带解码计数器（统计 `openBundle` / `readSupportedSchemaBlocks`
调用次数）的存储适配器和 `swarm-directory`
聚合器实例，以及 1 个完整 App 与 1 个初始缺块的 App（及对应 Type Skill）。

## 操作步骤

1. 首次聚合：完整 App 解码成功，缺块 App 返回 `metadataAvailable: false`。
2. 跳过 Tier 2（如模拟 Head 变更或传入
   `refresh: true`）再次聚合同一完整 App，观察解码计数器变化。
3. 补齐缺块 App（与缺块 Skill）的本地块数据后再次聚合，检查返回结果与解码计数。

## 预期结果

1. 首次完整解码的 App 与 Type Skill 命中 Tier 1
   CID 缓存，二次聚合不再重复解压与解码（解码计数不增加）。
2. 初始 `metadataAvailable: false` 的降级结果**未写入** Tier 1 缓存。
3. 补块后再次聚合自动重新解码并恢复 `metadataAvailable: true`
   及完整元数据，实现自愈。
